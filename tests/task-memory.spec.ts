import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { assembleContextFor } from '@dsh-mini/agent'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import {
  MEMORY_DISCLAIMER,
  MEMORY_MAX_PROMPT_TOKENS,
  MAX_INJECTED_RECORDS,
  domainOf,
  estimateTokens,
  renderMemoryPrompt,
} from '@dsh-mini/task-memory'
import { loadMemoryFile, memoryFileOf, saveMemoryFile } from '../packages/memory/task-memory/src/store.ts'
import { MAX_RECORDS, RETENTION_DAYS } from '../packages/memory/task-memory/src/types.ts'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

function record(id: string, yes: number, no: number, updatedAt = new Date().toISOString()) {
  const [kind, key] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)]
  return {
    id,
    kind: kind as 'source' | 'tool',
    key,
    yes,
    no,
    source: 'session-test',
    createdAt: updatedAt,
    updatedAt,
  }
}

function execution(name: string, url?: string): ToolExecution {
  return {
    callId: ToolCallId(`call_${randomUUID()}`),
    rootCallId: ToolCallId(`call_${randomUUID()}`),
    name,
    arguments: url === undefined ? {} : { url },
  } as ToolExecution
}

test('renders only records past the signed threshold, negative first, within budget', () => {
  const records = [
    record('source:good.com', 3, 0),
    record('source:bad.com', 1, 4),
    record('tool:read', 2, 2),
    record('tool:write', 1, 1),
  ]
  const text = renderMemoryPrompt(records)
  assert.match(text, /来源 good\.com/u)
  assert.match(text, /来源 bad\.com/u)
  assert.doesNotMatch(text, /tool:read|工具 read/u)
  assert.doesNotMatch(text, /write/u)
  const badIndex = text.indexOf('bad.com')
  const goodIndex = text.indexOf('good.com')
  assert.ok(badIndex < goodIndex, 'rejected sources render before confirmed ones')
  assert.match(text, new RegExp(MEMORY_DISCLAIMER, 'u'))
  assert.ok(estimateTokens(text) <= MEMORY_MAX_PROMPT_TOKENS)
})

test('stale records leave the prompt but stay on disk', () => {
  const stale = new Date(Date.now() - (RETENTION_DAYS + 1) * 86_400_000).toISOString()
  const text = renderMemoryPrompt([record('source:old.com', 5, 0, stale)])
  assert.equal(text, '')
})

test('more than MAX_INJECTED_RECORDS qualifying records stay within the line cap', () => {
  const records = Array.from({ length: MAX_INJECTED_RECORDS + 4 }, (_, index) =>
    record(`source:site-${index}.com`, index % 2 === 0 ? 5 : 0, index % 2 === 0 ? 0 : 5))
  const text = renderMemoryPrompt(records)
  const lines = text.split('\n').filter(line => line.startsWith('- '))
  assert.ok(lines.length > 0, 'at least the strongest records fit the budget')
  assert.ok(lines.length <= MAX_INJECTED_RECORDS)
  assert.ok(estimateTokens(text) <= MEMORY_MAX_PROMPT_TOKENS)
})

test('a rejected record flips its sign and renders as negative experience', () => {
  const text = renderMemoryPrompt([record('source:flip.com', 3, 5)])
  assert.match(text, /不可靠|避免作为主要依据/u)
  assert.doesNotMatch(text, /优先参考/u)
})

test('net evidence of one stays out of the prompt in either direction', () => {
  assert.equal(renderMemoryPrompt([record('source:weak.com', 3, 2)]), '')
  assert.equal(renderMemoryPrompt([record('source:weak.com', 2, 3)]), '')
})

test('memoryFileOf is deterministic per workspace and isolates directories', () => {
  const first = memoryFileOf('/tmp/mem-a', '/work/project')
  const second = memoryFileOf('/tmp/mem-a', '/work/project')
  const other = memoryFileOf('/tmp/mem-a', '/work/other')
  assert.equal(first, second)
  assert.notEqual(first, other)
  assert.ok(first.startsWith('/tmp/mem-a/'))
  assert.match(first, /\.json$/u)
})

test('a corrupt memory file loads as an empty store', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-memory-corrupt-'))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  const file = join(root, 'corrupt.json')
  await writeFile(file, '{ not valid json')
  assert.deepEqual(loadMemoryFile(file), { version: 1, records: [] })
  assert.deepEqual(loadMemoryFile(join(root, 'missing.json')), { version: 1, records: [] })
})

test('domain extraction covers web-fetch targets only', () => {
  assert.equal(domainOf(execution('web-fetch', 'https://www.example.com/a?b=c')), 'example.com')
  assert.equal(domainOf(execution('web-fetch', 'not a url')), undefined)
  assert.equal(domainOf(execution('web-fetch')), undefined)
  assert.equal(domainOf(execution('read')), undefined)
})

