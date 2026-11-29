import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Point the JSONL backend at a throwaway directory for one test.
 * @returns a restore function that also removes the temporary directory.
 */
export function isolateSessionDir(): () => void {
  const previous = process.env.DSH_SESSION_DIR
  const directory = mkdtempSync(join(tmpdir(), 'dsh-test-sessions-'))
  process.env.DSH_SESSION_DIR = directory
  return () => {
    if (previous === undefined) delete process.env.DSH_SESSION_DIR
    else process.env.DSH_SESSION_DIR = previous
    rmSync(directory, { recursive: true, force: true })
  }
}
