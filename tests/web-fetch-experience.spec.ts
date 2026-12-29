import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import type { Session, SessionEvent } from '@dsh-mini/session'
import { SystemPrompt } from '@dsh-mini/system-prompt'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import {
  EXPERIENCE_DISCLAIMER,
  EXPERIENCE_EXPIRE_MS,
  EXPERIENCE_SECTION,
  MAX_PROMPT_HOSTS,
  MIN_FAILURES,
  FetchExperienceService,
  FetchExperienceState,
  fetchOutcome,
  parsePersistedExperience,
  renderFetchExperience,
} from '@dsh-mini/web-fetch-experience'

let clock = 2_000_000

function tick(ms: number): void {
  clock += ms
}

function success(): ToolExecutionResult {
  return { isError: false, value: null, content: [] }
}

function failure(code: string): ToolExecutionResult {
  return { isError: true, error: { message: 'boom', info: { name: 'WebError', code } }, content: [] }
}

function exec(name: string, url: string): Pick<ToolExecution, 'name' | 'arguments'> {
  return { name, arguments: { url } }
}

function emitFetch(ctx: Context, url: string, result: ToolExecutionResult): void {
  ctx.emit('tools/result', exec('web-fetch', url) as ToolExecution, result)
}

function correctionCount(decision: PostToolDecision): number {
  return (decision.additionalContexts ?? [])
    .filter(message => message.source.kind === 'web-fetch-experience')
    .length
}

function tempStatePath(): string {
  return join(mkdtempSync(join(tmpdir(), 'dsh-fetch-experience-')), 'state.json')
}

test('fetchOutcome attributes web-fetch results to normalized hosts', () => {
  assert.deepEqual(fetchOutcome(exec('web-fetch', 'https://www.Example.com/a'), success()), {
    host: 'example.com',
    ok: true,
  })
  assert.deepEqual(fetchOutcome(exec('web-fetch', 'https://example.com/a'), failure('WEB_PROVIDER_ERROR')), {
    host: 'example.com',
    ok: false,
  })
  assert.equal(fetchOutcome(exec('read', 'https://example.com/a'), success()), undefined)
  assert.equal(fetchOutcome(exec('web-fetch', 'not a url'), success()), undefined)
  assert.equal(fetchOutcome(exec('web-fetch', 'https://example.com/a'), failure('WEB_ABORTED')), undefined)
  assert.equal(fetchOutcome(exec('web-fetch', 'https://example.com/a'), failure('WEB_BLOCKED_URL')), undefined)
  assert.equal(fetchOutcome(exec('web-fetch', 'https://example.com/a'), failure('INVALID_ARGS')), undefined)
})

test('only repeated failing hosts are flagged, and evidence expires', () => {
  const state = new FetchExperienceState(() => clock)
  for (let index = 0; index < MIN_FAILURES; index++) state.record('broken.example', false)
  for (let index = 0; index < MIN_FAILURES - 1; index++) state.record('flaky.example', false)
  state.record('healthy.example', true)
  state.record('mixed.example', true)
  state.record('mixed.example', false)

  assert.deepEqual(state.failing().map(host => host.host), ['broken.example'])
  assert.deepEqual(state.flaggedByFailure('flaky.example'), { ok: 0, fail: MIN_FAILURES, lastAt: clock })
  assert.equal(state.flaggedByFailure('healthy.example'), undefined)

  for (let index = 0; index < MIN_FAILURES; index++) {
    tick(1_000)
    state.record('flaky.example', false)
  }
  assert.deepEqual(state.failing().map(host => host.host), ['flaky.example', 'broken.example'])

  tick(EXPERIENCE_EXPIRE_MS + 1)
  assert.deepEqual(state.failing(), [], 'old evidence stops informing the prompt')
  assert.deepEqual(state.serialize().hosts, {}, 'expired hosts are dropped on save')
})

test('the prompt list is capped to the most failed hosts', () => {
  const state = new FetchExperienceState(() => clock)
  for (let index = 0; index < MAX_PROMPT_HOSTS + 3; index++) {
    for (let attempts = 0; attempts <= index; attempts++) state.record(`host-${index}.example`, false)
  }
  const failing = state.failing()
  assert.equal(failing.length, MAX_PROMPT_HOSTS)
  assert.equal(failing[0]?.host, `host-${MAX_PROMPT_HOSTS + 2}.example`, 'most failed first')
})

