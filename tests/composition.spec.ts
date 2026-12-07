import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { composeEntries } from '../apps/cli/src/boot.ts'

async function makeProjectFile(lines: readonly string[]): Promise<string> {
  const dir = await mkdtemp(path.join(process.cwd(), '.dsh-composition-test-'))
  const file = path.join(dir, 'agent.cordis.yml')
  await writeFile(file, [...lines, ''].join('\n'))
  return file
}

function cleanup(file: string): Promise<void> {
  return rm(path.dirname(file), { recursive: true, force: true })
}

test('agent.cordis.yml inserts new plugin rows after the bundle rows', async () => {
  const file = await makeProjectFile([
    '- insert:',
    '    - id: probe-web',
    '      name: "@dsh-mini/web"',
  ])
  try {
    const entries = await composeEntries({ profile: 'headless', home: false, project: file })
    const probe = entries.find(entry => entry.id === 'probe-web')
    assert.ok(probe !== undefined, 'the workspace row was appended')
    assert.match(probe.name, /packages\/web\/web\/src/u, 'the module specifier resolves from the workspace')
    assert.equal(probe.source, file)
    const webIndex = entries.findIndex(entry => entry.id === 'web')
    const probeIndex = entries.findIndex(entry => entry.id === 'probe-web')
    assert.ok(probeIndex > webIndex, 'the workspace layer lands after the bundle layer')
  } finally {
    await cleanup(file)
  }
})

test('agent.cordis.yml replaces the whole config of an addressed row', async () => {
  const file = await makeProjectFile([
    '- id: agent-loop',
    '  config:',
    '    maxParallelToolCalls: 3',
  ])
  try {
    const entries = await composeEntries({ profile: 'headless', home: false, project: file })
    const row = entries.find(entry => entry.id === 'agent-loop')
    assert.ok(row !== undefined)
    assert.deepEqual(row.config, { maxParallelToolCalls: 3 }, 'the workspace layer wins over the profile patch')
    assert.equal(row.source, file)
  } finally {
    await cleanup(file)
  }
})

test('a missing agent.cordis.yml is not an error', async () => {
  const without = await composeEntries({ profile: 'headless', home: false, project: false })
  const missing = await composeEntries({
    profile: 'headless',
    home: false,
    project: path.join(tmpdir(), `dsh-absent-${Date.now()}`, 'agent.cordis.yml'),
  })
  assert.deepEqual(missing.map(entry => entry.id), without.map(entry => entry.id))
})
