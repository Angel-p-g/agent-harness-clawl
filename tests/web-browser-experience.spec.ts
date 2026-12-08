import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import { SystemPrompt } from '@dsh-mini/system-prompt'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import {
  EXPERIENCE_DISCLAIMER,
  EXPERIENCE_EXPIRE_MS,
  EXPERIENCE_SECTION,
  MAX_PROMPT_ORIGINS,
  MIN_FAILURES,
  BrowserExperienceState,
  WebBrowserExperienceService,
  browserOutcome,
  parsePersistedExperience,
  renderBrowserExperience,
} from '@dsh-mini/web-browser-experience'

let clock = 3_000_000

function tick(ms: number): void {
  clock += ms
}

function success(): ToolExecutionResult {
  return { isError: false, value: null, content: [] }
}

function loginResult(loggedIn: boolean): ToolExecutionResult {
  return { isError: false, value: { loggedIn }, content: [] }
}

function failure(code: string): ToolExecutionResult {
  return { isError: true, error: { message: 'boom', info: { name: 'WebError', code } }, content: [] }
}

function exec(action: string, url?: string): Pick<ToolExecution, 'name' | 'arguments'> {
  return { name: 'web-browser', arguments: { action, ...url === undefined ? {} : { url } } }
}

function emitBrowser(ctx: Context, action: string, url: string, result: ToolExecutionResult): void {
  ctx.emit('tools/result', exec(action, url) as ToolExecution, result)
}

function tempStatePath(): string {
  return join(mkdtempSync(join(tmpdir(), 'dsh-browser-experience-')), 'state.json')
}

test('browserOutcome attributes URL-bearing actions to their origin', () => {
  assert.deepEqual(browserOutcome(exec('open', 'https://www.Example.com:8443/a'), success()), {
    kind: 'open',
    origin: 'https://www.example.com:8443',
    ok: true,
  })
  assert.deepEqual(browserOutcome(exec('open', 'https://example.com/a'), failure('WEB_BROWSER_NAVIGATION_ERROR')), {
    kind: 'open',
    origin: 'https://example.com',
    ok: false,
  })
  assert.deepEqual(browserOutcome(exec('login', 'https://example.com/login'), loginResult(true)), {
    kind: 'login',
    origin: 'https://example.com',
  })

  assert.equal(browserOutcome(exec('open', 'https://example.com/a'), failure('WEB_BROWSER_DUPLICATE_URL')), undefined)
  assert.equal(browserOutcome(exec('login', 'https://example.com/login'), loginResult(false)), undefined)
  assert.equal(browserOutcome(exec('click'), success()), undefined, 'actions without a URL are ignored')
  assert.equal(browserOutcome({ name: 'web-fetch', arguments: { url: 'https://example.com' } }, success()), undefined)
  assert.equal(browserOutcome(exec('open', 'file:///tmp/a'), success()), undefined)
  assert.equal(browserOutcome(exec('open', 'not a url'), success()), undefined)
})

test('saved logins and repeated open failures are tracked separately', () => {
  const state = new BrowserExperienceState(() => clock)
  state.recordOpen('https://broken.example', false)
  state.recordOpen('https://broken.example', false)
  assert.deepEqual(state.failing(), [], 'two failures are not enough')

  state.recordOpen('https://broken.example', false)
  state.recordOpen('https://healthy.example', true)
  assert.deepEqual(state.failing().map(entry => entry.origin), ['https://broken.example'])
  assert.deepEqual(state.signedIn(), [])

  tick(1_000)
  state.recordLogin('https://members.example')
  tick(1_000)
  state.recordLogin('https://admin.example')
  assert.deepEqual(state.signedIn().map(entry => entry.origin), ['https://admin.example', 'https://members.example'])
})

test('evidence expires and disappears from the prompt and the snapshot', () => {
  const state = new BrowserExperienceState(() => clock)
  for (let index = 0; index < MIN_FAILURES; index++) state.recordOpen('https://broken.example', false)
  state.recordLogin('https://members.example')
  assert.notEqual(state.failing().length, 0)
  assert.notEqual(state.signedIn().length, 0)

  tick(EXPERIENCE_EXPIRE_MS + 1)
  assert.deepEqual(state.failing(), [])
  assert.deepEqual(state.signedIn(), [])
  assert.deepEqual(state.serialize().origins, {})
})