test('feedback attribution, persistence round-trip, and prompt injection', async (t) => {
  const restoreSessionDir = isolateSessionDir()
  // Sandboxed writes only reach the launch cwd, so the memory dir lives there too.
  const memoryRoot = await mkdtemp(join(process.cwd(), '.dsh-task-memory-'))
  const previousMemoryDir = process.env.DSH_MEMORY_DIR
  process.env.DSH_MEMORY_DIR = memoryRoot
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  t.after(async () => {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await rm(memoryRoot, { recursive: true, force: true })
    if (previousMemoryDir === undefined) delete process.env.DSH_MEMORY_DIR
    else process.env.DSH_MEMORY_DIR = previousMemoryDir
  })

  const memory = ctx.taskMemory
  const handle = await ctx.agents.create({
    sessionId: SessionId(`dsh-${randomUUID()}`),
    agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
    meta: { cwd: process.cwd() },
  })
  const session = handle.agent.session
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({
    agent: handle.agent,
    modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
    signal,
  })
  try {
    const call = async (name: string, args: object): Promise<Readonly<ToolExecutionResult> | undefined> => {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: ToolCallId(`call_${name}_${randomUUID()}`),
          name,
          arguments: JSON.stringify(args),
        }],
        signal,
        agent: handle.agent,
        toolSet,
      })
      return batch.results[0]?.result
    }

    const section = () =>
      ctx.systemPrompt.assemble(assembleContextFor(handle.agent))
        .then(assembly => assembly.sections.find(entry => entry.name === 'task-memory')?.text ?? '')

    assert.equal(await section(), '', 'an empty store injects nothing')

    session.append('turn/start', { turn: 1 })
    await call('write', { file_path: join(memoryRoot, 'a.txt'), content: 'ok' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const skipped = memory.feedback(session, 'yes')
    assert.equal(skipped.updated.length, 1)
    assert.equal(skipped.updated[0]?.kind, 'tool')
    assert.equal(skipped.updated[0]?.key, 'write')
    assert.equal(memory.records().length, 1)

    const file = memoryFileOf(memoryRoot, process.cwd())
    const onDisk = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.records[0]?.id, 'tool:write')
    assert.equal(onDisk.records[0]?.yes, 1)
    assert.equal(typeof onDisk.records[0]?.source, 'string')
    assert.equal(typeof onDisk.records[0]?.updatedAt, 'string')

    session.append('turn/start', { turn: 2 })
    await call('write', { file_path: join(memoryRoot, 'b.txt'), content: 'ok' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const second = memory.feedback(session, 'yes')
    assert.equal(second.updated.length, 1)
    const confirmed = memory.records().find(entry => entry.id === 'tool:write')
    assert.equal(confirmed?.yes, 2)
    assert.match(await section(), /工具 write/u)

    session.append('turn/start', { turn: 3 })
    await call('read', { file_path: '/definitely-missing' })
    await call('read', { file_path: '/also-missing' })
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    const rejected = memory.feedback(session, 'no')
    assert.equal(rejected.updated.length, 1)
    assert.equal(rejected.updated[0]?.key, 'read')
    const penalized = memory.records().find(entry => entry.id === 'tool:read')
    assert.equal(penalized?.no, 1, 'one verdict applies once per record per turn')
    assert.doesNotMatch(await section(), /工具 read/u, 'net evidence of one stays out of the prompt')

    session.append('turn/start', { turn: 4 })
    await call('read', { file_path: '/still-missing' })
    session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
    memory.feedback(session, 'no')
    const text = await section()
    const readIndex = text.indexOf('工具 read')
    const writeIndex = text.indexOf('工具 write')
    assert.ok(readIndex >= 0)
    assert.ok(writeIndex >= 0)
    assert.ok(readIndex < writeIndex, 'rejected tools render before confirmed ones')
    assert.match(text, /优先考虑替代工具/u)

    const cleared = memory.clear()
    assert.equal(cleared, 2)
    assert.equal(memory.records().length, 0)
    assert.equal(await section(), '')
    const afterClear = memory.feedback(session, 'yes')
    assert.equal(afterClear.updated.length, 0, 'stale turn observations are dropped after clear')
  } finally {
    toolSet.dispose()
    await handle.dispose()
  }
})

test('the store caps records and evicts the least recently updated', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-memory-store-'))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  const file = join(root, 'project.json')
  const now = Date.now()
  const records = Array.from({ length: MAX_RECORDS + 10 }, (_, index) =>
    record(`source:site-${index}.com`, 1, 0, new Date(now - index * 1000).toISOString()))
  saveMemoryFile(file, records)
  const files = await readdir(root)
  assert.equal(files.length, 1, 'the temporary write file is renamed away')
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.records.length, MAX_RECORDS)
  assert.equal(persisted.records[0]?.id, 'source:site-0.com', 'the oldest records are evicted first')
  const reloaded = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(Array.isArray(reloaded.records))
})
