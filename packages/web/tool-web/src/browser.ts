/**
 * The model-facing `web-browser` tool: a real browser session for dynamic pages.
 * Execution goes through the browser provider resolved by `ctx.web`; this
 * module owns the model-facing schema, one session per (agent, name), the hard
 * rate and action limits, the user-driven login flow, and presentation. It
 * never touches cookies or tokens — only page projections cross to the model.
 */

import type { Context } from '@dsh-mini/cordis'
import { defineTool } from '@dsh-mini/tools'
import type { GenericCallView } from '@dsh-mini/tools'
import { truncateWithoutSplittingSurrogatePair } from '@dsh-mini/output-retention'
import type {
  BrowserActionKind,
  BrowserLoginResult,
  BrowserSession,
  BrowserSnapshot,
  WebBrowserActionRecord,
} from '@dsh-mini/web'
import { WebError } from '@dsh-mini/web'
import { EXTERNAL_WEB_CONTENT_NOTICE } from './trust.ts'

/** Default minimum spacing between page-touching actions on one origin. */
export const DEFAULT_BROWSER_MIN_ACTION_INTERVAL_MS = 3_000

/** Default cap on page-touching actions in one session's lifetime. */
export const DEFAULT_BROWSER_MAX_ACTIONS_PER_SESSION = 200

/** Default cap on page text carried into one tool result, in characters. */
export const DEFAULT_BROWSER_MAX_OUTPUT_CHARS = 20_000

/** Default cooperative tool-call budget (ms); one login wait may consume most of it. */
export const DEFAULT_BROWSER_TOOL_TIMEOUT_MS = 360_000

/** Default budget for one user-driven login wait. */
export const DEFAULT_BROWSER_LOGIN_TIMEOUT_MS = 300_000

/** Marker appended to a text the output cap shortened. */
const OUTPUT_ELLIPSIS = '…'

const ACTIONS: readonly BrowserActionKind[] = ['open', 'snapshot', 'click', 'type', 'scroll', 'back', 'login', 'close']

/** Model-facing `web-browser` arguments. */
export interface BrowserArgs {
  /** Session name; each (agent, name) pair is one browser session. Defaults to `default`. */
  session?: string
  action: BrowserActionKind
  /** Target URL for `open` and `login`. */
  url?: string
  /** Element number from the latest snapshot, for `click` and `type`. */
  ref?: number
  /** Text to type, for `type`. */
  text?: string
  /** Pixel offset for `scroll`; positive scrolls down. */
  amount?: number
}

/** The canonical `web-browser` output value. */
export interface BrowserOutput {
  session: string
  action: BrowserActionKind
  url?: string
  title?: string
  content?: string
  elements?: Array<{ ref: number; role: string; label: string; url?: string; protected?: string }>
  message?: string
  loggedIn?: boolean
}

/**
 * Validate the action-dependent arguments the schema DSL can't express.
 * Throws a plain `Error` on invalid input.
 */
export function parseBrowserArgs(args: BrowserArgs): BrowserArgs {
  if (!ACTIONS.includes(args.action)) {
    throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
  }
  if (args.action === 'open' || args.action === 'login') {
    if (args.url === undefined || args.url.trim().length === 0) throw new Error(`url is required for ${args.action}`)
  }
  if (args.action === 'click' || args.action === 'type') {
    if (args.ref === undefined || !Number.isInteger(args.ref) || args.ref < 0) {
      throw new Error(`ref must be a non-negative integer for ${args.action}`)
    }
  }
  if (args.action === 'type' && args.text === undefined) throw new Error('text is required for type')
  if (args.action === 'scroll' && (args.amount === undefined || !Number.isFinite(args.amount))) {
    throw new Error('amount must be a number for scroll')
  }
  return args
}

