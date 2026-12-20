/**
 * Direct Tavily Search API provider for `ctx.web`. One search is one plain
 * JSON request; no model turn is involved. The provider maps ranked results to
 * the seam's normalized source shape, owns credential resolution, retries
 * retryable failures within one deadline, and leaves presentation to
 * `@dsh-mini/tool-web`.
 * @module @dsh-mini/web-search-tavily/provider
 */

import type { CredentialRef } from '@dsh-mini/credentials'
import { deadline, timeoutOf } from '@dsh-mini/timeout'
import { WebError } from '@dsh-mini/web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@dsh-mini/web'
import type {
  TavilyErrorResponse,
  TavilySearchRequest,
  TavilySearchResponse,
} from './types.ts'

/** Stable id this provider registers under. */
export const TAVILY_SEARCH_PROVIDER_ID = 'tavily'

/** Default API root; `/search` is appended. */
export const TAVILY_SEARCH_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Default total budget for one search, including retries. */
export const TAVILY_SEARCH_DEFAULT_TIMEOUT_MS = 30_000

/** Default number of retries after the first attempt. */
export const TAVILY_SEARCH_DEFAULT_MAX_RETRIES = 2

/** API default when the caller does not bound the result count. */
const DEFAULT_MAX_RESULTS = 10

/** API maximum for `max_results`. */
const MAX_MAX_RESULTS = 20

/** Search endpoint appended to the configured API root. */
const SEARCH_PATH = '/search'

/** Attribution header sent on every request. */
const USER_AGENT = 'dsh-mini/0.0.1'

/** Internal timeout-reason code; the public error remains `WEB_PROVIDER_ERROR`. */
const SEARCH_TIMEOUT_CODE = 'WEB_SEARCH_TIMEOUT'

/** First retry delay; later attempts double it up to {@link RETRY_MAX_DELAY_MS}. */
const RETRY_BASE_DELAY_MS = 250

/** Ceiling for computed exponential backoff. */
const RETRY_MAX_DELAY_MS = 2_000

/** Ceiling for a server-provided `Retry-After`; avoids stalling the tool call. */
const RETRY_AFTER_MAX_MS = 5_000

/** Extra random delay added to computed backoff to avoid synchronized retries. */
const RETRY_JITTER_MS = 100

/** Longest provider error detail copied into a model-facing error message. */
const MAX_ERROR_DETAIL_CHARS = 500

/** HTTP client shape used by tests to replace the network. */
export type TavilySearchFetch = (endpoint: string, init: RequestInit) => Promise<Response>

/** Delay hook used by tests to avoid real backoff waits. */
export type TavilySearchSleep = (ms: number, signal: AbortSignal) => Promise<void>

/** Resolved provider options (the plugin supplies credential and constant defaults). */
export interface TavilySearchProviderOptions {
  /** Literal Tavily API key; when present it wins over {@link resolveApiKey}. */
  apiKey?: string
  /** Resolve the current Tavily API key for one search operation. */
  resolveApiKey?: () => Promise<string | undefined>
  /** Credential reference named by missing-credential diagnostics. */
  apiKeyEnv?: CredentialRef
  /** API root; `/search` is appended. */
  baseURL: string
  /** Total budget for one search, including credential resolution and retries. */
  timeoutMs: number
  /** Number of retries after the first attempt. */
  maxRetries: number
  /** HTTP client override for tests; defaults to the process `fetch`. */
  fetch?: TavilySearchFetch
  /** Delay hook for tests; defaults to a signal-aware timer. */
  sleep?: TavilySearchSleep
}

/**
 * The Tavily Search API provider. Redirects fail instead of forwarding the
 * API key to another origin.
 */
export class TavilySearchProvider implements WebSearchProvider {
  readonly id = TAVILY_SEARCH_PROVIDER_ID
  readonly title = 'Tavily Search'
  /** Picker description: what this provider suits and what it costs or cannot do. */
  readonly description: NonNullable<WebSearchProvider['description']> = {
    en: 'Calls Tavily Search directly: ranked web results without a model turn. Uses one API credit per basic search and requires a Tavily API key.',
    zh: '直接调用 Tavily Search，返回排序后的网页结果，不产生模型调用。每次基础搜索消耗 1 个 API credit，需要 Tavily API Key。',
  }

  /**
   * @param resolveOptions - options for the next operation, snapshotted at its
   * entry so one search never mixes two settings sections.
   */
  constructor(private readonly resolveOptions: () => TavilySearchProviderOptions) {}

