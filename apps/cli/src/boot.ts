/** Profile resolution, bundle expansion, patch layering, and loader startup. @module */
import { Context } from '@dsh-mini/cordis'
import Loader from '@dsh-mini/cordis-plugin-loader'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'yaml'

/** One resolved plugin row handed to the loader. */
export interface ComposedEntry {
  id: string
  /** Absolute module URL (or an unresolved package specifier as a last resort). */
  name: string
  config?: unknown
  disabled?: boolean
  /** Patch file that introduced or last addressed this row. */
  source: string
}

/** Options accepted by composition and boot. */
export interface ComposeOptions {
  profile: string
  patches?: readonly string[]
  /** Skip the `~/.dsh/cordis.patch.yml` layer. */
  home?: string | false
  /** Path to the workspace composition file; `false` skips the layer. Defaults to `<cwd>/agent.cordis.yml`. */
  project?: string | false
}

/** A booted composition. */
export interface BootedProfile {
  ctx: Context
  entries: ComposedEntry[]
}

/** Raw YAML row shape accepted by the patch format. */
interface PatchRow {
  id?: unknown
  name?: unknown
  config?: unknown
  disabled?: unknown
  inject?: unknown
  insert?: unknown
}

const cliRequire = createRequire(import.meta.url)

/** Source checkout root (the directory owning the root `package.json`). */
export const projectRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))

