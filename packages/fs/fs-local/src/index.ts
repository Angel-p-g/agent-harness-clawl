/**
 * Host-filesystem implementation of `ctx.fs`. Realpath-derived target identity makes aliases
 * share stale guards, and writes through a symlink update its target without replacing the link.
 * @module @deepseek-ai/dsh-fs-local
 */

import { applyHunks } from '@dsh-mini/fs-patch'
import type { PatchHunk } from '@dsh-mini/fs-patch'
import { Context } from '@dsh-mini/cordis'
import { constants as bufferConstants } from 'node:buffer'
import { once } from 'node:events'
import { watch } from 'chokidar'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import z from '@dsh-mini/schemastery'
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@dsh-mini/fs'
import type {
  FsDeleteOutcome,
  FsMoveOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsPathInfo,
  FsTarget,
  FsWriteIntent,
  FsWriteOutcome,
} from '@dsh-mini/fs'
import { canonicalPath, sandboxDenialMarker, writableRoots } from '@dsh-mini/sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@dsh-mini/sandbox'
import {
  applyLiteralEdit,
  expandHomePrefix,
  listDirectory,
  localDisplayPath,
  normalizeLineEndings,
  probe,
  probeNoFollow,
  readForEdit,
  readByteWindow,
  readTextForDiff,
  readWholeBytes,
  readWholeText,
  resolveLocalTarget,
  restoreLineEndings,
  removeFile,
  streamWholeText,
  writeFileAtomic,
} from './fsio.ts'
import type { FsIoInternals, PathInfo } from './fsio.ts'

/** Configuration for the local filesystem backend. */
export interface Config {
  /** Base directory for relative paths. Defaults to `process.cwd()`. */
  cwd?: string
  /**
   * Exclusive UTF-8 byte limit on each overwrite-diff side, capped by the
   * runtime's safe allocation/decode maximum. Defaults to 10 MiB.
   */
  diffBasisMaxBytes?: number
  /**
   * File-effect sandbox this backend enforces. Defaults to `danger-full-access`
   * (no confinement). Any other mode bounds reads to {@link readRoots} and
   * mutations to the per-call policy's writable roots.
   */
  sandboxMode?: SandboxMode
  /**
   * Absolute directories readable while confined. Defaults to `[cwd]`; ignored
   * under `danger-full-access`.
   */
  readRoots?: string[]
}

type ResolvedConfig = Omit<Required<Config>, 'sandboxMode'> & { sandboxMode?: SandboxMode }
const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
const MAX_DIFF_BASIS_BYTES = Math.min(
  bufferConstants.MAX_LENGTH,
  bufferConstants.MAX_STRING_LENGTH,
)

/** Canonical containment: `path` is `root` or below it. */
function isWithin(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, path)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  })
}

/**
 * The host-filesystem backend. Reads resolve relative paths from {@link Config.cwd}.
 * With `sandboxMode` left at `danger-full-access` it resolves and mutates any
 * process-accessible path; a confining mode bounds reads to {@link Config.readRoots}
 * and mutations to the writable roots of the per-call sandbox policy.
 */