  available(): boolean {
    const options = this.resolveOptions()
    return ((options.apiKey?.trim().length ?? 0) > 0 || options.resolveApiKey !== undefined)
      && URL.canParse(options.baseURL)
      && Number.isFinite(options.timeoutMs)
      && options.timeoutMs > 0
      && Number.isInteger(options.maxRetries)
      && options.maxRetries >= 0
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const options = this.resolveOptions()
    const endpoint = `${options.baseURL.replace(/\/+$/u, '')}${SEARCH_PATH}`

    // One deadline covers credential resolution and every retry attempt.
    using d = deadline(signal, options.timeoutMs, SEARCH_TIMEOUT_CODE)
    throwIfAborted(d.signal, signal)
    const apiKey = await this.apiKey(options, d.signal, signal)
    throwIfAborted(d.signal, signal)

    const body: TavilySearchRequest = {
      query: request.query,
      max_results: maxResultsFor(request.maxResults),
      search_depth: 'basic',
      include_answer: false,
      include_raw_content: false,
      include_images: false,
    }
    const payload = JSON.stringify(body)
    const fetchImpl = options.fetch ?? fetch
    const sleep = options.sleep ?? sleepUntil
    const attempts = options.maxRetries + 1

    for (let attempt = 0; attempt < attempts; attempt++) {
      throwIfAborted(d.signal, signal)

      let outcome: TavilySearchAttempt
      try {
        // Do not wire the deadline signal into the network request: aborting an
        // established proxied TLS request has made the runner abort the task.
        // The deadline only stops waiting; the request finishes in background.
        outcome = await withinDeadline(
          () => requestSearch(fetchImpl, endpoint, payload, apiKey, signal),
          d.signal,
        )
      } catch (error: unknown) {
        const aborted = abortError(d.signal, signal, error)
        if (aborted !== undefined) throw aborted
        if (error instanceof WebError) throw error
        if (attempt + 1 < attempts) {
          await waitBeforeRetry(sleep, backoffMs(attempt), d.signal, signal)
          continue
        }
        throw endpointError(endpoint, `Tavily Search API request failed: ${String(error)}`, error)
      }

      if (outcome.kind === 'ok') {
        try {
          return mapTavilySearchResponse(outcome.parsed)
        } catch (error: unknown) {
          if (error instanceof WebError) throw error
          throw endpointError(
            endpoint,
            'Tavily Search API returned an unprocessable response body',
            error,
          )
        }
      }

      const { status, detail, retryAfter } = outcome
      if (isRetryableStatus(status) && attempt + 1 < attempts) {
        await waitBeforeRetry(sleep, retryAfter ?? backoffMs(attempt), d.signal, signal)
        continue
      }
      throw httpError(status, detail, endpoint)
    }

    // The final iteration always returns or throws; this keeps the function's
    // return type explicit if the loop bounds ever change.
    throw endpointError(endpoint, 'Tavily Search API request failed')
  }

