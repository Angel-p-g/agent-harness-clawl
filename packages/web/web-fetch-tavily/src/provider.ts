/**
 * Direct Tavily Extract API provider for `ctx.web`. One fetch is one plain
 * JSON request; no model turn is involved. The provider asks Tavily to extract
 * one URL, maps the returned body to the seam's normalized `text` shape, owns
 * credential resolution, and retries retryable failures within one deadline.
 * Presentation stays in `@dsh-mini/tool-web`.
 * @module @dsh-mini/web-fetch-tavily/provider
 */

import type { CredentialRef } from '@dsh-mini/credentials'
import { deadline, timeoutOf } from '@dsh-mini/timeout'
import { WebError } from '@dsh-mini/web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@dsh-mini/web'
import type {
  TavilyErrorResponse,
  TavilyExtractRequest,
  TavilyExtractResponse,
} from './types.ts'

/** Stable id this provider registers under. */
export const TAVILY_FETCH_PROVIDER_ID = 'tavily'

/** Default API root; `/extract` is appended. */
export const TAVILY_FETCH_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Default total budget for one fetch, including retries. */
export const TAVILY_FETCH_DEFAULT_TIMEOUT_MS = 30_000

/** Default number of retries after the first attempt. */
export const TAVILY_FETCH_DEFAULT_MAX_RETRIES = 2

/** Default decoded-content cap in characters. */
export const TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS = 100_000

/** Default extraction effort; `basic` is the lower-cost tier. */
export const TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH = 'basic' as const

/** Default extraction output format. Both formats map to the seam's `text` body. */
export const TAVILY_FETCH_DEFAULT_FORMAT = 'markdown' as const

/** Maximum accepted request URL length, matching the local HTTP provider. */
export const TAVILY_FETCH_MAX_URL_LENGTH = 2_048

/** Extract endpoint appended to the configured API root. */
const EXTRACT_PATH = '/extract'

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
export type TavilyFetchFetch = (endpoint: string, init: RequestInit) => Promise<Response>

/** Delay hook used by tests to avoid real backoff waits. */
export type TavilyFetchSleep = (ms: number, signal: AbortSignal) => Promise<void>

/** Resolved provider options (the plugin supplies credential and constant defaults). */
export interface TavilyFetchProviderOptions {
  /** Literal Tavily API key; when present it wins over {@link resolveApiKey}. */
  apiKey?: string
  /** Resolve the current Tavily API key for one fetch operation. */
  resolveApiKey?: () => Promise<string | undefined>
  /** Credential reference named by missing-credential diagnostics. */
  apiKeyEnv?: CredentialRef
  /** API root; `/extract` is appended. */
  baseURL: string
  /** Total budget for one fetch, including credential resolution and retries. */
  timeoutMs: number
  /** Number of retries after the first attempt. */
  maxRetries: number
  /** Maximum decoded content characters returned to the seam. */
  maxContentChars: number
  /** Extraction effort. */
  extractDepth: 'basic' | 'advanced'
  /** Extracted body format. */
  format: 'markdown' | 'text'
  /** HTTP client override for tests; defaults to the process `fetch`. */
  fetch?: TavilyFetchFetch
  /** Delay hook for tests; defaults to a signal-aware timer. */
  sleep?: TavilyFetchSleep
}

/**
 * The Tavily Extract API provider. Redirects fail instead of forwarding the
 * API key to another origin.
 */
export class TavilyFetchProvider implements WebFetchProvider {
  readonly id = TAVILY_FETCH_PROVIDER_ID
  readonly title = 'Tavily Extract'
  /** Picker description: what this provider suits and what it costs or cannot do. */
  readonly description: NonNullable<WebFetchProvider['description']> = {
    en: 'Extracts one URL through Tavily Extract: cleaned page content without a model turn. Uses Tavily API credits and requires a Tavily API key.',
    zh: '通过 Tavily Extract 提取单个 URL 的正文，不产生模型调用。会消耗 Tavily API credit，需要 Tavily API Key。',
  }

  /**
   * @param resolveOptions - options for the next operation, snapshotted at its
   * entry so one fetch never mixes two settings sections.
   */
  constructor(private readonly resolveOptions: () => TavilyFetchProviderOptions) {}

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
    const endpoint = `${options.baseURL.replace(/\/+$/u, '')}${EXTRACT_PATH}`

    // One deadline covers credential resolution and every retry attempt.
    using d = deadline(signal, options.timeoutMs, FETCH_TIMEOUT_CODE)
    throwIfAborted(d.signal, signal)
    const apiKey = await this.apiKey(options, d.signal, signal)
    throwIfAborted(d.signal, signal)

    const body: TavilyExtractRequest = {
      urls: [target.toString()],
      extract_depth: options.extractDepth,
      format: options.format,
      include_images: false,
    }
    const payload = JSON.stringify(body)
    const fetchImpl = options.fetch ?? fetch
    const sleep = options.sleep ?? sleepUntil
    const attempts = options.maxRetries + 1