/** Parse one patch document, evaluating `!!js` expressions in the host process. */
function parsePatch(text: string, file: string): PatchRow[] {
  let document: unknown
  try {
    document = parse(text, {
      customTags: [{
        // `!!js` normalizes to the core schema namespace.
        tag: 'tag:yaml.org,2002:js',
        resolve: (source: string) => {
          // Deployment configuration is trusted: it may read `process.cwd()` and similar values.
          const evaluate = new Function(`return (${source})`) as () => unknown
          return evaluate()
        },
      }],
    })
  } catch (error) {
    throw new Error(`failed to parse patch ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (document === null || document === undefined) return []
  if (!Array.isArray(document)) throw new Error(`patch ${file} must be a YAML sequence`)
  return document as PatchRow[]
}

/** Resolve a row's module specifier from the package that authored it. */
function resolveModuleName(name: string, ownerDir: string): string {
  if (name.startsWith('file:')) return name
  if (name.startsWith('.') || path.isAbsolute(name)) {
    return pathToFileURL(path.resolve(ownerDir, name)).href
  }
  try {
    return pathToFileURL(createRequire(path.join(ownerDir, 'package.json')).resolve(name)).href
  } catch {
    return name
  }
}

/** Read a package manifest from the CLI's dependency graph. */
function readManifest(specifier: string): { dir: string; json: Record<string, unknown> } {
  const filename = cliRequire.resolve(`${specifier}/package.json`)
  return { dir: path.dirname(filename), json: cliRequire(filename) as Record<string, unknown> }
}

/** Expand one bundle's patch file into the row map. */
async function loadBundleRows(rows: Map<string, ComposedEntry>, bundleName: string): Promise<void> {
  const { dir, json } = readManifest(bundleName)
  const dsh = json.dsh as { bundle?: { patch?: string } } | undefined
  const patch = dsh?.bundle?.patch
  if (patch === undefined) throw new Error(`${bundleName} does not declare dsh.bundle.patch`)
  const file = path.resolve(dir, patch)
  await applyPatch(rows, await readFile(file, 'utf8'), file, dir)
}

/** Apply one patch layer: `insert` appends, a row by id replaces the addressed entry. */
async function applyPatch(
  rows: Map<string, ComposedEntry>,
  text: string,
  file: string,
  ownerDir: string,
): Promise<void> {
  for (const item of parsePatch(text, file)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`patch ${file}: every item must be a mapping`)
    }
    if ('insert' in item) {
      if (!Array.isArray(item.insert)) throw new Error(`patch ${file}: insert must be a sequence`)
      for (const inserted of item.insert as PatchRow[]) {
        const entry = toEntry(inserted, file, ownerDir)
        if (rows.has(entry.id)) throw new Error(`patch ${file}: duplicate inserted id "${entry.id}"`)
        rows.set(entry.id, entry)
      }
      continue
    }
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new Error(`patch ${file}: every row needs an id`)
    }
    const existing = rows.get(item.id)
    if (existing === undefined) throw new Error(`patch ${file}: unknown row id "${item.id}"`)
    const next: ComposedEntry = {
      ...existing,
      ...item.name === undefined ? {} : { name: resolveModuleName(String(item.name), ownerDir) },
      ...item.config === undefined ? {} : { config: item.config },
      ...item.disabled === undefined ? {} : { disabled: Boolean(item.disabled) },
      source: file,
    }
    if (item.name === undefined && Object.hasOwn(item, 'config') === false
      && item.disabled === undefined) {
      throw new Error(`patch ${file}: row "${item.id}" changes nothing`)
    }
    rows.set(item.id, next)
  }
}

function toEntry(row: PatchRow, file: string, ownerDir: string): ComposedEntry {
  if (typeof row.id !== 'string' || row.id.length === 0) throw new Error(`patch ${file}: every inserted row needs an id`)
  if (typeof row.name !== 'string' || row.name.length === 0) throw new Error(`patch ${file}: row "${row.id}" needs a name`)
  return {
    id: row.id,
    name: resolveModuleName(row.name, ownerDir),
    ...row.config === undefined ? {} : { config: row.config },
    ...row.disabled === undefined ? {} : { disabled: Boolean(row.disabled) },
    source: file,
  }
}

/**
 * Compose the final plugin rows for a profile:
 * bundle patches → profile patch → home patch → workspace `agent.cordis.yml` → explicit `--patch` layers.
 */
export async function composeEntries(options: ComposeOptions): Promise<ComposedEntry[]> {
  const profileName = options.profile.startsWith('@') ? options.profile : `@dsh-mini/profile-${options.profile}`
  const { dir: profileDir, json: profileManifest } = readManifest(profileName)
  const bundles = (profileManifest.dsh as { profile?: unknown } | undefined)?.profile
  if (!Array.isArray(bundles) || bundles.length === 0) {
    throw new Error(`${profileName} does not declare a non-empty dsh.profile list`)
  }

  const rows = new Map<string, ComposedEntry>()
  for (const bundle of bundles) {
    if (typeof bundle !== 'string') throw new Error(`${profileName}: dsh.profile entries must be strings`)
    await loadBundleRows(rows, bundle)
  }

  const profilePatch = path.join(profileDir, 'cordis.patch.yml')
  try {
    await applyPatch(rows, await readFile(profilePatch, 'utf8'), profilePatch, profileDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  if (options.home !== false) {
    const homePatch = options.home ?? path.join(homedir(), '.dsh', 'cordis.patch.yml')
    try {
      await applyPatch(rows, await readFile(homePatch, 'utf8'), homePatch, path.dirname(homePatch))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  if (options.project !== false) {
    const projectFile = options.project ?? path.join(process.cwd(), 'agent.cordis.yml')
    try {
      await applyPatch(rows, await readFile(projectFile, 'utf8'), projectFile, path.dirname(projectFile))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  for (const patch of options.patches ?? []) {
    const file = path.resolve(patch)
    await applyPatch(rows, await readFile(file, 'utf8'), file, path.dirname(file))
  }

  return [...rows.values()]
}

/** Compose and boot the plugin tree through the Cordis loader. */
export async function bootProfile(options: ComposeOptions): Promise<BootedProfile> {
  const entries = await composeEntries(options)
  const ctx = new Context()
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(path.join(projectRoot, 'package.json')).href })
  for (const entry of entries) {
    try {
      await ctx.loader.create({
        name: entry.name,
        ...entry.config === undefined ? {} : { config: entry.config },
        ...entry.disabled === true ? { disabled: true } : {},
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`failed to load plugin "${entry.id}" (${entry.name}): ${reason}`, { cause: error })
    }
  }
  await ctx.loader.await()
  return { ctx, entries }
}

/** Build the row list passed to `--dump-config`. */
export function formatEntries(entries: readonly ComposedEntry[]): string {
  return entries.map(entry => {
    const config = entry.config === undefined ? '' : ` ${JSON.stringify(entry.config)}`
    return `${entry.id}${entry.disabled === true ? ' (disabled)' : ''} <- ${entry.name}${config}`
  }).join('\n')
}
