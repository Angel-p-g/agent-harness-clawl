/**
 * Local JSONL backend for `ctx.sessionPersistence`.
 *
 * One file per session: a header record on the first line, then one record per
 * session event. Events are append-only; a torn physical tail (a crash during
 * the final write) is ignored by readers and truncated by the next write open.
 * @module @dsh-mini/session-persistence-jsonl
 */

import { mkdir, open, readFile, readdir, stat as fsStat, truncate, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context, Service } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import {
  SessionId,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@dsh-mini/session'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionPersistence,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
  type SessionAccess,
  type SessionHandle,
  type SessionHandleAppendOptions,
  type SessionHandleFlushOptions,
  type SessionHandleReadOptions,
  type SessionHandleReadResult,
  type SessionLocation,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
  type SessionStorageMetadata,
} from '@dsh-mini/session-persistence'

/** Backend configuration. */
export interface Config {
  /** Directory holding one `.jsonl` file per session. Defaults to `~/.dsh/sessions`. */
  directory?: string
}

interface StoredHeader {
  readonly record: 'header'
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
}

interface StoredEvent {
  readonly record: 'event'
  readonly event: SessionEvent
}

interface DecodedLog extends SessionStorageMetadata {
  readonly events: readonly SessionEvent[]
  /** Bytes covered by complete, newline-terminated records. */
  readonly validBytes: number
}

/** Expand a leading `~` without invoking a shell. */
function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2))
  return path
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function corruption(id: SessionId, location: SessionLocation, message: string, cause?: unknown): SessionPersistenceCorruptionError {
  return new SessionPersistenceCorruptionError(
    `stored session "${id}" ${message} (raw log: ${location.path})`,
    cause === undefined ? {} : { cause },
  )
}

/** Decode complete JSONL records; a trailing fragment without a newline is torn and skipped. */
function decodeLog(
  buffer: Buffer,
  id: SessionId,
  location: SessionLocation,
  validateEvents: boolean,
): DecodedLog {
  const lastNewline = buffer.lastIndexOf(0x0a)
  if (lastNewline < 0) throw corruption(id, location, 'has no complete session header')
  const validBytes = lastNewline + 1
  const lines = buffer.subarray(0, lastNewline).toString('utf8').split('\n').filter(line => line.length > 0)
  const headerLine = lines[0]
  if (headerLine === undefined) throw corruption(id, location, 'has no complete session header')

  let headerRecord: unknown
  try {
    headerRecord = JSON.parse(headerLine)
  } catch (error: unknown) {
    throw corruption(id, location, 'has a malformed header record', error)
  }
  if (!isRecord(headerRecord) || headerRecord['record'] !== 'header' || !isRecord(headerRecord['header'])) {
    throw corruption(id, location, 'has an invalid header record')
  }
  const header = headerRecord['header'] as unknown as SessionHeader
  if (typeof header.id !== 'string' || header.id.length === 0 || typeof header.isSeeded !== 'boolean') {
    throw corruption(id, location, 'has an invalid header record')
  }
  const inherited = headerRecord['inheritedEventCount']
  if (typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited < 0) {
    throw corruption(id, location, 'has an invalid inherited event count')
  }
  try {
    assertStoredId(id, header)
  } catch (error: unknown) {
    throw corruption(id, location, 'has a mismatched header id', error)
  }
  assertVersion(header, location)

  const events: SessionEvent[] = []
  for (const [index, line] of lines.slice(1).entries()) {
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch (error: unknown) {
      throw corruption(id, location, `has a malformed event record at line ${index + 2}`, error)
    }
    if (!isRecord(record) || record['record'] !== 'event' || !isRecord(record['event'])) {
      throw corruption(id, location, `has an invalid event record at line ${index + 2}`)
    }
    events.push(record['event'] as unknown as SessionEvent)
  }

  if (validateEvents) {
    try {
      assertContiguous(id, events, 0)
    } catch (error: unknown) {
      throw corruption(id, location, 'has a non-contiguous event log', error)
    }
    validateStoredEvents(header, events, location)
  }

  return {
    meta: Object.freeze(header),
    inheritedEventCount: inherited as SessionLogOffset,
    events,
    validBytes,
  }
}

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** One open channel onto a JSONL session file. */
class JsonlSessionHandle implements SessionHandle {
  private readonly location: SessionLocation
  private file: FileHandle | undefined
  private closed = false
  private closing: Promise<void> | undefined
  private accepting = true
  private queue: Promise<void> = Promise.resolve()
  private failure: unknown
  private eventCount: number

  constructor(
    private readonly service: JsonlSessionPersistence,
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    readonly access: SessionAccess,
    private readonly path: string,
    eventCount: number,
    file?: FileHandle,
  ) {
    this.location = { kind: 'jsonl', path }
    this.eventCount = eventCount
    this.file = file
  }

