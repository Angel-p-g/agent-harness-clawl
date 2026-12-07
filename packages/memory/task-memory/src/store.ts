/** JSON-file persistence for project task memory: atomic writes and LRU eviction. */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAX_RECORDS } from './types.ts'
import type { MemoryFile, MemoryRecord } from './types.ts'

/** Resolve a leading `~` the same way the session persistence layer does. */
function expandHome(directory: string): string {
  if (directory === '~') return homedir()
  if (directory.startsWith('~/')) return join(homedir(), directory.slice(2))
  return directory
}

/** Storage directory for one run; the project workspace keys the file name. */
export function memoryFileOf(directory: string | undefined, workspace: string): string {
  const root = expandHome(directory ?? process.env.DSH_MEMORY_DIR ?? join(homedir(), '.dsh', 'memory'))
  const hash = createHash('sha1').update(workspace).digest('hex').slice(0, 16)
  return join(root, `${hash}.json`)
}

/** Read one project file; a missing or corrupt file is an empty store. */
export function loadMemoryFile(file: string): MemoryFile {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (_absentOrUnreadable) {
    return { version: 1, records: [] }
  }
  try {
    const parsed = JSON.parse(raw) as MemoryFile
    if (parsed?.version !== 1 || !Array.isArray(parsed.records)) {
      return { version: 1, records: [] }
    }
    return { version: 1, records: parsed.records.filter(record => isRecord(record)) }
  } catch (_corruptFile) {
    // A hand-edited or truncated file must not take the session down.
    return { version: 1, records: [] }
  }
}

function isRecord(value: unknown): value is MemoryRecord {
  const record = value as MemoryRecord
  return typeof record?.id === 'string'
    && (record.kind === 'source' || record.kind === 'tool')
    && typeof record.key === 'string'
    && Number.isSafeInteger(record.yes)
    && Number.isSafeInteger(record.no)
    && typeof record.source === 'string'
    && typeof record.createdAt === 'string'
    && typeof record.updatedAt === 'string'
}

/** Persist one project file atomically, evicting least-recently-updated records past the cap. */
export function saveMemoryFile(file: string, records: readonly MemoryRecord[]): void {
  const retained = [...records]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_RECORDS)
  mkdirSync(join(file, '..'), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ version: 1, records: retained }, null, 2)}\n`)
  renameSync(temp, file)
}