test('a snapshot restores counters and keeps fresher in-memory evidence', () => {
  const state = new FetchExperienceState(() => clock)
  state.record('a.example', false)
  state.record('a.example', false)
  const persisted = state.serialize()
  assert.deepEqual(persisted.hosts['a.example'], { ok: 0, fail: 2, lastAt: clock })

  const restored = new FetchExperienceState(() => clock)
  restored.restore(persisted.hosts)
  restored.record('a.example', false)
  assert.deepEqual(restored.serialize().hosts['a.example'], { ok: 0, fail: 3, lastAt: clock })

  restored.restore({ 'a.example': { ok: 1, fail: 0, lastAt: clock - 1 } })
  assert.equal(restored.serialize().hosts['a.example']?.fail, 3, 'older evidence does not overwrite')
})

test('parsePersistedExperience rejects corrupt documents and skips invalid hosts', () => {
  assert.equal(parsePersistedExperience('{not json'), undefined)
  assert.equal(parsePersistedExperience(JSON.stringify({ version: 99, hosts: {} })), undefined)
  assert.equal(parsePersistedExperience(JSON.stringify({ version: 1 })), undefined)

  const parsed = parsePersistedExperience(JSON.stringify({
    version: 1,
    hosts: {
      good: { ok: 1, fail: 2, lastAt: 1_000 },
      negative: { ok: -1, fail: 2, lastAt: 1_000 },
      empty: { ok: 0, fail: 0, lastAt: 1_000 },
      huge: { ok: 1.5, fail: 2, lastAt: 1_000 },
    },
  }))
  assert.deepEqual(parsed?.hosts, { good: { ok: 1, fail: 2, lastAt: 1_000 } })
})

test('renderFetchExperience is empty without evidence and includes one line per host', () => {
  assert.equal(renderFetchExperience([]), '')
  const hosts = Array.from({ length: MAX_PROMPT_HOSTS }, (_, index) => ({
    host: `host-${index}.example`,
    ok: 0,
    fail: 10 - index,
    lastAt: clock,
  }))
  const text = renderFetchExperience(hosts)
  assert.match(text, new RegExp(EXPERIENCE_DISCLAIMER, 'u'))
  assert.equal(text.split('\n').filter(line => line.startsWith('- ')).length, MAX_PROMPT_HOSTS)
})

test('the service persists host outcomes and restores guidance after a restart', async () => {
  const statePath = tempStatePath()
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(FetchExperienceService, { statePath })

  assert.equal(ctx.webFetchExperience.promptText(), '')
  for (let index = 0; index < MIN_FAILURES; index++) emitFetch(ctx, 'https://Blocked.Example/page', failure('WEB_PROVIDER_ERROR'))
  emitFetch(ctx, 'https://ok.example/page', success())

  const text = ctx.webFetchExperience.promptText()
  assert.match(text, /blocked\.example/u)
  assert.match(text, new RegExp(EXPERIENCE_DISCLAIMER, 'u'))
  const assembly = await ctx.systemPrompt.assemble()
  const section = assembly.sections.find(candidate => candidate.name === EXPERIENCE_SECTION)
  assert.match(section?.text ?? '', /blocked\.example/u, 'the advisory section reaches the assembled prompt')

  const persisted = parsePersistedExperience(readFileSync(statePath, 'utf8'))
  assert.deepEqual(persisted?.hosts['blocked.example']?.fail, MIN_FAILURES)
  assert.equal(persisted?.hosts['ok.example']?.ok, 1)
  await ctx.fiber.dispose()

  const restarted = new Context()
  await restarted.plugin(SystemPrompt, {})
  await restarted.plugin(FetchExperienceService, { statePath })
  assert.match(restarted.webFetchExperience.promptText(), /blocked\.example/u)
})

