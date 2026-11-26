/**
 * Tolerant `.env` loading for the CLI. The project's file may contain plain
 * `KEY=value` lines as well as JSON-style `"KEY": "value",` lines, so parsing
 * accepts both without shell evaluation. Existing process variables win, then
 * the invoking directory's `.env`, then `~/.dsh/.env`.
 * @module @dsh-mini/cli/env
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const ASSIGNMENT_LINE = /^(?:export\s+)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|'([A-Za-z_][A-Za-z0-9_]*)'|([A-Za-z_][A-Za-z0-9_]*))\s*([=:])\s*(.*)$/u

/**
 * Parse a dotenv document into variable assignments. Unrecognized lines are
 * ignored, so comments, blank lines, and unrelated JSON fragments do not
 * prevent the rest of the file from loading.
 * @param text - the file contents.
 * @returns assignments in file order; a later duplicate wins.
 */
export function parseDotEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const rawLine of text.replace(/^﻿/u, '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const match = ASSIGNMENT_LINE.exec(line)
    if (match === null) continue
    const name = match[1] ?? match[2] ?? match[3]
    if (name === undefined) continue
    values[name] = parseValue(match[5] ?? '', match[4] === ':')
  }
  return values
}

function parseValue(raw: string, colonSeparator: boolean): string {
  const value = raw.trim()
  if (value.startsWith('"')) return doubleQuoted(value)
  if (value.startsWith("'")) return singleQuoted(value)
  const withoutComment = value.replace(/\s+#.*$/u, '').trimEnd()
  return colonSeparator ? withoutComment.replace(/,\s*$/u, '') : withoutComment
}

function doubleQuoted(value: string): string {
  let result = ''
  for (let index = 1; index < value.length; index++) {
    const character = value[index]!
    if (character === '"') return result
    if (character === '\\' && index + 1 < value.length) {
      index++
      const escaped = value[index]!
      result += escaped === 'n' ? '\n'
        : escaped === 'r' ? '\r'
          : escaped === 't' ? '\t'
            : escaped
      continue
    }
    result += character
  }
  return result
}

function singleQuoted(value: string): string {
  const end = value.indexOf("'", 1)
  return end === -1 ? value.slice(1) : value.slice(1, end)
}

/** Inputs for {@link loadDotEnv}; tests may substitute the filesystem roots. */
export interface LoadDotEnvOptions {
  /** Directory whose `.env` should be loaded. Defaults to `process.cwd()`. */
  readonly cwd?: string
  /** Home directory containing the optional `.dsh/.env`. Defaults to `os.homedir()`. */
  readonly home?: string
  /** Environment map to update. Defaults to `process.env`. */
  readonly environment?: NodeJS.ProcessEnv
}

/**
 * Load project and user `.env` files into an environment map. Missing files
 * are ignored; existing variables are never overwritten. The project file is
 * applied before the user file, so project values win on conflict.
 * @param options - filesystem roots and target environment.
 */
export async function loadDotEnv(options: LoadDotEnvOptions = {}): Promise<void> {
  const environment = options.environment ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? homedir()
  for (const file of [path.join(cwd, '.env'), path.join(home, '.dsh', '.env')]) {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const [name, value] of Object.entries(parseDotEnv(text))) {
      if (environment[name] === undefined) environment[name] = value
    }
  }
}
