/**
 * Vocabulary for the web capability seam (`ctx.web`). Search and fetch deliberately share one
 * seam so provider selection, cancellation, errors, and product configuration have one owner,
 * while retaining separate request and result types.
 * @module @dsh-mini/web/types
 */

import { HarnessError } from '@dsh-mini/llm'
import type { LocalizedText } from '@dsh-mini/package-manifest'

declare module '@dsh-mini/cordis' {
  interface Events {
    /**
     * The set of registered search or fetch providers changed: one provider
     * registered, or its registration was disposed. Payload-free; consumers
     * re-read `ctx.web.listProviders()` (Remote `web/listProviders`) for the
     * new list. Fires after each committed registry mutation. Observer failures
     * are contained and cannot veto the mutation.
     * @mode emit
     */
    'web/providers-changed'(): void

    /**
     * A search attempt failed in a way that permits trying the next configured
     * fallback provider. Fires after the failure and before the next attempt.
     * The failure is also included in the aggregate error when every candidate
     * fails. Observer failures cannot veto the fallback.
     * @mode emit
     */
    'web/provider-fallback'(fallback: WebProviderFallback): void

    /**
     * One search attempt succeeded. Fires after the provider returned and the
     * seam capped its sources. Consumers re-read nothing; the payload carries
     * the outcome and the result URLs so quality trackers can attribute
     * follow-up fetch hits. Observer failures are contained.
     * @mode emit
     */
    'web/search-result'(outcome: WebSearchOutcome): void

    /**
     * Single-slot gate for one browser action. The first listener that returns a
     * decision owns it; returning `undefined` (or calling `next()`) lets the
     * action proceed. Deployed rate-limit policies deny with a reason the tool
     * surfaces verbatim to the model. Observer failures cannot veto the action.
     * @mode waterfall
     */
    'web/browser'(intent: WebBrowserIntent, next: () => WebBrowserDecision | undefined | Promise<WebBrowserDecision | undefined>): Promise<WebBrowserDecision | undefined>

    /**
     * One browser action finished. Fires after the session call settled, whether
     * it succeeded or threw. Purely observational: listeners cannot affect the
     * action, and observer failures are contained.
     * @mode emit
     */
    'web/browser-action'(record: WebBrowserActionRecord): void
  }
}

/** One provider failover transition, for observability and budgeting. */
/**
 * One successful search attempt, emitted as `web/search-result`. Result URLs
 * are carried so quality trackers can attribute follow-up fetch hits; source
 * text is not, so trackers never hold result payloads.
 */
export interface WebSearchOutcome {
  /** The capability; always `'search'` for now. */
  readonly capability: 'search'
  /** The provider id that produced the result. */
  readonly providerId: string
  /** Wall-clock duration of the provider call, in milliseconds. */
  readonly durationMs: number
  /** Number of sources after the seam enforced `maxResults`. */
  readonly sourceCount: number
  /** The result URLs, in provider order. */
  readonly urls: readonly string[]
}

/**
 * An adaptive search-ordering strategy. Registered with
 * `ctx.web.registerSearchRanker`; consulted only when the web seam's
 * `searchOrder` config is `'quality'`. The ranker reorders the candidate list
 * (configured primary plus fallbacks); it never adds, removes, or calls
 * providers, so selection ownership stays with the seam.
 */
export interface WebSearchRanker {
  /** Stable id for diagnostics. */
  readonly id: string
  /**
   * Order the given candidate ids. Must return exactly the input ids, each
   * once; a ranker that drops or duplicates an id is ignored for that call.
   * @param ids - candidate provider ids in configured order.
   * @returns the ids in the preferred execution order.
   */
  order(ids: readonly string[]): readonly string[]
}

export interface WebProviderFallback {
  /** The capability that fell back. */
  readonly capability: 'search' | 'fetch'
  /** The attempted provider id; absent when no primary provider id was configured. */
  readonly from?: string
  /** The provider id about to be attempted. */
  readonly to: string
  /** The failure that made the previous candidate unusable. */
  readonly error: WebError
}

/**
 * What one search-capable backend is asked to search. Each request carries one
 * query; a consumer may issue several requests. `maxResults` is a
 * `dsh-tool-web`-layer bound passed through unchanged and enforced on the way
 * back by the seam (see {@link WebSearchResult}).
 */
export interface WebSearchRequest {
  readonly query: string
  /**
   * Upper bound on returned sources; the seam truncates to it. Omitted = no
   * bound. `dsh-tool-web` always sets it. A provider whose API supports a
   * result-count control should apply it at the request layer as a
   * cost/latency optimization; the seam enforces the bound regardless.
   */
  readonly maxResults?: number
}