  /**
   * Resolve one operation's API key. A literal key wins; otherwise the
   * injected resolver reads the credentials service or launch environment.
   */
  private async apiKey(
    options: TavilySearchProviderOptions,
    deadlineSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
  ): Promise<string> {
    throwIfAborted(deadlineSignal, callerSignal)
    const literal = options.apiKey?.trim() ?? ''
    if (literal.length > 0) return literal

    const resolver = options.resolveApiKey
    if (resolver !== undefined) {
      let resolved: string | undefined
      try {
        resolved = await abortable(resolver(), deadlineSignal)
      } catch (error: unknown) {
        const aborted = abortError(deadlineSignal, callerSignal, error)
        if (aborted !== undefined) throw aborted
        throw new WebError(
          `Tavily Search API credential resolution failed: ${String(error)}`,
          'WEB_PROVIDER_ERROR',
          { cause: error },
        )
      }
      if (resolved !== undefined && resolved.length > 0) return resolved
    }

    const ref = options.apiKeyEnv ?? 'TAVILY_API_KEY'
    throw new WebError(
      `Tavily Search API has no API key for "${ref}"; store it through the credentials service,`
      + ' add it to the project .env file, export it in the launching environment, or set a'
      + ' literal "apiKey" in the web-search-tavily config',
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  }
}

/**
 * Map one Search API response to the seam's normalized result. Empty results
 * are a successful outcome. Vendor-only ranking and raw-content fields are
 * intentionally dropped because no consumer uses them.
 *
 * @param response - the parsed response body.
 * @returns normalized sources in API order, deduplicated by URL.
 * @throws {@link WebError} when `results` is not an array.
 */
export function mapTavilySearchResponse(response: TavilySearchResponse): WebSearchResult {
  if (!Array.isArray(response.results)) {
    throw new WebError(
      'Tavily Search API response has no results array',
      'WEB_PROVIDER_ERROR',
    )
  }

  const seen = new Set<string>()
  const sources: WebSearchSource[] = []
  for (const item of response.results) {
    const url = nonEmpty(item?.url)
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    const title = nonEmpty(item.title)
    const summary = nonEmpty(item.content)
    const publishedAt = isoDate(item.published_date)
    sources.push({
      url,
      ...title !== undefined ? { title } : {},
      ...summary !== undefined ? { summary } : {},
      ...publishedAt !== undefined ? { publishedAt } : {},
    })
  }
  const answer = nonEmpty(response.answer)
  return {
    ...answer !== undefined ? { content: answer } : {},
    sources,
    truncated: false,
  }
}

/** Clamp a caller's result bound to the API's `max_results` range. */
function maxResultsFor(maxResults: number | undefined): number {
  if (maxResults === undefined || !Number.isFinite(maxResults)) return DEFAULT_MAX_RESULTS
  return Math.min(MAX_MAX_RESULTS, Math.max(1, Math.trunc(maxResults)))
}

/** Whether a response status is safe to retry. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500 || status === 434
}

/** Exponential backoff plus jitter for the given attempt index. */
function backoffMs(attempt: number): number {
  const base = Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS)
  return base + Math.floor(Math.random() * RETRY_JITTER_MS)
}

/** Read `Retry-After` as either delta seconds or an HTTP date, capped. */
function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after')
  if (raw === null || raw.length === 0) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS)
  }
  const date = Date.parse(raw)
  if (Number.isNaN(date)) return undefined
  return Math.min(Math.max(0, date - Date.now()), RETRY_AFTER_MAX_MS)
}

type TavilySearchAttempt =
  | { kind: 'ok'; parsed: TavilySearchResponse }
  | { kind: 'http'; status: number; detail: string | undefined; retryAfter: number | undefined }

async function requestSearch(
  fetchImpl: TavilySearchFetch,
  endpoint: string,
  payload: string,
  apiKey: string,
  callerSignal: AbortSignal | undefined,
): Promise<TavilySearchAttempt> {
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
    body: payload,
    ...callerSignal === undefined ? {} : { signal: callerSignal },
  })

  if (response.ok) {
    let parsed: TavilySearchResponse
    try {
      parsed = await response.json() as TavilySearchResponse
    } catch (error: unknown) {
      if (callerSignal?.aborted === true) throw error
      throw endpointError(
        endpoint,
        'Tavily Search API returned an unprocessable response body',
        error,
      )
    }
    return { kind: 'ok', parsed }
  }

  const status = response.status
  const retryAfter = retryAfterMs(response)
  const detail = await readErrorDetail(response, callerSignal)
  return { kind: 'http', status, detail, retryAfter }
}

/**
 * Await one attempt until the deadline without cancelling its network request.
 * A late attempt keeps reading its response in the background so the TLS
 * connection ends cleanly; its settlement is observed and never rejected unhandled.
 */
function withinDeadline<T>(start: () => Promise<T>, deadlineSignal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(deadlineSignal.reason)
    }
    if (deadlineSignal.aborted) {
      onAbort()
      return
    }
    deadlineSignal.addEventListener('abort', onAbort, { once: true })
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      deadlineSignal.removeEventListener('abort', onAbort)
      action()
    }
    let operation: Promise<T>
    try {
      operation = start()
    } catch (error: unknown) {
      settle(() => { reject(error) })
      return
    }
    operation.then(
      (value) => { settle(() => { resolve(value) }) },
      (error: unknown) => { settle(() => { reject(error) }) },
    )
  })
}

/** Read the API's error message, if the body carries one. */
async function readErrorDetail(
  response: Response,
  callerSignal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    const parsed = await response.json() as TavilyErrorResponse
    const detail = errorDetail(parsed)
    if (detail === undefined) return undefined
    return detail.length > MAX_ERROR_DETAIL_CHARS
      ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
      : detail
  } catch (error: unknown) {
    if (callerSignal?.aborted === true) {
      throw new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
    }
    return undefined
  }
}