/** Parse a URL into its registration origin and normalized href. */
function parseUrl(url: string): { origin: string; href: string } {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`invalid URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('only http(s) URLs are supported')
  return { origin: parsed.origin, href: parsed.href }
}

/** Signal-aware delay used for the per-origin action spacing. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new WebError('browser action aborted', 'WEB_ABORTED', { cause: signal.reason }))
      return
    }
    const onAbort = (): void => { clearTimeout(timer); reject(new WebError('browser action aborted', 'WEB_ABORTED', { cause: signal.reason })) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function sessionKey(agentId: string, name: string): string {
  return `${agentId}\u0000${name}`
}

/**
 * Map a session name to its persistent profile directory. Chromium permits one
 * live context per profile, so distinct names get distinct logins; the default
 * name keeps its login across runs.
 */
function profileName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 64)
  return safe.length > 0 ? safe : 'default'
}

/** One live session plus the bookkeeping the limits need. */
interface ManagedBrowserSession {
  readonly key: string
  readonly name: string
  readonly session: BrowserSession
  /** The origin whose single-session slot this session holds, once navigated. */
  origin: string | undefined
  /** Page-touching actions spent, for the per-session cap. */
  actions: number
  /** URLs opened in this session, for the duplicate-open guard. */
  readonly openedUrls: Set<string>
  /** The latest snapshot, so `type` can refuse protected fields before dispatch. */
  snapshot: BrowserSnapshot | undefined
}

/**
 * Per-process browser session bookkeeping and the hard limits the design
 * requires: minimum spacing between page-touching actions on one origin, a
 * lifetime action cap per session, and at most one active session per origin.
 */
class BrowserSessionManager {
  private readonly sessions = new Map<string, ManagedBrowserSession>()
  private readonly originOwners = new Map<string, string>()
  private readonly lastActionAt = new Map<string, number>()

  constructor(
    private readonly ctx: Context,
    private readonly limits: { readonly minActionIntervalMs: number; readonly maxActionsPerSession: number },
  ) {}

  get(key: string): ManagedBrowserSession | undefined {
    return this.sessions.get(key)
  }

  /**
   * Return the (agent, name) session, creating it through the resolved provider
   * when absent. A session may move between origins; two sessions may not share
   * one origin at the same time.
   */
  async acquire(agentId: string, name: string, origin: string): Promise<ManagedBrowserSession> {
    const key = sessionKey(agentId, name)
    const existing = this.sessions.get(key)
    if (existing !== undefined) {
      if (existing.origin !== origin) this.claimOrigin(existing, origin)
      return existing
    }
    const owner = this.originOwners.get(origin)
    if (owner !== undefined && owner !== key) {
      const ownerName = this.sessions.get(owner)?.name ?? owner
      throw new WebError(
        `域名 ${origin} 已有活跃浏览器会话（${ownerName}）；同一平台同时只允许一个会话，请先 close 或复用它。`,
        'WEB_BROWSER_SESSION_CONFLICT',
      )
    }
    const provider = this.ctx.web.browser()
    const session = await provider.openSession({ profile: profileName(name) })
    const managed: ManagedBrowserSession = {
      key,
      name,
      session,
      origin: undefined,
      actions: 0,
      openedUrls: new Set(),
      snapshot: undefined,
    }
    try {
      this.claimOrigin(managed, origin)
    } catch (error) {
      await session.close().catch(() => {})
      throw error
    }
    this.sessions.set(key, managed)
    return managed
  }

  private claimOrigin(managed: ManagedBrowserSession, origin: string): void {
    const owner = this.originOwners.get(origin)
    if (owner !== undefined && owner !== managed.key) {
      const ownerName = this.sessions.get(owner)?.name ?? owner
      throw new WebError(
        `域名 ${origin} 已有活跃浏览器会话（${ownerName}）；同一平台同时只允许一个会话，请先 close 或复用它。`,
        'WEB_BROWSER_SESSION_CONFLICT',
      )
    }
    if (managed.origin !== undefined && this.originOwners.get(managed.origin) === managed.key) {
      this.originOwners.delete(managed.origin)
    }
    managed.origin = origin
    this.originOwners.set(origin, managed.key)
  }

  /** Wait out the per-origin spacing, then stamp the action as starting now. */
  async throttle(origin: string, signal: AbortSignal): Promise<void> {
    const last = this.lastActionAt.get(origin)
    if (last !== undefined) {
      const wait = this.limits.minActionIntervalMs - (Date.now() - last)
      if (wait > 0) await sleep(wait, signal)
    }
    this.lastActionAt.set(origin, Date.now())
  }

  /** Reject the action once the session's lifetime budget is spent, else count it. */
  countAction(managed: ManagedBrowserSession): void {
    if (managed.actions >= this.limits.maxActionsPerSession) {
      throw new WebError(
        `会话动作数已达上限（${this.limits.maxActionsPerSession}）。请 close 当前会话；确有需要时重新开一个会话并说明原因。`,
        'WEB_BROWSER_ACTION_LIMIT',
      )
    }
    managed.actions += 1
  }

  async close(key: string): Promise<boolean> {
    const managed = this.sessions.get(key)
    if (managed === undefined) return false
    this.sessions.delete(key)
    if (managed.origin !== undefined && this.originOwners.get(managed.origin) === key) {
      this.originOwners.delete(managed.origin)
    }
    await managed.session.close()
    return true
  }

  async closeAgent(agentId: string): Promise<void> {
    const prefix = `${agentId}\u0000`
    const keys = [...this.sessions.keys()].filter(key => key.startsWith(prefix))
    await Promise.all(keys.map(key => this.close(key).catch(() => false)))
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(key => this.close(key).catch(() => false)))
  }
}

/** Bound one page text with the deployment's output cap. */
function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${truncateWithoutSplittingSurrogatePair(text, maxChars - OUTPUT_ELLIPSIS.length)}${OUTPUT_ELLIPSIS}`
}