export class LocalFileSystem extends FileSystem {
  override async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    signal.throwIfAborted()
    this.assertReadable(target)
    const path = resolve(this.processPath(target))
    const directory = (await this.stat(target, signal))?.type === 'directory'
    signal.throwIfAborted()
    const root = directory ? path : dirname(path)
    const watcher = watch(root, {
      ignoreInitial: true, depth: 0,
      ignored: entry => !directory && resolve(entry) !== root && resolve(entry) !== path,
    })
    watcher.on('all', (_event, entry) => {
      if (directory || resolve(entry) === path) changed()
    })
    watcher.on('error', (error) => { changed(error instanceof Error ? error : new Error(String(error))) })
    try {
      await once(watcher, 'ready', { signal })
      return () => watcher.close()
    } catch (error) {
      await watcher.close()
      throw error
    }
  }

  static Config: z<Config> = z.object({
    cwd: z.string().default(process.cwd()),
    diffBasisMaxBytes: z.number().default(DEFAULT_DIFF_BASIS_MAX_BYTES),
    sandboxMode: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const).default('danger-full-access'),
    readRoots: z.array(z.string()).default([]),
  })

  /** Validated config (schemastery applied the defaults before construction). */
  readonly config: ResolvedConfig
  /** Test hook forwarded to fsio for atomic-publication boundaries. */
  internals: FsIoInternals = {}
  /** Canonical directories readable while the backend confines. */
  private readonly readRoots: readonly string[]
  /** Per-targetKey tail promise: serializes mutating ops so the read→guard→write
   * window can't interleave, making concurrent writes/edits deterministically
   * ordered (one wins, the rest see the new version and reject as stale). */
  private locks = new Map<string, Promise<unknown>>()

  constructor(ctx: Context, config: Config) {
    super(ctx)
    const resolved = config as ResolvedConfig
    if (!Number.isSafeInteger(resolved.diffBasisMaxBytes)
      || resolved.diffBasisMaxBytes <= 0
      || resolved.diffBasisMaxBytes > MAX_DIFF_BASIS_BYTES) {
      throw new Error(`fs-local: diffBasisMaxBytes must be a positive safe integer no greater than ${MAX_DIFF_BASIS_BYTES}`)
    }
    const configuredReadRoots = resolved.readRoots ?? []
    for (const root of configuredReadRoots) {
      if (!isAbsolute(root)) throw new Error(`fs-local: readRoots entry must be absolute, got "${root}"`)
    }
    const readRoots = configuredReadRoots.length > 0 ? configuredReadRoots : [resolved.cwd]
    this.readRoots = readRoots.map(root => canonicalPath(resolve(root)))
    this.config = resolved
  }

  override get sandboxMode(): SandboxMode | undefined {
    const mode = this.config.sandboxMode
    return mode === undefined || mode === 'danger-full-access' ? undefined : mode
  }

  /** Reject a read outside the configured roots while the backend confines. */
  private assertReadable(target: FsTarget): void {
    const mode = this.sandboxMode
    if (mode === undefined || isWithin(target.targetKey, this.readRoots)) return
    throw new FsError(
      `${sandboxDenialMarker(mode)} Cannot read "${target.displayPath}": outside the configured read roots.`,
      'FS_SANDBOX_DENIED',
    )
  }

  /** The path-shaped equivalent of {@link assertReadable} for `lstat`. */
  private assertReadablePath(path: string): void {
    const mode = this.sandboxMode
    if (mode === undefined) return
    this.assertReadable({ targetKey: FsTargetKey(canonicalPath(path)), displayPath: path })
  }

  /**
   * Reject a mutation outside the effective policy's writable roots. A bare
   * backend (no configured confinement) ignores the policy, matching the seam
   * contract; an omitted policy falls back to the configured mode and cwd.
   */
  private assertWritable(target: FsTarget, policy?: SandboxExecutionPolicy): void {
    if (this.config.sandboxMode === undefined) return
    const effective = policy ?? { mode: this.config.sandboxMode, workspaceRoot: this.config.cwd }
    if (effective.mode === 'danger-full-access') return
    if (isWithin(target.targetKey, writableRoots(effective))) return
    throw new FsError(
      `${sandboxDenialMarker(effective.mode)} Cannot modify "${target.displayPath}": outside the writable roots.`,
      'FS_SANDBOX_DENIED',
    )
  }

  /** Run one mutation under the same lock ordering as multi-target operations. */
  private withLock<T>(targetKey: string, op: () => Promise<T>): Promise<T> {
    return this.withLocks([targetKey], op)
  }

  /** Acquire distinct keys in lexical order and release inner locks before outer locks. */
  private withLocks<T>(keys: string[], op: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return op()
      const prior = this.locks.get(key) ?? Promise.resolve()
      const run = prior.then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    if (opts?.signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED')
    const local = await resolveLocalTarget(opts?.cwd ?? this.config.cwd, expandHomePrefix(path))
    if (opts?.signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED')
    return { targetKey: local.targetKey, displayPath: local.displayPath }
  }

  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    return isAbsolute(hostPath) ? resolve(hostPath) : undefined
  }

  override fileUrl(target: FsTarget): string {
    return pathToFileURL(this.processPath(target)).href
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const path = relative(this.processPath(parent), this.processPath(child))
    return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    if (signal?.aborted) throw new FsError('stat aborted', 'FS_ABORTED')
    this.assertReadable(target)
    const info = await probe(target.targetKey)
    if (signal?.aborted) throw new FsError('stat aborted', 'FS_ABORTED')
    if (!info) return undefined
    return { version: info.version, type: info.type, size: info.size }
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    if (signal?.aborted) throw new FsError('lstat aborted', 'FS_ABORTED')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const cwd = opts?.cwd ?? this.config.cwd
    const displayPath = localDisplayPath(cwd, expandHomePrefix(path))
    this.assertReadablePath(displayPath)
    const info = await probeNoFollow(displayPath)
    if (signal?.aborted) throw new FsError('lstat aborted', 'FS_ABORTED')
    if (!info) return undefined
    return { version: info.version, type: info.type, size: info.size }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.assertReadable(target)
    return readWholeText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal)
  }

  override streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.assertReadable(target)
    return Promise.resolve(streamWholeText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal))
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    this.assertReadable(target)
    return readWholeBytes({ displayPath: target.displayPath, targetKey: target.targetKey }, signal, maxBytes, this.internals)
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    this.assertReadable(target)
    return readByteWindow({ displayPath: target.displayPath, targetKey: target.targetKey }, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.assertReadable(target)
    const entries = await listDirectory({ displayPath: target.displayPath, targetKey: target.targetKey }, signal)
    return entries.map(entry => ({
      name: entry.name,
      type: entry.type,
      target: { targetKey: entry.target.targetKey, displayPath: entry.target.displayPath },
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      ...(entry.size !== undefined ? { size: entry.size } : {}),
    }))
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    this.assertWritable(target, sandboxPolicy)
    return this.withLock(target.targetKey, async () => {
      const existing = await this.writeTarget(target, expected)

      // Capture an optional contextual-diff basis before the write. The bounded
      // reader checks the opened file itself, so an external replacement after
      // `probe()` cannot turn this best-effort presentation read into an
      // unbounded allocation. Either side at/above the configured limit yields
      // `before: null`; consumers retain their whole-file fallback.
      const diffable = existing !== null
        && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
      const before = diffable
        ? await readTextForDiff(target.targetKey, this.config.diffBasisMaxBytes, signal)
        : null
      await writeFileAtomic(target.targetKey, content, existing?.mode, signal, this.internals,
        { displayPath: target.displayPath, createIfAbsent: expected?.kind === 'createIfAbsent' })
      const after = await probe(target.targetKey)
      return {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(after, target),
        before,
        // LF-normalized to share the diff basis with `before` (also LF): a CRLF
        // overwrite must not read as every line changed. Line-ending restoration
        // is a storage detail the applied-hunk diff ignores.
        after: normalizeLineEndings(content),
      }
    })
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    this.assertWritable(target, sandboxPolicy)
    return this.withLock(target.targetKey, async () => {
      const existing = await probe(target.targetKey)
      // Stale guard before literal matching: an edit based on an old read reports
      // FS_STALE_VERSION, not FS_EDIT_NOT_FOUND/FS_AMBIGUOUS_EDIT against newer content.
      // Missing targets use the same stale code on guarded and unconditional edit paths.
      if (!existing) throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      if (existing.type !== 'file') throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      // expected === undefined: unconditional edit of the current content — no
      // version guard. Still inside the per-target lock, so the read→match→write
      // window is serialized and atomic.
      if (expected && existing.version !== expected.version) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }

      const original = await readForEdit(target.targetKey, target.displayPath, signal)
      const edited = applyLiteralEdit(original.content, edit.oldString, edit.newString, edit.replaceAll, target.displayPath)
      const content = restoreLineEndings(edited.content, original.lineEndings)
      await writeFileAtomic(target.targetKey, content, existing.mode, signal, this.internals, { displayPath: target.displayPath })

      const after = await probe(target.targetKey)
      return {
        version: this.versionAfterWrite(after, target),
        // The LF-normalized before/after text (the applied-hunk diff basis);
        // line-ending restoration is a storage detail the diff ignores.
        before: original.content,
        after: edited.content,
      }
    })
  }

  override async patchText(
    target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    this.assertWritable(target, sandboxPolicy)
    return this.withLock(target.targetKey, async () => {
      const existing = await this.requireFile(target, expected, 'patch')
      const original = await readForEdit(target.targetKey, target.displayPath, signal)
      const after = this.patchContent(target, original.content, hunks)
      await writeFileAtomic(target.targetKey, restoreLineEndings(after, original.lineEndings), existing.mode, signal, this.internals,
        { displayPath: target.displayPath })
      return { version: this.versionAfterWrite(await probe(target.targetKey), target), before: original.content, after }
    })
  }

  override async deleteFile(
    target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    this.assertWritable(target, sandboxPolicy)
    return this.withLock(target.targetKey, async () => {
      await this.requireFile(target, expected, 'delete')
      const before = await readTextForDiff(target.targetKey, this.config.diffBasisMaxBytes, signal)
      await this.internals.inspectBeforeMutation?.(target)
      if (signal?.aborted) throw new FsError('delete aborted', 'FS_ABORTED')
      await removeFile(target.targetKey, target.displayPath, this.internals)
      return { before }
    })
  }

  override async moveFile(
    source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    this.assertWritable(source, sandboxPolicy)
    this.assertWritable(destination, sandboxPolicy)
    return this.withLocks([source.targetKey, destination.targetKey], async () => {
      const sourceInfo = await this.requireFile(source, options.expectedSource, 'move')
      const existing = await this.writeTarget(destination, options.expectedDestination)
      const original = await readForEdit(source.targetKey, source.displayPath, signal)
      const after = options.hunks === undefined ? original.content : this.patchContent(source, original.content, options.hunks)
      const content = restoreLineEndings(after, original.lineEndings)
      const before = existing && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
        ? await readTextForDiff(destination.targetKey, this.config.diffBasisMaxBytes, signal) : null
      await this.internals.inspectBeforeMutation?.(source)
      if (signal?.aborted) throw new FsError('move aborted', 'FS_ABORTED')
      // After this checkpoint, complete both effects and report them even if cancellation arrives.
      await writeFileAtomic(destination.targetKey, content, sourceInfo.mode, undefined, this.internals, {
        displayPath: destination.displayPath,
        createIfAbsent: options.expectedDestination?.kind === 'createIfAbsent',
        existingDestination: existing !== null,
      })
      const outcome: FsWriteOutcome = {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(await probe(destination.targetKey), destination), before, after,
      }
      const sourceBefore = Buffer.byteLength(original.content, 'utf8') < this.config.diffBasisMaxBytes ? original.content : null
      try {
        await removeFile(source.targetKey, source.displayPath, this.internals)
      } catch (error) {
        // removeFile maps I/O failures; unexpected defects must still reject.
        if (!(error instanceof FsError)) throw error
        return { sourceBefore, destination: outcome, sourceDeleted: false, sourceFailure: { code: error.code, message: error.message } }
      }
      return { sourceBefore, destination: outcome, sourceDeleted: true }
    })
  }

  private async writeTarget(target: FsTarget, expected?: FsWriteIntent): Promise<PathInfo | null> {
    const existing = await probe(target.targetKey)
    if (existing && existing.type !== 'file') {
      throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }

    if (expected?.kind === 'replaceIfVersion') {
      // Stale guard: the file must still exist at the version the owner observed.
      if (!existing) throw new FsError(`cannot write "${target.displayPath}": file no longer exists`, 'FS_STALE_VERSION')
      if (existing.version !== expected.version) {
        throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
    } else if (expected?.kind === 'createIfAbsent' && existing) {
      // createIfAbsent onto an existing file: a blind overwrite — require a read first.
      throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
    }
    // No expectation means an unconditional but still atomic write.

    return existing
  }

  private async requireFile(target: FsTarget, expected: { version: FsVersion } | undefined, verb: string): Promise<PathInfo> {
    const existing = await probe(target.targetKey)
    if (!existing) throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    if (existing.type !== 'file') throw new FsError(`cannot ${verb} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    if (expected && existing.version !== expected.version) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
    return existing
  }

  private patchContent(target: FsTarget, before: string, hunks: readonly PatchHunk[]): string {
    const result = applyHunks(before, hunks)
    if (!result.ok) {
      throw new FsError(`cannot patch "${target.displayPath}": hunk at patch line ${result.failure.hunkLineNumber} (${result.failure.stage}) does not match`, 'FS_PATCH_MISMATCH')
    }
    return result.after
  }

  /* v8 ignore next 5 -- the post-write probe finding the file absent requires a
   * concurrent unlink between rename and stat; fall back to a sentinel version. */
  private versionAfterWrite(after: { version: FsVersion } | null, target: FsTarget): FsVersion {
    if (after) return after.version
    return FsVersion(`missing:${target.targetKey}`)
  }
}

export default LocalFileSystem