/** Extract the human-readable message from Tavily's error envelope. */
function errorDetail(response: TavilyErrorResponse): string | undefined {
  const detail = response.detail
  if (typeof detail === 'string') return nonEmpty(detail)
  if (Array.isArray(detail)) {
    const message = detail.find(item => typeof item?.msg === 'string')?.msg
    return nonEmpty(message)
  }
  return nonEmpty(detail?.error)
}

/** Build the model-facing error for one non-2xx response. */
function httpError(status: number, detail: string | undefined, endpoint: string): WebError {
  let message = `Tavily Search API error (HTTP ${status})`
  if (detail !== undefined) message += `: ${detail}`
  if (status === 400 || status === 422) {
    message += '\n\nThe request was rejected as invalid. Check the generated query and parameters; a different search backend would likely reject the same request.'
  } else if (status === 401) {
    message += '\n\nThe Tavily API key was rejected. Check TAVILY_API_KEY or the web-search-tavily apiKey setting.'
  } else if (status === 413) {
    message += '\n\nThe request body was too large. Shorten the query and retry.'
  } else if (status === 429) {
    message += '\n\nThe Tavily Search API rate limit was exceeded. Reduce concurrent searches or retry later.'
  } else if (status === 432) {
    message += '\n\nThe Tavily plan usage limit was exceeded. Upgrade the plan or wait for the quota to reset.'
  } else if (status === 433) {
    message += '\n\nThe Tavily pay-as-you-go limit was exceeded. Raise the limit in the Tavily dashboard.'
  } else if (status === 434) {
    message += '\n\nTavily live content capacity is temporarily exhausted. Retry shortly or use cached content.'
  }
  message += `\n\nThe request used endpoint ${JSON.stringify(endpoint)}. Only the user should choose or change the endpoint.`
  return new WebError(message, 'WEB_PROVIDER_ERROR', {
    // Another backend would reject the same malformed request.
    fallbackable: status !== 400 && status !== 413 && status !== 422,
  })
}

/** Add endpoint recovery instructions to failures after dispatch begins. */
function endpointError(endpoint: string, message: string, cause?: unknown): WebError {
  return new WebError(
    `${message}\n\nThe request used endpoint ${JSON.stringify(endpoint)}. Check the`
    + ' web-search-tavily baseURL and the Tavily API key. Only the user should'
    + ' choose or change the endpoint.',
    'WEB_PROVIDER_ERROR',
    cause === undefined ? undefined : { cause },
  )
}

/** Map a cancellation or timeout around an operation to its public error. */
function abortError(
  deadlineSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  fallback: unknown,
): WebError | undefined {
  const timedOut = timeoutOf(deadlineSignal, SEARCH_TIMEOUT_CODE)
  if (timedOut !== undefined) {
    return new WebError(
      `Tavily Search API request timed out after ${timedOut.timeoutMs}ms`,
      'WEB_PROVIDER_ERROR',
      { cause: timedOut },
    )
  }
  if (callerSignal?.aborted === true) {
    return new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
  }
  if (deadlineSignal.aborted) {
    return new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: deadlineSignal.reason })
  }
  if (fallback instanceof DOMException && fallback.name === 'AbortError') {
    return new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: fallback })
  }
  return undefined
}

/** Throw the matching cancellation error when the operation is already aborted. */
function throwIfAborted(deadlineSignal: AbortSignal, callerSignal: AbortSignal | undefined): void {
  const aborted = abortError(deadlineSignal, callerSignal, undefined)
  if (aborted !== undefined) throw aborted
}

/** Run one credential resolver under the search's deadline signal. */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Wait for a retry delay; a deadline abort rejects with its timeout reason. */
async function waitBeforeRetry(
  sleep: TavilySearchSleep,
  ms: number,
  deadlineSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Promise<void> {
  try {
    await sleep(ms, deadlineSignal)
  } catch (error: unknown) {
    const aborted = abortError(deadlineSignal, callerSignal, error)
    if (aborted !== undefined) throw aborted
    throw error
  }
}

/** Signal-aware timer used when tests do not inject a sleep hook. */
function sleepUntil(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Return a non-empty string, or undefined for absent/null/empty values. */
function nonEmpty(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Normalize a provider date to ISO-8601, or omit it when unparseable. */
function isoDate(value: string | null | undefined): string | undefined {
  const raw = nonEmpty(value)
  if (raw === undefined) return undefined
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}