/**
 * Normalized search outcome. `content` is optional provider-generated answer
 * text or summary (DeepSeek returns none; a provider whose API generates an
 * answer returns it here).
 * `sources[]` is the portable citation shape. `truncated` is set by the seam
 * when it cut `sources[]` down to `maxResults`.
 */
export interface WebSearchResult {
  /** Optional provider-generated answer text, search context, or summary. */
  readonly content?: string
  /** Citeable sources, already truncated to the request's `maxResults`. */
  readonly sources: readonly WebSearchSource[]
  /** True when the seam dropped sources to honor `maxResults`. */
  readonly truncated: boolean
}

/**
 * One citeable source. A source always has a URL; `title`, `snippet`, `summary`,
 * and `publishedAt` are optional because not every provider returns them — forcing
 * adapters to invent them would make the seam lie (some providers return
 * URL-only citations). `dsh-tool-web` renders `title ?? hostname(url)` for display.
 */
export interface WebSearchSource {
  readonly url: string
  readonly title?: string
  /** Short excerpt suited to display. */
  readonly snippet?: string
  /** Longer excerpt suited to model reading; consumers bound its length. */
  readonly summary?: string
  /** Publication/crawl timestamp as a provider-supplied ISO-8601 string. */
  readonly publishedAt?: string
}

/**
 * What one fetch-capable backend is asked to retrieve. The request deliberately
 * omits timeout, format, prompt, and extraction controls: cancellation is a
 * direct execution argument, while presentation and higher-level LLM concerns
 * belong outside safe retrieval.
 */
export interface WebFetchRequest {
  readonly url: string
}

/**
 * Normalized fetch outcome. A successful network fetch of a non-2xx response is
 * a result, not an error: the status code is part of the fetched resource
 * state. {@link WebError} is reserved for failures to safely retrieve or
 * represent the resource.
 */
export interface WebFetchResult {
  /** The final URL after allowed redirects (the request URL is in the request). */
  readonly url: string
  /** HTTP status code of the fetched response. */
  readonly statusCode: number
  /** Decoded body, classified by content kind. */
  readonly body: WebFetchBody
  /** True when the provider capped the decoded body. */
  readonly truncated: boolean
}

/**
 * The decoded body of a fetched resource. A CLOSED discriminated union owned by
 * `dsh-web`: the provider decodes the kind and `dsh-tool-web` renders it, so a
 * new kind is a coordinated change across known packages, not a plugin
 * extension. Consumers `switch` on `kind` ending in `default: assertNever(...)`
 * so adding a kind breaks compilation at every consumer until handled. Each arm
 * stays its own object literal even where fields coincide, so an arm can gain
 * fields the others lack.
 */
export type WebFetchBody =
  | { readonly kind: 'html'; readonly content: string }
  | { readonly kind: 'text'; readonly content: string }

/**
 * A search-capable backend. Registered with `ctx.web.registerSearchProvider`.
 * `id` is a stable string, unique within the search capability kind.
 */
