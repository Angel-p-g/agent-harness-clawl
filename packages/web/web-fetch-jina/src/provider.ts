/**
 * Jina Reader provider for `ctx.web`. One fetch is one GET against
 * `https://r.jina.ai/<target-url>`; the service returns the cleaned page as
 * markdown/plain text, so the body maps directly to the seam's `text` shape.
 * The reader works keylessly (rate-limited per IP) and optionally carries an
 * API key. There is no retry loop: every failure is fallbackable so the
 * configured chain moves on and the model is never invited to hammer a wall.
 * Presentation stays in `@dsh-mini/tool-web`.
 * @module @dsh-mini/web-fetch-jina/provider
 */

import { deadline, timeoutOf } from '@dsh-mini/timeout'
import { WebError } from '@dsh-mini/web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@dsh-mini/web'
import type { Dispatcher } from 'undici'

/** Stable id this provider registers under. */
export const JINA_FETCH_PROVIDER_ID = 'jina'

/** Default reader root; the target URL is appended after a slash. */
export const JINA_FETCH_DEFAULT_BASE_URL = 'https://r.jina.ai'

/** Default total budget for one fetch. */
export const JINA_FETCH_DEFAULT_TIMEOUT_MS = 30_000

/** Default decoded-content cap in characters. */
export const JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS = 100_000

/** Maximum accepted request URL length, matching the local HTTP provider. */
export const JINA_FETCH_MAX_URL_LENGTH = 2_048

/** Attribution header sent on every request. */
const USER_AGENT = 'dsh-mini/0.0.1'

/** Internal timeout-reason code; the public error remains `WEB_FETCH_TIMEOUT`. */
const FETCH_TIMEOUT_CODE = 'WEB_FETCH_TIMEOUT'

/** Longest provider error detail copied into a model-facing error message. */
const MAX_ERROR_DETAIL_CHARS = 500

/**
 * Memoized dispatcher honoring HTTP(S)_PROXY/NO_PROXY, built only when a proxy
 * env var is set. The reader root is unreachable directly from some networks,
 * and the runner's verification only inspects traffic that passed through its
 * injected proxy, so on the bench the fallback rides the proxy like the local
 * HTTP provider does.
 */
let envProxyDispatcher: Dispatcher | undefined

function envProxyConfigured(): boolean {
  for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = process.env[name]
    if (value !== undefined && value.trim() !== '') return true
  }
  return false
}

async function envProxyDispatcherOnce(): Promise<Dispatcher | undefined> {
  if (!envProxyConfigured()) return undefined
  if (envProxyDispatcher === undefined) {
    const { EnvHttpProxyAgent } = await import('undici')
    envProxyDispatcher = new EnvHttpProxyAgent()
  }
  return envProxyDispatcher
}

/** Minimal HTTP response surface the provider consumes (undici and global Responses both satisfy it). */
export interface JinaFetchResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

/** Request init the provider sends; `dispatcher` rides only on the default undici transport. */
export interface JinaFetchInit {
  method: 'GET'
  redirect: 'follow'
  headers: Record<string, string>
  signal?: AbortSignal
  dispatcher?: unknown
}

/** HTTP client shape used by tests to replace the network. */
export type JinaFetchFetch = (endpoint: string, init: JinaFetchInit) => Promise<JinaFetchResponse>

/** Resolved provider options (the plugin supplies credential and constant defaults). */
export interface JinaFetchProviderOptions {
  /** Literal Jina API key; when present it wins over {@link resolveApiKey}. */
  apiKey?: string
  /** Resolve the current Jina API key for one fetch operation. */
  resolveApiKey?: () => Promise<string | undefined>
  /** Credential reference named by diagnostics. */
  apiKeyEnv?: string
  /** Reader root; the target URL is appended after a slash. */
  baseURL: string
  /** Total budget for one fetch, including credential resolution. */
  timeoutMs: number
  /** Maximum decoded content characters returned to the seam. */
  maxContentChars: number
  /** HTTP client override for tests; defaults to the process `fetch`. */
  fetch?: JinaFetchFetch
}

/**
 * The Jina Reader provider. A missing key is a supported mode, not an error:
 * the request simply goes out without the Authorization header.
 */
