/**
 * Direct Firecrawl v2 Scrape API provider for `ctx.web`. One fetch is one
 * plain JSON request; no model turn is involved. The provider asks Firecrawl
 * to scrape one URL into markdown — its crawler survives anti-bot pages that
 * defeat a direct HTTP fetch — maps the returned body to the seam's
 * normalized `text` shape, owns credential resolution, and retries retryable
 * failures within one deadline. Presentation stays in `@dsh-mini/tool-web`.
 * @module @dsh-mini/web-fetch-firecrawl/provider
 */

import type { CredentialRef } from '@dsh-mini/credentials'
import { deadline, timeoutOf } from '@dsh-mini/timeout'
import { WebError } from '@dsh-mini/web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@dsh-mini/web'
import type { FirecrawlScrapeRequest, FirecrawlScrapeResponse } from './types.ts'

/** Stable id this provider registers under. */
export const FIRECRAWL_FETCH_PROVIDER_ID = 'firecrawl'

/** Default API root; `/v2/scrape` is appended. */
export const FIRECRAWL_FETCH_DEFAULT_BASE_URL = 'https://api.firecrawl.dev'

/** Default total budget for one fetch, including retries. */
export const FIRECRAWL_FETCH_DEFAULT_TIMEOUT_MS = 30_000

/** Default number of retries after the first attempt. */
export const FIRECRAWL_FETCH_DEFAULT_MAX_RETRIES = 2

/** Default decoded-content cap in characters. */
export const FIRECRAWL_FETCH_DEFAULT_MAX_CONTENT_CHARS = 100_000

/** Maximum accepted request URL length, matching the other fetch providers. */
export const FIRECRAWL_FETCH_MAX_URL_LENGTH = 2_048

/** Scrape endpoint appended to the configured API root. */
const SCRAPE_PATH = '/v2/scrape'

/** Attribution header sent on every request. */
const USER_AGENT = 'dsh-mini/0.0.1'

/** Internal timeout-reason code; the public error remains `WEB_FETCH_TIMEOUT`. */
const FETCH_TIMEOUT_CODE = 'WEB_FETCH_TIMEOUT'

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
export type FirecrawlFetchFetch = (endpoint: string, init: RequestInit) => Promise<Response>

/** Delay hook used by tests to avoid real backoff waits. */
export type FirecrawlFetchSleep = (ms: number, signal: AbortSignal) => Promise<void>

/** Resolved provider options (the plugin supplies credential and constant defaults). */
export interface FirecrawlFetchProviderOptions {
  /** Literal Firecrawl API key; when present it wins over {@link resolveApiKey}. */
  apiKey?: string
  /** Resolve the current Firecrawl API key for one fetch operation. */
  resolveApiKey?: () => Promise<string | undefined>
  /** Credential reference named by missing-credential diagnostics. */
  apiKeyEnv?: CredentialRef
  /** API root; `/v2/scrape` is appended. */
  baseURL: string
  /** Total budget for one fetch, including credential resolution and retries. */
  timeoutMs: number
  /** Number of retries after the first attempt. */
  maxRetries: number
  /** Maximum decoded content characters returned to the seam. */
  maxContentChars: number
  /** HTTP client override for tests; defaults to the process `fetch`. */
  fetch?: FirecrawlFetchFetch
  /** Delay hook for tests; defaults to a signal-aware timer. */
  sleep?: FirecrawlFetchSleep
}

/**
 * The Firecrawl Scrape API provider. Redirects fail instead of forwarding the
 * API key to another origin.
 */
export class FirecrawlFetchProvider implements WebFetchProvider {
  readonly id = FIRECRAWL_FETCH_PROVIDER_ID
  readonly title = 'Firecrawl Scrape'
  /** Picker description: what this provider suits and what it costs or cannot do. */
  readonly description: NonNullable<WebFetchProvider['description']> = {
    en: 'Scrapes one URL through Firecrawl: markdown content from a crawler that survives anti-bot pages. Uses Firecrawl credits and requires a Firecrawl API key.',
    zh: '通过 Firecrawl 抓取单个 URL 的 Markdown 正文，其爬虫可穿透多数反爬页面。会消耗 Firecrawl credit，需要 Firecrawl API Key。',
  }

  /**
   * @param resolveOptions - options for the next operation, snapshotted at its
   * entry so one fetch never mixes two settings sections.
   */
  constructor(private readonly resolveOptions: () => FirecrawlFetchProviderOptions) {}

