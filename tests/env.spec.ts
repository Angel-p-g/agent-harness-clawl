import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadDotEnv, parseDotEnv } from '../apps/cli/src/env.ts'

test('parses shell-style and JSON-style dotenv lines without shell evaluation', () => {
  const values = parseDotEnv(`
# comment
DEEPSEEK_API_KEY=sk-test
export ARK_API_KEY='ark value'
"ANTHROPIC_BASE_URL": "http://localhost:3000",
TAVILY_API_KEY=tvly-test
QUOTED="line1\\nline2"
EMPTY=
IGNORED LINE
URL=https://example.com/a?x=1#fragment
`)
  assert.deepEqual(values, {
    DEEPSEEK_API_KEY: 'sk-test',
    ARK_API_KEY: 'ark value',
    ANTHROPIC_BASE_URL: 'http://localhost:3000',
    TAVILY_API_KEY: 'tvly-test',
    QUOTED: 'line1\nline2',
    EMPTY: '',
    URL: 'https://example.com/a?x=1#fragment',
  })
})

test('loadDotEnv gives process variables precedence, then project .env, then user .env', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-env-'))
  const project = path.join(root, 'project')
  const home = path.join(root, 'home')
  try {
    await mkdir(project)
    await mkdir(path.join(home, '.dsh'), { recursive: true })
    await writeFile(path.join(project, '.env'), [
      'PROJECT_ONLY=project',
      'SHARED=project',
      'TAVILY_API_KEY=tvly-project',
    ].join('\n'))
    await writeFile(path.join(home, '.dsh', '.env'), [
      'USER_ONLY=user',
      'SHARED=user',
      'TAVILY_API_KEY=tvly-user',
    ].join('\n'))

    const environment: NodeJS.ProcessEnv = {
      EXISTING: 'process',
      SHARED: 'process',
    }
    await loadDotEnv({ cwd: project, home, environment })

    assert.deepEqual(environment, {
      EXISTING: 'process',
      SHARED: 'process',
      PROJECT_ONLY: 'project',
      USER_ONLY: 'user',
      TAVILY_API_KEY: 'tvly-project',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadDotEnv ignores absent project and user files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-env-empty-'))
  try {
    const environment: NodeJS.ProcessEnv = {}
    await loadDotEnv({ cwd: root, home: root, environment })
    assert.deepEqual(environment, {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