export class JinaFetchProvider implements WebFetchProvider {
  readonly id = JINA_FETCH_PROVIDER_ID
  readonly title = 'Jina Reader'
  /** Picker description: what this provider suits and what it costs or cannot do. */
  readonly description: NonNullable<WebFetchProvider['description']> = {
    en: 'Reads one URL through Jina Reader: cleaned markdown body without a model turn. Keyless use is rate-limited per IP; a Jina API key raises the limits.',
    zh: '通过 Jina Reader 读取单个 URL 的正文（Markdown），不产生模型调用。无 Key 也可用（按 IP 限速），配置 Jina API Key 可提高限额。',
  }

  /**
   * @param resolveOptions - options for the next operation, snapshotted at its
   * entry so one fetch never mixes two settings sections.
   */
  constructor(private readonly resolveOptions: () => JinaFetchProviderOptions) {}

  available(): boolean {
    const options = this.resolveOptions()
    return URL.canParse(options.baseURL)
      && Number.isFinite(options.timeoutMs)
      && options.timeoutMs > 0
      && Number.isInteger(options.maxContentChars)
      && options.maxContentChars > 0
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const options = this.resolveOptions()
    const target = validateFetchUrl(request.url)
    const endpoint = `${options.baseURL.replace(/\/+$/u, '')}/${target.toString()}`

    using d = deadline(signal, options.timeoutMs, FETCH_TIMEOUT_CODE)
    const apiKey = await this.apiKey(options)

    const headers = {
      accept: 'text/plain',
      'x-return-format': 'markdown',
      'x-with-generated-alt': 'true',
      'user-agent': USER_AGENT,
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
    }
    // Do not wire the deadline signal into the request: aborting an established
    // proxied TLS request makes the runner fail the task with an HTTPS error.
    // The deadline only stops waiting; the request finishes in background.
    const perform = async (): Promise<WebFetchResult> => {
      let response: JinaFetchResponse
      if (options.fetch !== undefined) {
        response = await options.fetch(endpoint, {
          method: 'GET', redirect: 'follow', headers,
          ...(signal === undefined ? {} : { signal }),
        })
      } else {
        // Keep the Node-only transport out of browser-worker startup; a real request loads it here.
        const { fetch: undiciFetch } = await import('undici')
        const dispatcher = await envProxyDispatcherOnce()
        response = await undiciFetch(endpoint, {
          method: 'GET', redirect: 'follow', headers,
          ...(signal === undefined ? {} : { signal }),
          ...(dispatcher === undefined ? {} : { dispatcher }),
        })
      }

      if (!response.ok) {
        const detail = await readErrorDetail(response)
        throw httpError(response.status, detail, endpoint)
      }

      const content = (await response.text()).trim()
      if (content.length === 0) {
        throw new WebError(`Jina Reader returned no content for ${target.toString()}`, 'WEB_PROVIDER_ERROR')
      }
      const truncated = content.length > options.maxContentChars
      return {
        url: target.toString(),
        statusCode: response.status,
        body: {
          kind: 'text',
          content: truncated ? content.slice(0, options.maxContentChars) : content,
        },
        truncated,
      }
    }
    try {
      return await withinDeadline(perform, d.signal)
    } catch (error: unknown) {
      const aborted = abortError(d.signal, signal, error)
      if (aborted !== undefined) throw aborted
      if (error instanceof WebError) throw error
      throw endpointError(endpoint, `Jina Reader request failed: ${String(error)}`, error)
    }
  }