  available(): boolean {
    const options = this.resolveOptions()
    return ((options.apiKey?.trim().length ?? 0) > 0 || options.resolveApiKey !== undefined)
      && URL.canParse(options.baseURL)
      && Number.isFinite(options.timeoutMs)
      && options.timeoutMs > 0
      && Number.isInteger(options.maxRetries)
      && options.maxRetries >= 0
      && Number.isInteger(options.maxContentChars)
      && options.maxContentChars > 0
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const options = this.resolveOptions()
    const target = validateFetchUrl(request.url)
    const endpoint = `${options.baseURL.replace(/\/+$/u, '')}${SCRAPE_PATH}`

    // One deadline covers credential resolution and every retry attempt.
    using d = deadline(signal, options.timeoutMs, FETCH_TIMEOUT_CODE)
    throwIfAborted(d.signal, signal)
    const apiKey = await this.apiKey(options, d.signal, signal)
    throwIfAborted(d.signal, signal)

    const body: FirecrawlScrapeRequest = {
      url: target.toString(),
      formats: ['markdown'],
    }
    const payload = JSON.stringify(body)
    const fetchImpl = options.fetch ?? fetch
    const sleep = options.sleep ?? sleepUntil
    const attempts = options.maxRetries + 1

    for (let attempt = 0; attempt < attempts; attempt++) {
      throwIfAborted(d.signal, signal)

      let outcome: ScrapeAttempt
      try {
        // Do not wire the deadline signal into the network request: aborting an
        // established proxied TLS request has made the runner abort the task.
        // The deadline only stops waiting; the request finishes in background.
        outcome = await withinDeadline(
          () => requestScrape(fetchImpl, endpoint, payload, apiKey, signal),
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
        throw endpointError(endpoint, `Firecrawl Scrape API request failed: ${String(error)}`, error)
      }

      if (outcome.kind === 'ok') {
        try {
          return mapFirecrawlScrapeResponse(outcome.parsed, target.toString(), options.maxContentChars)
        } catch (error: unknown) {
          if (error instanceof WebError) throw error
          throw endpointError(
            endpoint,
            'Firecrawl Scrape API returned an unprocessable response body',
            error,
          )
        }
      }

      const { status, detail } = outcome
      if (isRetryableStatus(status) && attempt + 1 < attempts) {
        await waitBeforeRetry(sleep, outcome.retryAfter ?? backoffMs(attempt), d.signal, signal)
        continue
      }
      throw httpError(status, detail, endpoint)
    }

    // The final iteration always returns or throws; this keeps the function's
    // return type explicit if the loop bounds ever change.
    throw endpointError(endpoint, 'Firecrawl Scrape API request failed')
  }

  /**
   * Resolve one operation's API key. A literal key wins; otherwise the
   * injected resolver reads the credentials service or launch environment.
   */
  private async apiKey(
    options: FirecrawlFetchProviderOptions,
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
          `Firecrawl Scrape API credential resolution failed: ${String(error)}`,
          'WEB_PROVIDER_ERROR',
          { cause: error },
        )
      }
      if (resolved !== undefined && resolved.length > 0) return resolved
    }

    const ref = options.apiKeyEnv ?? 'FIRECRAWL_API_KEY'
    throw new WebError(
      `Firecrawl Scrape API has no API key for "${ref}"; store it through the credentials service,`
      + ' add it to the project .env file, export it in the launching environment, or set a'
      + ' literal "apiKey" in the web-fetch-firecrawl config',
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  }
}

/** One scrape attempt with its body already read, settled under the deadline. */
type ScrapeAttempt =
  | { readonly kind: 'ok'; readonly parsed: FirecrawlScrapeResponse }
  | {
    readonly kind: 'http'
    readonly status: number
    readonly detail: string | undefined
    readonly retryAfter: number | undefined
  }