  /** Route one live session event into the write queue. */
  enqueue(event: SessionEvent): void {
    if (!this.accepting) return
    this.queue = this.queue.then(async () => {
      if (this.failure !== undefined) return
      try {
        await this.writeBatch([event])
      } catch (error: unknown) {
        this.failure = error
        this.service.logWriteFailure(this.id, error)
      }
    })
  }

  async read(
    offset = 0,
    length?: number,
    options?: SessionHandleReadOptions,
  ): Promise<SessionHandleReadResult> {
    this.assertOpen('read')
    options?.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('session read offset must be a non-negative safe integer')
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
      throw new TypeError('session read length must be a non-negative safe integer')
    }
    if (this.access === 'write') await this.queue
    const buffer = await readFile(this.path)
    const decoded = decodeLog(buffer, this.id, this.location, true)
    const end = length === undefined ? undefined : offset + length
    return { eventState: 'shared-frozen', events: decoded.events.slice(offset, end) }
  }

  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.assertOpen('append')
    if (this.access === 'read') throw new SessionReadOnlyError(this.id, 'append')
    options?.signal?.throwIfAborted()
    await this.writeBatch(materializeAppendBatch(events))
  }

  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.assertOpen('flush')
    if (this.access === 'read') throw new SessionReadOnlyError(this.id, 'flush')
    options?.signal?.throwIfAborted()
    return this.flushInternal()
  }

  private async flushInternal(): Promise<void> {
    if (this.closing !== undefined) {
      await this.closing
      return
    }
    await this.queue
    if (this.closing !== undefined) {
      await this.closing
      return
    }
    if (this.failure !== undefined) throw this.failure
    await this.file?.sync()
  }

  close(): Promise<void> {
    this.closing ??= this.closeOnce()
    return this.closing
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  private async closeOnce(): Promise<void> {
    this.accepting = false
    let failure = this.failure
    await this.queue
    if (this.file !== undefined) {
      try {
        await this.file.sync()
      } catch (error: unknown) {
        failure ??= error
      }
      try {
        await this.file.close()
      } catch (error: unknown) {
        failure ??= error
      }
    }
    this.closed = true
    this.service.release(this)
    if (failure !== undefined) throw failure
  }

  private async writeBatch(events: readonly SessionEvent[]): Promise<void> {
    if (this.failure !== undefined) throw this.failure
    assertContiguous(this.id, events, this.eventCount)
    if (events.length === 0) return
    const text = events
      .map(event => JSON.stringify({ record: 'event', event } satisfies StoredEvent))
      .join('\n') + '\n'
    await this.file!.appendFile(text)
    this.eventCount += events.length
  }

  private assertOpen(operation: string): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, operation)
  }
}

/**
 * Local JSONL session-persistence backend.
 *
 * Single-writer ownership is enforced in-process; like the other in-process
 * backends it does not take a cross-process lease. Two harness processes
 * writing the same session id are not supported.
 */
export class JsonlSessionPersistence extends SessionPersistence {
  static Config: z<Config> = z.object({
    directory: z.string(),
  })

  /** Absolute directory containing the session files. */
  readonly directory: string
  private readonly writers = new Map<SessionId, JsonlSessionHandle>()
  private readonly reserved = new Set<SessionId>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    const directory = config.directory ?? process.env.DSH_SESSION_DIR ?? join(homedir(), '.dsh', 'sessions')
    this.directory = resolve(expandHome(directory))
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.on('session/event', (session, event) => {
      this.writers.get(session.id)?.enqueue(event)
    })
    ctx.on('session/flush', async (session) => {
      const writer = this.writers.get(session.id)
      if (writer !== undefined) await writer.flush()
    })
    ctx.effect(() => () => this.closeWriters(), 'sessionPersistence.lifecycle()')
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const stored = materializeCreateHeader(header)
    if (typeof stored.id !== 'string' || stored.id.length === 0) throw new TypeError('session id must be a non-empty string')
    assertVersion(stored)
    const inherited = options?.inheritedEventCount ?? 0
    if (!Number.isSafeInteger(inherited) || inherited < 0) {
      throw new TypeError('inheritedEventCount must be a non-negative safe integer')
    }
    if (stored.isSeeded) {
      if (options?.inheritedEventCount === undefined) throw new TypeError('seeded session requires inheritedEventCount')
    } else if (inherited !== 0) {
      throw new TypeError('unseeded session inheritedEventCount must be 0')
    }