  /**
   * Resolve one operation's API key. A literal key wins; otherwise the
   * injected resolver reads the credentials service or launch environment.
   * An absent key is returned as `undefined`, not an error.
   */
  private async apiKey(options: JinaFetchProviderOptions): Promise<string | undefined> {
    const literal = options.apiKey?.trim() ?? ''
    if (literal.length > 0) return literal
    const resolver = options.resolveApiKey
    if (resolver === undefined) return undefined
    try {
      const resolved = await resolver()
      return resolved !== undefined && resolved.length > 0 ? resolved : undefined
    } catch (error: unknown) {
      throw new WebError(
        `Jina Reader credential resolution failed: ${String(error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    }
  }
}

/**
 * Validate a request URL before any network call: bounded length, HTTP(S) only,
 * and no embedded credentials. The reader is forwarded the URL verbatim, so a
 * target with userinfo would leak into the query of the reader endpoint.
 */
function validateFetchUrl(input: string): URL {
  if (input.length > JINA_FETCH_MAX_URL_LENGTH) {
    throw new WebError(
      `URL exceeds the maximum length of ${JINA_FETCH_MAX_URL_LENGTH}`,
      'WEB_INVALID_URL',
    )
  }
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(
      `unsupported URL scheme "${url.protocol}" (only http and https are allowed)`,
      'WEB_INVALID_URL',
    )
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  return url
}

/** Read the reader's error message, if the body carries one. */
async function readErrorDetail(response: JinaFetchResponse): Promise<string | undefined> {
  try {
    const text = (await response.text()).trim()
    const detail = text.length > 0 ? text : undefined
    if (detail === undefined) return undefined
    return detail.length > MAX_ERROR_DETAIL_CHARS
      ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
      : detail
  } catch (_error: unknown) {
    return undefined
  }
}

/** Await one request until the deadline without cancelling its network request. */
function withinDeadline<T>(start: () => Promise<T>, deadlineSignal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (): boolean => {
      if (settled) return false
      settled = true
      deadlineSignal.removeEventListener('abort', onAbort)
      return true
    }
    const onAbort = (): void => {
      if (finish()) reject(deadlineSignal.reason)
    }
    if (deadlineSignal.aborted) {
      reject(deadlineSignal.reason)
      return
    }
    deadlineSignal.addEventListener('abort', onAbort, { once: true })
    start().then(
      (value) => { if (finish()) resolve(value) },
      (error: unknown) => { if (finish()) reject(error) },
    )
  })
}

/** Build the model-facing error for one non-2xx response. */
function httpError(status: number, detail: string | undefined, endpoint: string): WebError {
  let message = `Jina Reader error (HTTP ${status})`
  if (detail !== undefined) message += `: ${detail}`
  if (status === 429) {
    message += '\n\nThe Jina Reader rate limit was hit. Space out fetches or configure a JINA_API_KEY.'
  } else if (status === 451 || status === 403) {
    message += '\n\nJina Reader refused this target. Fetch the page directly or use another source.'
  }
  message += `\n\nThe request used endpoint ${JSON.stringify(endpoint)}. Only the user should choose or change the endpoint.`
  return new WebError(message, 'WEB_PROVIDER_ERROR', {
    // The reader and a direct fetch fail on different page shapes, so every
    // dispatched failure must leave the configured fallback chain intact.
    fallbackable: true,
  })
}

/** Add endpoint recovery instructions to failures after dispatch begins. */
function endpointError(endpoint: string, message: string, cause?: unknown): WebError {
  return new WebError(
    `${message}\n\nThe request used endpoint ${JSON.stringify(endpoint)}. Check the`
    + ' web-fetch-jina baseURL. Only the user should choose or change the endpoint.',
    'WEB_PROVIDER_ERROR',
    { ...cause === undefined ? {} : { cause }, fallbackable: true },
  )
}

/** Map a cancellation or timeout around an operation to its public error. */
function abortError(
  deadlineSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  fallback: unknown,
): WebError | undefined {
  const timedOut = timeoutOf(deadlineSignal, FETCH_TIMEOUT_CODE)
  if (timedOut !== undefined) {
    return new WebError(
      `Jina Reader request timed out after ${timedOut.timeoutMs}ms`,
      'WEB_FETCH_TIMEOUT',
      { cause: timedOut, fallbackable: true },
    )
  }
  if (callerSignal?.aborted === true) {
    return new WebError('Jina fetch aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
  }
  if (deadlineSignal.aborted) {
    return new WebError('Jina fetch aborted', 'WEB_ABORTED', { cause: deadlineSignal.reason })
  }
  if (fallback instanceof DOMException && fallback.name === 'AbortError') {
    return new WebError('Jina fetch aborted', 'WEB_ABORTED', { cause: fallback })
  }
  return undefined
}