export interface WebSearchProvider {
  readonly id: string
  /** Display name of this provider; consumers display `id` when it is omitted. */
  readonly title?: string
  /**
   * What a provider picker shows under this provider when it is selected: what the provider
   * is suited for and what it costs or cannot do. Translations are keyed by lowercase language
   * id with a required English entry; consumers show nothing when it is omitted.
   */
  readonly description?: LocalizedText
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Whether a search made for a model request on the `llmProvider` chat route has a
   * credential to send. Checks configuration only and must not make network calls.
   * Omitted = ready.
   * @param llmProvider - the provider route id of the model request, when known.
   * @returns false when that request's searches could not authenticate.
   */
  ready?(llmProvider: string | undefined): Promise<boolean>
  /** Run one search; honor `signal` for cancellation. */
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

/**
 * A fetch-capable backend. Registered with `ctx.web.registerFetchProvider`.
 * `id` is a stable string, unique within the fetch capability kind.
 */
export interface WebFetchProvider {
  readonly id: string
  /** Display name of this provider; consumers display `id` when it is omitted. */
  readonly title?: string
  /**
   * What a provider picker shows under this provider when it is selected: what the provider
   * is suited for and what it costs or cannot do. Translations are keyed by lowercase language
   * id with a required English entry; consumers show nothing when it is omitted.
   */
  readonly description?: LocalizedText
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Whether a fetch made for a model request on the `llmProvider` chat route has a
   * credential to send. Checks configuration only and must not make network calls.
   * Omitted = ready.
   * @param llmProvider - the provider route id of the model request, when known.
   * @returns false when that request's fetches could not authenticate.
   */
  ready?(llmProvider: string | undefined): Promise<boolean>
  /** Retrieve one URL; honor `signal` for cancellation. */
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}

/** One registered provider as listed by {@link WebProviderList}. */
export interface WebProviderInfo {
  /** The provider's registry id, the value `searchProvider` / `fetchProvider` select. */
  readonly id: string
  /** The provider's display name; absent when the provider declares none. */
  readonly title?: string
  /** The provider's picker description; absent when the provider declares none. */
  readonly description?: LocalizedText
}

/**
 * Every currently registered search and fetch provider, each list in
 * registration order. Availability does not filter the lists: a registered
 * provider whose `available()` answers false is still listed.
 */
export interface WebProviderList {
  /** Registered search providers. */
  readonly search: readonly WebProviderInfo[]
  /** Registered fetch providers. */
  readonly fetch: readonly WebProviderInfo[]
  /** Registered browser providers. */
  readonly browser: readonly WebProviderInfo[]
}

/**
 * Optional metadata for a {@link WebError}. `fallbackable` tells the seam
 * whether trying another configured provider could plausibly succeed.
 */
export interface WebErrorOptions extends ErrorOptions {
  /**
   * Whether the search seam may try the next configured provider. Defaults to
   * false for `WEB_ABORTED` and true otherwise. A provider should set this to
   * false for requests the next backend would reject identically, such as an
   * invalid query (HTTP 400/413).
   */
  readonly fallbackable?: boolean
}

/**
 * Typed web error with a machine-routable, open-string `code` and chained `cause`.
 * Consumers must tolerate provider-specific codes. Shared codes cover unavailable,
 * missing, unusable, ambiguous, or duplicate providers, cancellation, and provider failure;
 * the local fetch provider additionally distinguishes invalid or blocked URLs, redirects,
 * size and timeout limits, and unsupported content types. Tool execution exposes the code in
 * structured error metadata.
 */
export class WebError extends HarnessError {
  /** Whether the search seam may try the next configured fallback provider. */
  readonly fallbackable: boolean