/** Project a snapshot into the output value plus action-specific extras. */
function snapshotOutput(
  name: string,
  action: BrowserActionKind,
  snapshot: BrowserSnapshot,
  maxOutputChars: number,
  extra: { readonly message?: string; readonly loggedIn?: boolean } = {},
): BrowserOutput {
  return {
    session: name,
    action,
    url: snapshot.url,
    title: snapshot.title,
    content: boundText(snapshot.text, maxOutputChars),
    elements: snapshot.elements.map(element => ({
      ref: element.ref,
      role: element.role,
      label: element.label,
      ...element.url !== undefined ? { url: element.url } : {},
      ...element.protected !== undefined ? { protected: element.protected } : {},
    })),
    ...extra.message !== undefined ? { message: extra.message } : {},
    ...extra.loggedIn !== undefined ? { loggedIn: extra.loggedIn } : {},
  }
}

/**
 * Format one browser tool result for the model.
 *
 * @param value - the canonical output value.
 * @returns the page address, outcome message, page text, a numbered element
 *   list, and the action rules (fresh snapshots, refs, user-driven login).
 */
export function formatBrowserOutput(value: BrowserOutput): string {
  const parts: string[] = [EXTERNAL_WEB_CONTENT_NOTICE]
  const heading = value.title !== undefined && value.title.length > 0
    ? `${value.url ?? ''} — ${value.title}`
    : value.url ?? ''
  if (heading.length > 0) parts.push(heading)
  if (value.message !== undefined) parts.push(value.message)
  if (value.loggedIn !== undefined) parts.push(value.loggedIn ? 'Login state: signed in.' : 'Login state: not signed in.')
  if (value.content !== undefined && value.content.length > 0) parts.push(value.content)
  if (value.elements !== undefined && value.elements.length > 0) {
    parts.push(`Elements:\n${value.elements.map((element) => {
      const url = element.url !== undefined ? ` (${element.url})` : ''
      const guarded = element.protected !== undefined ? ` — 受保护（${element.protected}），必须由用户输入` : ''
      return `[${element.ref}] ${element.role} ${element.label}${url}${guarded}`
    }).join('\n')}`)
  }
  parts.push('Use element refs with click/type. Every action returns a fresh snapshot; take a new snapshot before reusing refs. If the page needs sign-in, run login and ask the user to complete verification in the opened window — never type credentials yourself. Cite the page URL when reporting information.')
  return parts.join('\n\n')
}

/** Pending-call presentation: a browser card titled by the action and target. */
export function presentBrowserCall(args: BrowserArgs): GenericCallView {
  const target = args.url ?? (args.ref !== undefined ? `#${args.ref}` : '')
  const title = `${args.action}${target.length > 0 ? ` ${target}` : ''}`
  return { card: 'generic', title, kind: 'browser', rawInput: title }
}

/**
 * Register the `web-browser` tool. A model step admits it only while
 * `ctx.web.browserReady()` reports a usable provider; without one the tool is
 * hidden from the step's schema.
 *
 * @param ctx - context whose `tools`, `web`, `systemPrompt`, and `agents`
 *   registries participate.
 * @param minActionIntervalMs - minimum spacing between page-touching actions on one origin.
 * @param maxActionsPerSession - lifetime cap on page-touching actions per session.
 * @param maxOutputChars - cap on page text carried into one output value.
 * @param loginTimeoutMs - budget for one user-driven login wait.
 * @param timeoutMs - cooperative tool-call budget attached as the tool metadata.
 */