    await mkdir(this.directory, { recursive: true })
    const path = this.pathFor(stored.id)
    let file: FileHandle
    try {
      file = await open(path, 'wx')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SessionAlreadyExistsError(stored.id)
      throw error
    }
    const record: StoredHeader = {
      record: 'header',
      header: stored,
      inheritedEventCount: inherited as SessionLogOffset,
    }
    try {
      await file.writeFile(`${JSON.stringify(record)}\n`)
      await file.sync()
    } catch (error: unknown) {
      await file.close().catch(() => {})
      await unlink(path).catch(() => {})
      throw error
    }
    const handle = new JsonlSessionHandle(
      this,
      stored.id,
      stored,
      inherited as SessionLogOffset,
      'write',
      path,
      0,
      file,
    )
    this.writers.set(stored.id, handle)
    return handle
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const path = this.pathFor(id)
    const location: SessionLocation = { kind: 'jsonl', path }
    const buffer = await readIfExists(path)
    if (buffer === undefined || buffer.length === 0) throw new SessionPersistenceNotFoundError(id)
    const decoded = decodeLog(buffer, id, location, false)
    if (access === 'read') {
      return new JsonlSessionHandle(
        this,
        id,
        decoded.meta,
        decoded.inheritedEventCount,
        'read',
        path,
        decoded.events.length,
      )
    }

    if (this.writers.has(id) || this.reserved.has(id)) throw new SessionAlreadyOwnedError(id)
    this.reserved.add(id)
    try {
      if (buffer.length > decoded.validBytes) await truncate(path, decoded.validBytes)
      const file = await open(path, 'a')
      const handle = new JsonlSessionHandle(
        this,
        id,
        decoded.meta,
        decoded.inheritedEventCount,
        'write',
        path,
        decoded.events.length,
        file,
      )
      this.writers.set(id, handle)
      return handle
    } finally {
      this.reserved.delete(id)
    }
  }

  async flush(): Promise<void> {
    const failures: unknown[] = []
    await Promise.all(this.writersSnapshot().map(async writer => {
      try {
        await writer.flush()
      } catch (error: unknown) {
        if (!(error instanceof SessionHandleClosedError)) failures.push(error)
      }
    }))
    if (failures.length > 0) {
      throw new AggregateError(failures, 'one or more sessions failed to flush')
    }
  }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted()
    return this.snapshotAt(this.pathFor(id))
  }

  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted()
    let entries: string[]
    try {
      entries = await readdir(this.directory)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const snapshots: SessionPersistenceSnapshot[] = []
    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue
      try {
        const snapshot = await this.snapshotAt(join(this.directory, entry))
        if (snapshot !== undefined) snapshots.push(snapshot)
      } catch {
        // A file that cannot be interpreted is not listed; stat/open surface the refusal.
      }
    }
    return snapshots
  }

  /** Remove one closed write handle from live-event routing. */
  release(handle: JsonlSessionHandle): void {
    if (this.writers.get(handle.id) === handle) this.writers.delete(handle.id)
  }

  /** Report a background append failure without failing the emitting session. */
  logWriteFailure(id: SessionId, error: unknown): void {
    this.ctx.logger.warn(`session persistence: append failed for "${id}": ${error instanceof Error ? error.message : String(error)}`)
  }

  private pathFor(id: SessionId): string {
    return join(this.directory, `${Buffer.from(id, 'utf8').toString('base64url')}.jsonl`)
  }

  private writersSnapshot(): JsonlSessionHandle[] {
    return [...this.writers.values()]
  }

  private async snapshotAt(path: string): Promise<SessionPersistenceSnapshot | undefined> {
    let buffer: Buffer
    let info
    try {
      ;[buffer, info] = await Promise.all([readFile(path), fsStat(path)])
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (buffer.length === 0) return undefined
    const location: SessionLocation = { kind: 'jsonl', path }
    const headerLineEnd = buffer.indexOf(0x0a)
    if (headerLineEnd < 0) return undefined
    let headerRecord: unknown
    try {
      headerRecord = JSON.parse(buffer.subarray(0, headerLineEnd).toString('utf8'))
    } catch (error: unknown) {
      throw corruption(SessionId(path), location, 'has a malformed header record', error)
    }
    if (!isRecord(headerRecord) || headerRecord['record'] !== 'header' || !isRecord(headerRecord['header'])) {
      throw corruption(SessionId(path), location, 'has an invalid header record')
    }
    const header = headerRecord['header'] as unknown as SessionHeader
    if (typeof header.id !== 'string' || header.id.length === 0) {
      throw corruption(SessionId(path), location, 'has an invalid header id')
    }
    assertVersion(header, location)
    const decoded = decodeLog(buffer, header.id, location, false)
    return {
      header: decoded.meta,
      revision: SessionPersistenceRevision(`${info.size}:${info.mtimeMs}`),
      eventCount: decoded.events.length,
      sizeBytes: info.size,
      location,
    }
  }

  private async closeWriters(): Promise<void> {
    await Promise.all(this.writersSnapshot().map(async writer => {
      try {
        await writer.close()
      } catch {
        // Disposal still releases every handle; close failures are not retryable here.
      }
    }))
  }
}

export default JsonlSessionPersistence