  constructor(message: string, code: string, options?: WebErrorOptions) {
    super(message, code, options)
    this.fallbackable = options?.fallbackable ?? code !== 'WEB_ABORTED'
  }
}

/**
 * The browser actions a session supports. Every page-touching action returns a
 * fresh {@link BrowserSnapshot} so the model always acts on current refs.
 */
export type BrowserActionKind =
  | 'open'
  | 'snapshot'
  | 'click'
  | 'type'
  | 'scroll'
  | 'back'
  | 'login'
  | 'close'

/**
 * One interactive element of a {@link BrowserSnapshot}. `ref` indexes into the
 * snapshot's element list and stays valid only for that snapshot; the model
 * cites it to click or type. `protected` marks a credential field (password,
 * phone, or verification code) the tool must never type into — the user does.
 */
export interface BrowserSnapshotElement {
  readonly ref: number
  /** Coarse role: `link`, `button`, `textbox`, `select`, `checkbox`, `tab`. */
  readonly role: string
  /** Accessible label: aria-label, text, placeholder, or value — bounded by the provider. */
  readonly label: string
  /** Link target, when the element carries one. */
  readonly url?: string
  /** Present when typing into this field is forbidden; the value names the reason class. */
  readonly protected?: string
}

/**
 * A bounded accessibility projection of the current page. `text` is the page's
 * visible text (provider-capped), never raw DOM; `elements[]` is the ordered
 * interactive-element list the model's `ref` values index into.
 */
export interface BrowserSnapshot {
  /** The page URL after the action. */
  readonly url: string
  /** The page title. */
  readonly title: string
  /** Visible page text, capped by the provider. */
  readonly text: string
  /** Interactive elements in document order, capped by the provider. */
  readonly elements: readonly BrowserSnapshotElement[]
}

/** The outcome of a user-driven `login` flow. */
export interface BrowserLoginResult {
  /** Whether the provider observed a successful sign-in before its deadline. */
  readonly loggedIn: boolean
  /** The login page's registration domain. */
  readonly domain: string
  /** Human-readable outcome note the tool surfaces verbatim. */
  readonly message: string
}

/**
 * A live browser session backed by one provider profile. Carries the login
 * state of its profile across actions; the model never touches cookies or
 * tokens, only page projections.
 */
export interface BrowserSession {
  /** Diagnostic id; provider-assigned. */
  readonly id: string
  /** Navigate to a URL and return the loaded page's snapshot. */
  open(url: string, signal?: AbortSignal): Promise<BrowserSnapshot>
  /** Return the current page's snapshot without acting. */
  snapshot(signal?: AbortSignal): Promise<BrowserSnapshot>
  /** Click the element cited by `ref` (an index into the latest snapshot). */
  click(ref: number, signal?: AbortSignal): Promise<BrowserSnapshot>
  /**
   * Type `text` into the element cited by `ref`. Throws `WEB_BROWSER_FIELD_PROTECTED`
   * when the element is a credential field — those belong to the user alone.
   */
  type(ref: number, text: string, signal?: AbortSignal): Promise<BrowserSnapshot>
  /** Scroll the current page by `amount` pixels (positive down) and snapshot. */
  scroll(amount: number, signal?: AbortSignal): Promise<BrowserSnapshot>
  /** Go back one history entry and snapshot. */
  back(signal?: AbortSignal): Promise<BrowserSnapshot>
  /**
   * Run the user-driven sign-in flow: open `url` in a visible window, wait for
   * the user to complete verification (phone, code, captcha) within `timeoutMs`,
   * and persist the profile's login state. Honor `signal` for cancellation.
   */
  login(url: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserLoginResult>
  /** Close the session; the profile's login state persists for reuse. */
  close(signal?: AbortSignal): Promise<void>
}

/**
 * A browser-capable backend. Registered with `ctx.web.registerBrowserProvider`.
 * Unlike search and fetch there is no fallback chain: sessions carry login
 * state, so a provider is chosen once per session and never silently switched.
 */
export interface BrowserProvider {
  readonly id: string
  /** Display name of this provider; consumers display `id` when it is omitted. */
  readonly title?: string
  /**
   * What a provider picker shows under this provider when it is selected. Translations
   * are keyed by lowercase language id with a required English entry; consumers show
   * nothing when it is omitted.
   */
  readonly description?: LocalizedText
  /** Cheap local usability check; must not make network calls or launch browsers. */
  available(): boolean
  /**
   * Whether opening a session would actually work (browser runtime installed,
   * credentials present). Checks the local environment only. Omitted = ready.
   */
  ready?(llmProvider: string | undefined): Promise<boolean>
  /** Open a new session. `headed` requests a visible window (required for user-driven login). */
  openSession(options?: { readonly profile?: string; readonly headed?: boolean }): Promise<BrowserSession>
}

/** What the tool layer tells `web/browser` observers before one action. */
export interface WebBrowserIntent {
  /** The tool-level session name. */
  readonly session: string
  /** The action about to run. */
  readonly action: BrowserActionKind
  /** The target URL for `open`/`login`, else the session's current URL when known. */
  readonly url?: string
}

/** A `web/browser` waterfall decision; `deny` names the reason shown to the model. */
export interface WebBrowserDecision {
  readonly deny?: string
}

/** What `web/browser-action` reports after one action settles. */
export interface WebBrowserActionRecord {
  /** The tool-level session name. */
  readonly session: string
  readonly action: BrowserActionKind
  /** The target or resulting URL, when known. */
  readonly url?: string
  /** Wall-clock duration of the action, in milliseconds. */
  readonly durationMs: number
  readonly outcome: 'ok' | 'error'
  /** The `WebError` code, when the action failed. */
  readonly errorCode?: string
}

/** Attributes a provider reads off one element to classify it as a credential field. */
export interface BrowserFieldAttributes {
  readonly type?: string
  readonly autocomplete?: string
  readonly id?: string
  readonly name?: string
}

/**
 * Why typing into an element is reserved for the user, or `undefined` when the
 * element is a normal field. Matches password inputs, phone inputs, one-time
 * code autocomplete hints, and verification-code-named fields. Shared by the
 * seam's consumers so every provider classifies identically.
 */
export function browserProtectedFieldReason(field: BrowserFieldAttributes): string | undefined {
  const type = field.type?.toLowerCase()
  if (type === 'password') return '密码输入框'
  if (type === 'tel') return '手机号输入框'
  const autocomplete = field.autocomplete?.toLowerCase()
  if (autocomplete === 'one-time-code' || autocomplete === 'current-password' || autocomplete === 'new-password') {
    return '凭据输入框'
  }
  const identity = `${field.id ?? ''} ${field.name ?? ''}`.toLowerCase()
  if (/(?:otp|验证码|verification[-_]?code|captcha)/u.test(identity)) return '验证码输入框'
  return undefined
}