export function applyWebBrowserTool(
  ctx: Context,
  minActionIntervalMs: number,
  maxActionsPerSession: number,
  maxOutputChars: number,
  loginTimeoutMs: number,
  timeoutMs: number,
): void {
  const limits = { minActionIntervalMs, maxActionsPerSession }
  const manager = new BrowserSessionManager(ctx, limits)

  ctx.effect(function* () {
    const off = ctx.on('agent/disposed', ({ agent }) => { void manager.closeAgent(String(agent.id)) })
    yield () => { off() }
  }, 'tool-web.web-browser agent-disposed listener')

  const emitRecord = (record: WebBrowserActionRecord): void => {
    try {
      ctx.emit('web/browser-action', record)
    } catch (error: unknown) {
      ctx.logger.warn('tool-web: a web/browser-action listener failed')
      ctx.logger.warn(error)
    }
  }

  ctx.systemPrompt.section({
    name: 'tool:web-browser',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_BROWSER'),
    text: ({ scope, toolSet }) => ctx.tools.get('web-browser', scope, toolSet) === undefined
      ? ''
      : 'web-browser opens real pages for dynamic sites a cached fetch may miss. Act through element refs from the latest snapshot; every action returns a fresh snapshot. For sign-in walls run login and let the user complete phone/code verification in the opened window — never type credentials yourself. Respect platform rate limits: no bulk scraping, no parallel sessions on one site.',
  })

  ctx.tools.register(defineTool({
    name: 'web-browser',
    description: 'Open a real browser page and act on it: navigate, snapshot, click, type, scroll, go back. Use for dynamic sites where a cached fetch may be stale. Sign-in is completed by the user; never fill credentials yourself.',
    parameters: {
      session: { type: 'string', description: "Session name; defaults to 'default'." },
      action: { type: 'string', enum: ACTIONS, required: true },
      url: { type: 'string', description: 'Target URL for open and login.' },
      ref: { type: 'integer', description: 'Element number from the latest snapshot, for click and type.' },
      text: { type: 'string', description: 'Text to type, for type.' },
      amount: { type: 'number', description: 'Pixel offset for scroll; positive scrolls down.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: { type: 'string', required: true },
          action: { type: 'string', required: true },
          url: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          elements: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ref: { type: 'integer', required: true },
                role: { type: 'string', required: true },
                label: { type: 'string', required: true },
                url: { type: 'string' },
                protected: { type: 'string' },
              },
            },
          },
          message: { type: 'string' },
          loggedIn: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatBrowserOutput(value as BrowserOutput) }],
    },
    timeoutMs,
    // One browser session is a stateful actor; parallel actions would race refs.
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec) {
      const args = parseBrowserArgs(rawArgs)
      const agentId = String(exec.agent?.id ?? 'default')
      const name = args.session ?? 'default'
      const key = sessionKey(agentId, name)
      const startedAt = Date.now()
      let actionUrl: string | undefined
      try {
        const output = await dispatch(ctx, manager, exec.signal, agentId, name, key, args, maxOutputChars, loginTimeoutMs, (url) => { actionUrl = url })
        const outputUrl = output.url ?? actionUrl
        emitRecord({
          session: name,
          action: args.action,
          ...outputUrl !== undefined ? { url: outputUrl } : {},
          durationMs: Date.now() - startedAt,
          outcome: 'ok',
        })
        return output
      } catch (error: unknown) {
        emitRecord({
          session: name,
          action: args.action,
          ...actionUrl !== undefined ? { url: actionUrl } : {},
          durationMs: Date.now() - startedAt,
          outcome: 'error',
          ...error instanceof WebError ? { errorCode: error.code } : {},
        })
        throw error
      }
    },
    presentCall: presentBrowserCall,
  }), { when: ({ modelSelection }) => ctx.web.browserReady(modelSelection.provider) })

  // Dispose closes sessions so a plugin unload cannot leave browsers running.
  ctx.effect(function* () {
    yield () => { void manager.closeAll() }
  }, 'tool-web.web-browser session teardown')
}