    for (let attempt = 0; attempt < attempts; attempt++) {
      throwIfAborted(d.signal, signal)

      let outcome: TavilyFetchAttempt
      try {
        // Do not wire the deadline signal into the network request: aborting an
        // established proxied TLS request has made the runner abort the task.
        // The deadline only stops waiting; the request finishes in background.
        outcome = await withinDeadline(
          () => requestExtract(fetchImpl, endpoint, payload, apiKey, signal),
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
        throw endpointError(endpoint, `Tavily Extract API request failed: ${String(error)}`, error)
      }

      if (outcome.kind === 'ok') {
        try {
          return mapTavilyExtractResponse(outcome.parsed, target.toString(), options.maxContentChars)
        } catch (error: unknown) {
          if (error instanceof WebError) throw error
          throw endpointError(
            endpoint,
            'Tavily Extract API returned an unprocessable response body',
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
    throw endpointError(endpoint, 'Tavily Extract API request failed')
  }

  /**
   * Resolve one operation's API key. A literal key wins; otherwise the
   * injected resolver reads the credentials service or launch environment.
   */
  private async apiKey(
    options: TavilyFetchProviderOptions,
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
          `Tavily Extract API credential resolution failed: ${String(error)}`,
          'WEB_PROVIDER_ERROR',
          { cause: error },
        )
      }
      if (resolved !== undefined && resolved.length > 0) return resolved
    }

    const ref = options.apiKeyEnv ?? 'TAVILY_API_KEY'
    throw new WebError(
      `Tavily Extract API has no API key for "${ref}"; store it through the credentials service,`
      + ' add it to the project .env file, export it in the launching environment, or set a'
      + ' literal "apiKey" in the web-fetch-tavily config',
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  }
}

/**
 * Map one Extract API response to the seam's normalized fetch result. A
 * per-URL failure appears inside a 200 response as `failed_results`, so it is
 * reported as a structured `WebError`. Tavily exposes no upstream HTTP status;
 * a successful extraction is reported as 200 and the body as `text`.
 *
 * @param response - the parsed response body.
 * @param requestedUrl - the URL this provider sent.
 * @param maxContentChars - content cap applied before returning.
 * @returns the extraction result, with `truncated` set when the cap applied.
 * @throws {@link WebError} when no usable result is present.
 */
export function mapTavilyExtractResponse(
  response: TavilyExtractResponse,
  requestedUrl: string,
  maxContentChars: number,
): WebFetchResult {
  // Extraction-side failures stay fallbackable: Tavily's crawler and a direct
  // HTTP fetch fail on different page shapes, so the configured fallback
  // provider must still get its chance (tavily → http chain).
  if (!Array.isArray(response.results)) {
    throw new WebError('Tavily Extract API response has no results array', 'WEB_PROVIDER_ERROR')
  }

  const result = response.results.find(item => item?.url === requestedUrl) ?? response.results[0]
  const content = nonEmpty(result?.raw_content)
  if (result === undefined || content === undefined) {
    const failed = Array.isArray(response.failed_results)
      ? response.failed_results.find(item => item?.url === requestedUrl) ?? response.failed_results[0]
      : undefined
    const detail = nonEmpty(failed?.error)
    const reason = detail === undefined ? 'no extracted content was returned' : detail
    throw new WebError(`Tavily Extract API could not fetch ${requestedUrl}: ${reason}`, 'WEB_PROVIDER_ERROR')
  }

  const truncated = content.length > maxContentChars
  return {
    url: nonEmpty(result.url) ?? requestedUrl,
    statusCode: 200,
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
  if (input.length > TAVILY_FETCH_MAX_URL_LENGTH) {
    throw new WebError(
      `URL exceeds the maximum length of ${TAVILY_FETCH_MAX_URL_LENGTH}`,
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

type TavilyFetchAttempt =
  | { kind: 'ok'; parsed: TavilyExtractResponse }
  | { kind: 'http'; status: number; detail: string | undefined; retryAfter: number | undefined }

async function requestExtract(
  fetchImpl: TavilyFetchFetch,
  endpoint: string,
  payload: string,
  apiKey: string,
  callerSignal: AbortSignal | undefined,
): Promise<TavilyFetchAttempt> {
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
    let parsed: TavilyExtractResponse
    try {
      parsed = await response.json() as TavilyExtractResponse
    } catch (error: unknown) {
      if (callerSignal?.aborted === true) throw error
      throw endpointError(
        endpoint,
        'Tavily Extract API returned an unprocessable response body',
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
      throw new WebError('Tavily fetch aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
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
  let message = `Tavily Extract API error (HTTP ${status})`
  if (detail !== undefined) message += `: ${detail}`
  if (status === 400 || status === 422) {
    message += '\n\nThe request was rejected as invalid. Check the URL and extraction settings.'
  } else if (status === 401) {
    message += '\n\nThe Tavily API key was rejected. Check TAVILY_API_KEY or the web-fetch-tavily apiKey setting.'
  } else if (status === 413) {
    message += '\n\nThe request body was too large. Fetch a more specific URL.'
  } else if (status === 429) {
    message += '\n\nThe Tavily Extract API rate limit was exceeded. Reduce concurrent fetches or retry later.'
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
    + ' web-fetch-tavily baseURL and the Tavily API key. Only the user should'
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
      `Tavily Extract API request timed out after ${timedOut.timeoutMs}ms`,
      'WEB_FETCH_TIMEOUT',
      { cause: timedOut },
    )
  }
  if (callerSignal?.aborted === true) {
    return new WebError('Tavily fetch aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
  }
  if (deadlineSignal.aborted) {
    return new WebError('Tavily fetch aborted', 'WEB_ABORTED', { cause: deadlineSignal.reason })
  }
  if (fallback instanceof DOMException && fallback.name === 'AbortError') {
    return new WebError('Tavily fetch aborted', 'WEB_ABORTED', { cause: fallback })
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
  sleep: TavilyFetchSleep,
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
