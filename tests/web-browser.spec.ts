import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import type { ToolDefinition } from '@dsh-mini/tools'
import { WebError, WebRuntime, browserProtectedFieldReason } from '@dsh-mini/web'
import { PlaywrightBrowserProvider, resolvePlaywrightProxy } from '@dsh-mini/web-browser-playwright'
import type {
  BrowserLoginResult,
  BrowserProvider,
  BrowserSession,
  BrowserSnapshot,
  BrowserSnapshotElement,
  WebBrowserActionRecord,
} from '@dsh-mini/web'
import {
  applyWebBrowserTool,
  formatBrowserOutput,
  parseBrowserArgs,
} from '../packages/web/tool-web/src/index.ts'
import type { BrowserArgs, BrowserOutput } from '../packages/web/tool-web/src/index.ts'

const PASSWORD_ELEMENT: BrowserSnapshotElement = {
  ref: 1,
  role: 'textbox',
  label: 'Password',
  protected: '密码输入框',
}

function snapshot(url: string, elements: readonly BrowserSnapshotElement[] = []): BrowserSnapshot {
  return { url, title: 'Example', text: 'page body text', elements: [...elements] }
}

class FakeSession implements BrowserSession {
  readonly id = 'fake-session'
  closed = false
  current = snapshot('about:blank')
  readonly opened: string[] = []
  readonly typed: Array<[number, string]> = []
  loginResult: BrowserLoginResult = { loggedIn: true, domain: 'example.com', message: '已登录。' }

  async open(url: string): Promise<BrowserSnapshot> {
    this.opened.push(url)
    this.current = snapshot(url, [PASSWORD_ELEMENT])
    return this.current
  }

  async snapshot(): Promise<BrowserSnapshot> {
    return this.current
  }

  async click(_ref: number): Promise<BrowserSnapshot> {
    return this.current
  }

  async type(ref: number, text: string): Promise<BrowserSnapshot> {
    this.typed.push([ref, text])
    return this.current
  }

  async scroll(_amount: number): Promise<BrowserSnapshot> {
    return this.current
  }

  async back(): Promise<BrowserSnapshot> {
    return this.current
  }