test('a snapshot restores counters and keeps fresher in-memory evidence', () => {
  const state = new BrowserExperienceState(() => clock)
  state.recordOpen('https://a.example', false)
  state.recordLogin('https://a.example')
  const persisted = state.serialize()
  assert.deepEqual(persisted.origins['https://a.example'], {
    opens: 0,
    failures: 1,
    logins: 1,
    lastAt: clock,
    loginAt: clock,
    failureAt: clock,
  })

  const restored = new BrowserExperienceState(() => clock)
  restored.restore(persisted.origins)
  assert.equal(restored.signedIn()[0]?.origin, 'https://a.example')
  restored.restore({ 'https://a.example': { opens: 9, failures: 0, logins: 0, lastAt: clock - 1 } })
  assert.equal(restored.failing().length, 0)
  assert.equal(restored.serialize().origins['https://a.example']?.opens, 0, 'older evidence does not overwrite')
})

test('parsePersistedExperience rejects corrupt documents and skips invalid origins', () => {
  assert.equal(parsePersistedExperience('{not json'), undefined)
  assert.equal(parsePersistedExperience(JSON.stringify({ version: 99, origins: {} })), undefined)
  assert.equal(parsePersistedExperience(JSON.stringify({ version: 1 })), undefined)

  const parsed = parsePersistedExperience(JSON.stringify({
    version: 1,
    origins: {
      good: { opens: 1, failures: 3, logins: 1, lastAt: 1_000, loginAt: 900, failureAt: 1_000 },
      negative: { opens: -1, failures: 0, logins: 0, lastAt: 1_000 },
      fractional: { opens: 1.5, failures: 0, logins: 0, lastAt: 1_000 },
      badTimestamp: { opens: 1, failures: 0, logins: 0, lastAt: 1_000, loginAt: -5 },
    },
  }))
  assert.deepEqual(Object.keys(parsed?.origins ?? {}), ['good'])
})

test('renderBrowserExperience is empty without evidence and names both lists', () => {
  assert.equal(renderBrowserExperience([], []), '')
  const signedIn = [{ origin: 'https://members.example', opens: 1, failures: 0, logins: 2, lastAt: clock, loginAt: clock }]
  const failing = [{ origin: 'https://broken.example', opens: 0, failures: 4, logins: 0, lastAt: clock, failureAt: clock }]
  const text = renderBrowserExperience(signedIn, failing)
  assert.match(text, /members\.example/u)
  assert.match(text, /broken\.example/u)
  assert.match(text, /失败 4 次/u)
  assert.match(text, new RegExp(EXPERIENCE_DISCLAIMER, 'u'))
  assert.equal(text.split('\n').filter(line => line.startsWith('- ')).length, 2)
})

test('the prompt lists stay capped per category', () => {
  const state = new BrowserExperienceState(() => clock)
  for (let index = 0; index < MAX_PROMPT_ORIGINS + 2; index++) {
    state.recordLogin(`https://site-${index}.example`)
    for (let attempt = 0; attempt < MIN_FAILURES + index; attempt++) {
      state.recordOpen(`https://broken-${index}.example`, false)
    }
  }
  assert.equal(state.signedIn().length, MAX_PROMPT_ORIGINS)
  assert.equal(state.failing().length, MAX_PROMPT_ORIGINS)
})

test('the service persists browser outcomes and restores guidance after a restart', async () => {
  const statePath = tempStatePath()
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(WebBrowserExperienceService, { statePath })

  assert.equal(ctx.webBrowserExperience.promptText(), '')
  emitBrowser(ctx, 'login', 'https://Members.Example.com/login', loginResult(true))
  for (let index = 0; index < MIN_FAILURES; index++) {
    emitBrowser(ctx, 'open', 'https://members.example.com/page', failure('WEB_BROWSER_NAVIGATION_ERROR'))
  }

  const text = ctx.webBrowserExperience.promptText()
  assert.match(text, /https:\/\/members\.example\.com/u)
  const assembly = await ctx.systemPrompt.assemble()
  const section = assembly.sections.find(candidate => candidate.name === EXPERIENCE_SECTION)
  assert.match(section?.text ?? '', /members\.example\.com/u, 'the advisory section reaches the assembled prompt')

  const persisted = parsePersistedExperience(readFileSync(statePath, 'utf8'))
  assert.equal(persisted?.origins['https://members.example.com']?.logins, 1)
  assert.equal(persisted?.origins['https://members.example.com']?.failures, MIN_FAILURES)
  await ctx.fiber.dispose()

  const restarted = new Context()
  await restarted.plugin(SystemPrompt, {})
  await restarted.plugin(WebBrowserExperienceService, { statePath })
  assert.match(restarted.webBrowserExperience.promptText(), /https:\/\/members\.example\.com/u)
})