test('two same-turn failures of one host attach one correction without durable history', async () => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(FetchExperienceService, { statePath: tempStatePath() })

  const session = { id: 'session-1' } as unknown as Session
  const agent = { session }
  const failureResult = failure('WEB_PROVIDER_ERROR')
  const invoke = async (target: string, result: ToolExecutionResult): Promise<PostToolDecision> =>
    ctx.waterfall(
      'tools/post-execute',
      { name: 'web-fetch', arguments: { url: target }, agent } as unknown as ToolExecution,
      result,
      async () => ({ kind: 'accept' }),
    )

  const first = await invoke('https://flaky.example/page', failureResult)
  assert.equal(correctionCount(first), 0, 'a single failure stays silent')
  const second = await invoke('https://flaky.example/other', failureResult)
  assert.equal(correctionCount(second), 1)
  const correction = JSON.stringify(second.additionalContexts?.[0]?.content)
  assert.match(correction, /flaky\.example/u)
  assert.match(correction, /本轮/u, 'the same-turn wording')

  assert.equal(correctionCount(await invoke('https://flaky.example/page', failureResult)), 0, 'at most one correction per turn')
  assert.equal(correctionCount(await invoke('https://other.example/page', failureResult)), 0, 'the cap is shared across hosts')
  assert.equal(correctionCount(await invoke('https://ok.example/page', success())), 0, 'successes never correct')
  assert.equal(correctionCount(await invoke('https://flaky.example/page', failure('WEB_ABORTED'))), 0, 'cancellations are not host evidence')
})

test('a same-turn correction for a previously successful host keeps alternate paths open', async () => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(FetchExperienceService, { statePath: tempStatePath() })

  const session = { id: 'session-1' } as unknown as Session
  const agent = { session }
  const invoke = async (target: string, result: ToolExecutionResult): Promise<PostToolDecision> =>
    ctx.waterfall(
      'tools/post-execute',
      { name: 'web-fetch', arguments: { url: target }, agent } as unknown as ToolExecution,
      result,
      async () => ({ kind: 'accept' }),
    )

  await invoke('https://portal.example/data', success())
  const first = await invoke('https://portal.example/consolidated', failure('WEB_PROVIDER_ERROR'))
  assert.equal(correctionCount(first), 0, 'one failure after a success stays silent')
  const second = await invoke('https://portal.example/other', failure('WEB_PROVIDER_ERROR'))
  assert.equal(correctionCount(second), 1)
  const correction = JSON.stringify(second.additionalContexts?.[0]?.content)
  assert.match(correction, /portal\.example/u)
  assert.match(correction, /不同的路径或端点/u, 'a proven-reachable host keeps untried endpoints available')
  assert.doesNotMatch(correction, /不要继续重试该域名下的页面/u)
})

test('a durable-flagged host corrects on its first failure of the turn', async () => {
  const statePath = tempStatePath()
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    hosts: { 'blocked.example': { ok: 0, fail: MIN_FAILURES, lastAt: 1_000 } },
  }))
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(FetchExperienceService, { statePath })

  const session = { id: 'session-1' } as unknown as Session
  const agent = { session }
  const failureResult = failure('WEB_PROVIDER_ERROR')
  const url = 'https://blocked.example/page'
  const invoke = async (target: string, result: ToolExecutionResult): Promise<PostToolDecision> =>
    ctx.waterfall(
      'tools/post-execute',
      { name: 'web-fetch', arguments: { url: target }, agent } as unknown as ToolExecution,
      result,
      async () => ({ kind: 'accept' }),
    )

  const crossing = await invoke(url, failureResult)
  assert.equal(correctionCount(crossing), 1, 'the durable flag fires without same-turn repetition')
  assert.match(JSON.stringify(crossing.additionalContexts?.[0]?.content), /blocked\.example/u)
  assert.equal(correctionCount(await invoke(url, failureResult)), 0, 'at most one correction per turn')

  ctx.emit('session/event', session, {
    type: 'turn/start', seq: 1, time: 0, data: { turn: 2 },
  } as unknown as SessionEvent)
  assert.equal(correctionCount(await invoke(url, failureResult)), 1, 'a new turn restores the correction budget')
  ctx.emit('session/event', session, {
    type: 'turn/end', seq: 2, time: 0, data: { turn: 2, reason: { kind: 'completed' } },
  } as unknown as SessionEvent)
  assert.equal(correctionCount(await invoke(url, failureResult)), 1, 'a missing turn falls back to the same budget')
})