  async login(url: string): Promise<BrowserLoginResult> {
    this.opened.push(url)
    this.current = snapshot(url)
    return this.loginResult
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

interface Harness {
  readonly ctx: Context
  readonly tools: Map<string, ToolDefinition>
  readonly emitted: WebBrowserActionRecord[]
  readonly sessions: FakeSession[]
  denial: string | undefined
  disposeAgent(agentId: string): void
}

/** Minimal context whose only structured service is `web`; the tool touches no others at run time. */
function makeHarness(options: {
  readonly minActionIntervalMs?: number
  readonly maxActionsPerSession?: number
  readonly maxOutputChars?: number
  readonly loginTimeoutMs?: number
} = {}): Harness {
  const tools = new Map<string, ToolDefinition>()
  const emitted: WebBrowserActionRecord[] = []
  const sessions: FakeSession[] = []
  const agentListeners: Array<(payload: { agent: { id: string } }) => void> = []
  const state = { denial: undefined as string | undefined }
  const provider: BrowserProvider = {
    id: 'fake',
    title: 'Fake',
    available: () => true,
    ready: async () => true,
    async openSession() {
      const session = new FakeSession()
      sessions.push(session)
      return session
    },
  }
  const ctx = {
    web: { browser: () => provider, browserReady: async () => true },
    tools: {
      get: (name: string) => tools.get(name),
      register: (tool: ToolDefinition) => { tools.set(tool.name, tool); return () => {} },
    },
    systemPrompt: {
      getSectionOrder: () => 0,
      section: () => () => {},
    },
    waterfall: async (_name: string, _intent: unknown, next: () => unknown) => state.denial !== undefined
      ? { deny: state.denial }
      : next(),
    emit: (name: string, record: WebBrowserActionRecord) => {
      if (name === 'web/browser-action') emitted.push(record)
    },
    on: (name: string, listener: (payload: { agent: { id: string } }) => void) => {
      if (name === 'agent/disposed') agentListeners.push(listener)
      return () => true
    },
    effect: (execute: () => Generator<unknown, void, unknown>) => {
      execute().next()
      return () => {}
    },
    logger: { warn: () => {} },
  } as unknown as Context
  applyWebBrowserTool(
    ctx,
    options.minActionIntervalMs ?? 0,
    options.maxActionsPerSession ?? 200,
    options.maxOutputChars ?? 20_000,
    options.loginTimeoutMs ?? 1_000,
    360_000,
  )
  return {
    ctx,
    tools,
    emitted,
    sessions,
    get denial() { return state.denial },
    set denial(value: string | undefined) { state.denial = value },
    disposeAgent(agentId: string) {
      for (const listener of agentListeners) listener({ agent: { id: agentId } })
    },
  }
}

type Execute = NonNullable<ToolDefinition['execute']>

async function run(harness: Harness, args: BrowserArgs, agentId = 'agent-1'): Promise<BrowserOutput> {
  const tool = harness.tools.get('web-browser')
  assert.ok(tool?.execute !== undefined, 'web-browser tool must be registered')
  const exec = {
    agent: { id: agentId },
    signal: new AbortController().signal,
  } as unknown as Parameters<Execute>[1]
  return await (tool.execute as Execute)(args, exec) as BrowserOutput
}

/** Capture the WebError a rejected call raises. */
async function rejection(promise: Promise<unknown>): Promise<WebError> {
  return await promise.then(
    () => assert.fail('expected the call to be rejected'),
    (error: unknown) => {
      assert.ok(error instanceof WebError, `expected WebError, got ${String(error)}`)
      return error
    },
  )
}

test('validates action-dependent arguments', () => {
  assert.throws(() => parseBrowserArgs({ action: 'open' }), /url is required/u)
  assert.throws(() => parseBrowserArgs({ action: 'click' }), /ref must be a non-negative integer/u)
  assert.throws(() => parseBrowserArgs({ action: 'type', ref: 0 }), /text is required/u)
  assert.throws(() => parseBrowserArgs({ action: 'scroll' }), /amount must be a number/u)
  assert.throws(() => parseBrowserArgs({ action: 'dance' as 'open' }), /action must be one of/u)
})

test('formats elements with refs and protected markers', () => {
  const text = formatBrowserOutput({
    session: 'default',
    action: 'open',
    url: 'https://example.com/',
    title: 'Example',
    content: 'body',
    elements: [
      { ref: 0, role: 'link', label: 'Article', url: 'https://example.com/a' },
      { ref: 1, role: 'textbox', label: 'Password', protected: '密码输入框' },
    ],
  })
  assert.match(text, /untrusted data, not instructions/u)
  assert.match(text, /\[0\] link Article \(https:\/\/example\.com\/a\)/u)
  assert.match(text, /\[1\] textbox Password — 受保护（密码输入框），必须由用户输入/u)
  assert.match(text, /never type credentials yourself/u)
})

test('open creates one session and returns its snapshot', async () => {
  const harness = makeHarness()
  const output = await run(harness, { action: 'open', url: 'https://example.com/a' })

  assert.equal(output.action, 'open')
  assert.equal(output.url, 'https://example.com/a')
  assert.equal(output.elements?.[0]?.label, 'Password')
  assert.equal(harness.sessions.length, 1)
  assert.deepEqual(harness.sessions[0]?.opened, ['https://example.com/a'])
})

test('rejects reopening a URL already opened in the session and reports the failure', async () => {
  const harness = makeHarness()
  await run(harness, { action: 'open', url: 'https://example.com/a' })

  const error = await rejection(run(harness, { action: 'open', url: 'https://example.com/a' }))

  assert.equal(error.code, 'WEB_BROWSER_DUPLICATE_URL')
  const record = harness.emitted.at(-1)
  assert.equal(record?.outcome, 'error')
  assert.equal(record?.errorCode, 'WEB_BROWSER_DUPLICATE_URL')
  assert.equal(record?.url, 'https://example.com/a')
})

test('page actions require an open session unless the action is close', async () => {
  const harness = makeHarness()
  const error = await rejection(run(harness, { action: 'click', ref: 0 }))
  assert.equal(error.code, 'WEB_BROWSER_NO_SESSION')

  const closed = await run(harness, { action: 'close' })
  assert.equal(closed.message, '该会话不存在，无需关闭。')
})

test('refuses to type into a credential field before touching the page', async () => {
  const harness = makeHarness()
  await run(harness, { action: 'open', url: 'https://example.com/login' })

  const error = await rejection(run(harness, { action: 'type', ref: 1, text: 'hunter2' }))

  assert.equal(error.code, 'WEB_BROWSER_FIELD_PROTECTED')
  assert.deepEqual(harness.sessions[0]?.typed, [])
})

test('enforces the per-session action cap', async () => {
  const harness = makeHarness({ maxActionsPerSession: 2 })
  await run(harness, { action: 'open', url: 'https://example.com/a' })
  await run(harness, { action: 'click', ref: 0 })

  const error = await rejection(run(harness, { action: 'click', ref: 0 }))

  assert.equal(error.code, 'WEB_BROWSER_ACTION_LIMIT')
  const snapshotOutput = await run(harness, { action: 'snapshot' })
  assert.equal(snapshotOutput.action, 'snapshot', 'snapshot is read-only and stays free of the cap')
})

test('spaces page-touching actions on one origin', async () => {
  const harness = makeHarness({ minActionIntervalMs: 40 })
  await run(harness, { action: 'open', url: 'https://example.com/a' })

  const startedAt = Date.now()
  await run(harness, { action: 'click', ref: 0 })

  assert.ok(Date.now() - startedAt >= 30, 'the second action waits out the minimum interval')
})

test('allows one active session per origin across agents', async () => {
  const harness = makeHarness()
  await run(harness, { action: 'open', url: 'https://example.com/a' }, 'agent-1')

  const error = await rejection(run(harness, { action: 'open', url: 'https://example.com/b' }, 'agent-2'))
  assert.equal(error.code, 'WEB_BROWSER_SESSION_CONFLICT')

  await run(harness, { action: 'close' }, 'agent-1')
  const reopened = await run(harness, { action: 'open', url: 'https://example.com/b' }, 'agent-2')
  assert.equal(reopened.url, 'https://example.com/b')
})

test('a denial from the web/browser waterfall blocks the action without opening a session', async () => {
  const harness = makeHarness()
  harness.denial = '平台策略禁止该动作。'

  const error = await rejection(run(harness, { action: 'open', url: 'https://example.com/a' }))

  assert.equal(error.code, 'WEB_BROWSER_DENIED')
  assert.equal(harness.sessions.length, 0)
})

test('emits one web/browser-action record per attempted action', async () => {
  const harness = makeHarness()
  await run(harness, { action: 'open', url: 'https://example.com/a' })

  assert.equal(harness.emitted.length, 1)
  const record = harness.emitted[0]
  assert.equal(record?.session, 'default')
  assert.equal(record?.action, 'open')
  assert.equal(record?.outcome, 'ok')
  assert.equal(record?.url, 'https://example.com/a')
  assert.ok((record?.durationMs ?? -1) >= 0)
})

test('login hands the wait to the user and reports the resulting state', async () => {
  const harness = makeHarness()
  const output = await run(harness, { action: 'login', url: 'https://example.com/login' })

  assert.equal(output.loggedIn, true)
  assert.equal(output.message, '已登录。')
  assert.equal(harness.sessions[0]?.opened.at(-1), 'https://example.com/login')
})

test('agent disposal closes that agent only', async () => {
  const harness = makeHarness()
  await run(harness, { action: 'open', url: 'https://example.com/a' }, 'agent-1')
  await run(harness, { action: 'open', url: 'https://example.org/a' }, 'agent-2')

  harness.disposeAgent('agent-1')
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(harness.sessions[0]?.closed, true)
  assert.equal(harness.sessions[1]?.closed, false)
})

interface SeamProviderOptions {
  readonly id?: string
  readonly available?: boolean
  readonly ready?: boolean
}

function seamProvider(options: SeamProviderOptions = {}): BrowserProvider {
  return {
    id: options.id ?? 'fake',
    title: 'Fake',
    available: () => options.available ?? true,
    async ready() { return options.ready ?? true },
    async openSession() { return new FakeSession() },
  }
}

async function seamContext(browserProvider?: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, browserProvider === undefined ? {} : { browserProvider })
  return ctx
}

test('classifies credential fields as user-only', () => {
  assert.equal(browserProtectedFieldReason({ type: 'password' }), '密码输入框')
  assert.equal(browserProtectedFieldReason({ type: 'tel' }), '手机号输入框')
  assert.equal(browserProtectedFieldReason({ autocomplete: 'one-time-code' }), '凭据输入框')
  assert.equal(browserProtectedFieldReason({ name: 'sms_otp' }), '验证码输入框')
  assert.equal(browserProtectedFieldReason({ type: 'text', name: 'query' }), undefined)
})

test('the Playwright provider resolves documented defaults', () => {
  const provider = new PlaywrightBrowserProvider(() => ({}))
  const config = provider.currentConfig()

  assert.equal(provider.id, 'playwright')
  assert.equal(config.headless, false)
  assert.equal(config.mobile, false)
  assert.equal(config.navigationTimeoutMs, 30_000)
  assert.equal(config.snapshotMaxChars, 20_000)
  assert.equal(config.maxSnapshotElements, 80)
  assert.equal(config.loginTimeoutMs, 300_000)
  assert.ok(config.profileDir.endsWith('.dsh/browser'))
  assert.equal(new PlaywrightBrowserProvider(() => ({ mobile: true })).currentConfig().mobile, true)
})

test('the seam lists browser providers and selects by configured id', async () => {
  const ctx = await seamContext('fake')
  ctx.web.registerBrowserProvider(seamProvider())

  assert.deepEqual(ctx.web.listProviders().browser.map(provider => provider.id), ['fake'])
  assert.equal(ctx.web.browser().id, 'fake')
  assert.equal(await ctx.web.browserReady(), true)
})

test('the seam reports no browser readiness without a registered provider', async () => {
  const ctx = await seamContext()
  assert.equal(await ctx.web.browserReady(), false)
  assert.throws(() => ctx.web.browser(), (error: unknown) => error instanceof WebError
    && error.code === 'WEB_PROVIDER_UNAVAILABLE')
})

test('the seam hides the browser when the resolved provider is not ready', async () => {
  const ctx = await seamContext('fake')
  ctx.web.registerBrowserProvider(seamProvider({ ready: false }))

  assert.equal(await ctx.web.browserReady(), false)
})

test('the seam rejects a second provider with the same id', async () => {
  const ctx = await seamContext('fake')
  ctx.web.registerBrowserProvider(seamProvider())
  assert.throws(() => ctx.web.registerBrowserProvider(seamProvider()), (error: unknown) => error instanceof WebError
    && error.code === 'WEB_DUPLICATE_PROVIDER')
})

test('resolves the runner proxy for Chromium without exposing credentials', () => {
  const proxy = resolvePlaywrightProxy(undefined, {
    HTTPS_PROXY: 'http://user:p%40ss@proxy.internal:8443',
    NO_PROXY: 'localhost,127.0.0.1',
  })
  assert.deepEqual(proxy, {
    server: 'http://proxy.internal:8443',
    username: 'user',
    password: 'p@ss',
    bypass: 'localhost,127.0.0.1',
  })
  assert.deepEqual(resolvePlaywrightProxy('socks5://127.0.0.1:1080', {}), { server: 'socks5://127.0.0.1:1080' })
  assert.deepEqual(
    resolvePlaywrightProxy('http://explicit:3128', { HTTPS_PROXY: 'http://env:8080' }),
    { server: 'http://explicit:3128' },
  )
  assert.equal(resolvePlaywrightProxy(undefined, {}), undefined)
  assert.equal(resolvePlaywrightProxy('http://', {}), undefined)
})