/** Send one scrape request and read its response body; cancellation stays on the caller signal. */
async function requestScrape(
  fetchImpl: FirecrawlFetchFetch,
  endpoint: string,
  payload: string,
  apiKey: string,
  callerSignal: AbortSignal | undefined,
): Promise<ScrapeAttempt> {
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
    let parsed: FirecrawlScrapeResponse
    try {
      parsed = await response.json() as FirecrawlScrapeResponse
    } catch (error: unknown) {
      if (callerSignal?.aborted === true) throw error
      throw endpointError(
        endpoint,
        'Firecrawl Scrape API returned an unprocessable response body',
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

/**
 * Map one Scrape API response to the seam's normalized fetch result. A scrape
 * the crawler could not complete arrives as a 200 with `success: false`, so it
 * is reported as a structured fallbackable `WebError` — Firecrawl's crawler
 * and a direct HTTP fetch fail on different page shapes, and the configured
 * fallback providers must still get their chance. The target origin's status
 * from `metadata.statusCode` is surfaced when present.
 *
 * @param response - the parsed response body.
 * @param requestedUrl - the URL this provider sent.
 * @param maxContentChars - content cap applied before returning.
 * @returns the scrape result, with `truncated` set when the cap applied.
 * @throws {@link WebError} when no usable markdown body is present.
 */
export function mapFirecrawlScrapeResponse(
  response: FirecrawlScrapeResponse,
  requestedUrl: string,
  maxContentChars: number,
): WebFetchResult {
  if (response.success !== true) {
    const detail = nonEmpty(response.error)
    const reason = detail === undefined ? 'the scrape did not succeed' : detail
    throw new WebError(
      `Firecrawl Scrape API could not fetch ${requestedUrl}: ${reason}`,
      'WEB_PROVIDER_ERROR',
    )
  }

  const metadata = response.data?.metadata
  const upstreamStatus = metadata?.statusCode
  if (typeof upstreamStatus === 'number' && upstreamStatus >= 400) {
    throw new WebError(
      `Firecrawl Scrape API could not fetch ${requestedUrl}: the target origin returned`
      + ` HTTP ${upstreamStatus}`,
      'WEB_PROVIDER_ERROR',
    )
  }

  const content = nonEmpty(response.data?.markdown)
  if (content === undefined) {
    throw new WebError(
      `Firecrawl Scrape API could not fetch ${requestedUrl}: no markdown content was returned`,
      'WEB_PROVIDER_ERROR',
    )
  }

  const truncated = content.length > maxContentChars
  return {
    url: nonEmpty(metadata?.url) ?? nonEmpty(metadata?.sourceURL) ?? requestedUrl,
    statusCode: typeof upstreamStatus === 'number' ? upstreamStatus : 200,
    body: {
      kind: 'text',
      content: truncated ? content.slice(0, maxContentChars) : content,
    },
    truncated,
  }
}

/**
 * Validate a request URL before any network call: bounded length, HTTP(S) only,
 * and no embedded credentials.
 */
function validateFetchUrl(input: string): URL {
  if (input.length > FIRECRAWL_FETCH_MAX_URL_LENGTH) {
    throw new WebError(
      `URL exceeds the maximum length of ${FIRECRAWL_FETCH_MAX_URL_LENGTH}`,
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

/** Whether a response status is safe to retry. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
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

/** Read the API's error message, if the body carries one. */
async function readErrorDetail(
  response: Response,
  callerSignal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    const parsed = await response.json() as FirecrawlScrapeResponse
    const detail = nonEmpty(parsed.error)
    if (detail === undefined) return undefined
    return detail.length > MAX_ERROR_DETAIL_CHARS
      ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
      : detail
  } catch (error: unknown) {
    if (callerSignal?.aborted === true) {
      throw new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
    }
    return undefined
  }
}

/** Build the model-facing error for one non-2xx response. */
function httpError(status: number, detail: string | undefined, endpoint: string): WebError {
  let message = `Firecrawl Scrape API error (HTTP ${status})`
  if (detail !== undefined) message += `: ${detail}`
  if (status === 400 || status === 422) {
    message += '\n\nThe request was rejected as invalid. Check the URL and scrape settings.'
  } else if (status === 401) {
    message += '\n\nThe Firecrawl API key was rejected. Check FIRECRAWL_API_KEY or the web-fetch-firecrawl apiKey setting.'
  } else if (status === 402) {
    message += '\n\nThe Firecrawl plan ran out of credits. Check the Firecrawl dashboard.'
  } else if (status === 413) {
    message += '\n\nThe request body was too large. Fetch a more specific URL.'
  } else if (status === 429) {
    message += '\n\nThe Firecrawl Scrape API rate limit was exceeded. Reduce concurrent fetches or retry later.'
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
    + ' web-fetch-firecrawl baseURL and the Firecrawl API key. Only the user should'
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
  const timedOut = timeoutOf(deadlineSignal, FETCH_TIMEOUT_CODE)
  if (timedOut !== undefined) {
    return new WebError(
      `Firecrawl Scrape API request timed out after ${timedOut.timeoutMs}ms`,
      'WEB_FETCH_TIMEOUT',
      { cause: timedOut },
    )
  }
  if (callerSignal?.aborted === true) {
    return new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
  }
  if (deadlineSignal.aborted) {
    return new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: deadlineSignal.reason })
  }
  if (fallback instanceof DOMException && fallback.name === 'AbortError') {
    return new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: fallback })
  }
  return undefined
}

/** Throw the matching cancellation error when the operation is already aborted. */
function throwIfAborted(deadlineSignal: AbortSignal, callerSignal: AbortSignal | undefined): void {
  const aborted = abortError(deadlineSignal, callerSignal, undefined)
  if (aborted !== undefined) throw aborted
}

/** Run one credential resolver under the fetch's deadline signal. */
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
  sleep: FirecrawlFetchSleep,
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