/** Execute one validated action against the session manager. */
async function dispatch(
  ctx: Context,
  manager: BrowserSessionManager,
  signal: AbortSignal,
  agentId: string,
  name: string,
  key: string,
  args: BrowserArgs,
  maxOutputChars: number,
  loginTimeoutMs: number,
  noteUrl: (url: string) => void,
): Promise<BrowserOutput> {
  const action = args.action
  if (action === 'close') {
    const closed = await manager.close(key)
    return { session: name, action, message: closed ? '已关闭会话。' : '该会话不存在，无需关闭。' }
  }

  if (action === 'open') {
    const { origin, href } = parseUrl(args.url as string)
    noteUrl(href)
    await gateIntent(ctx, { session: name, action, url: href })
    const managed = await manager.acquire(agentId, name, origin)
    if (managed.openedUrls.has(href)) {
      throw new WebError('该网页你已经在当前会话打开过，请基于现有信息操作或打开其他页面。', 'WEB_BROWSER_DUPLICATE_URL')
    }
    managed.openedUrls.add(href)
    await manager.throttle(origin, signal)
    manager.countAction(managed)
    const snapshot = await managed.session.open(href, signal)
    managed.snapshot = snapshot
    return snapshotOutput(name, action, snapshot, maxOutputChars)
  }

  if (action === 'login') {
    const { origin, href } = parseUrl(args.url as string)
    noteUrl(href)
    await gateIntent(ctx, { session: name, action, url: href })
    const managed = await manager.acquire(agentId, name, origin)
    await manager.throttle(origin, signal)
    manager.countAction(managed)
    const result: BrowserLoginResult = await managed.session.login(href, loginTimeoutMs, signal)
    const snapshot = await managed.session.snapshot(signal)
    managed.snapshot = snapshot
    return snapshotOutput(name, action, snapshot, maxOutputChars, {
      message: result.message,
      loggedIn: result.loggedIn,
    })
  }

  const managed = manager.get(key)
  if (managed === undefined || managed.origin === undefined) {
    throw new WebError('当前 agent 没有活动浏览器会话，请先 open 一个页面。', 'WEB_BROWSER_NO_SESSION')
  }
  const origin = managed.origin
  const currentUrl = managed.snapshot?.url ?? origin
  await gateIntent(ctx, { session: name, action, url: currentUrl })

  if (action === 'snapshot') {
    const snapshot = await managed.session.snapshot(signal)
    managed.snapshot = snapshot
    return snapshotOutput(name, action, snapshot, maxOutputChars)
  }

  if (action === 'type') {
    const element = managed.snapshot?.elements.find(candidate => candidate.ref === args.ref)
    if (element?.protected !== undefined) {
      throw new WebError(
        `ref ${args.ref} 是${element.protected}：登录凭据由用户亲自输入，请引导用户执行 login 动作，不要代填。`,
        'WEB_BROWSER_FIELD_PROTECTED',
      )
    }
  }

  await manager.throttle(origin, signal)
  manager.countAction(managed)

  switch (action) {
    case 'click': {
      const snapshot = await managed.session.click(args.ref as number, signal)
      managed.snapshot = snapshot
      return snapshotOutput(name, action, snapshot, maxOutputChars)
    }
    case 'type': {
      const snapshot = await managed.session.type(args.ref as number, args.text as string, signal)
      managed.snapshot = snapshot
      return snapshotOutput(name, action, snapshot, maxOutputChars)
    }
    case 'scroll': {
      const snapshot = await managed.session.scroll(args.amount as number, signal)
      managed.snapshot = snapshot
      return snapshotOutput(name, action, snapshot, maxOutputChars)
    }
    case 'back': {
      const snapshot = await managed.session.back(signal)
      managed.snapshot = snapshot
      return snapshotOutput(name, action, snapshot, maxOutputChars)
    }
    default:
      throw new WebError(`unsupported browser action: ${String(action)}`, 'WEB_BROWSER_UNSUPPORTED_ACTION')
  }
}

async function gateIntent(
  ctx: Context,
  intent: { session: string; action: BrowserActionKind; url?: string },
): Promise<void> {
  const decision = await ctx.waterfall('web/browser', intent, () => undefined)
  if (decision?.deny !== undefined) throw new WebError(decision.deny, 'WEB_BROWSER_DENIED')
}
