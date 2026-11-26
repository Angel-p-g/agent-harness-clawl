/**
 * Direct DeepSeek Search API provider for `ctx.web`. One search is one plain
 * JSON request; no model turn is involved. The provider maps ranked results to
 * the seam's normalized source shape, owns credential resolution, retries
 * retryable failures within one deadline, and leaves presentation to
 * `@dsh-mini/tool-web`.
 * @module @dsh-mini/web-search-deepseek-api/provider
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
  DeepSeekErrorResponse,
  DeepSeekSearchRequest,
  DeepSeekSearchResponse,
} from './types.ts'

/** Stable id this provider registers under. */
export const DEEPSEEK_SEARCH_API_PROVIDER_ID = 'deepseek-search-api'

/** Default API root; `/v1/tools/search` is appended. */
export const DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL = 'https://api.deepseek.com'

/** Default total budget for one search, including retries. */
export const DEEPSEEK_SEARCH_API_DEFAULT_TIMEOUT_MS = 30_000

/** Default number of retries after the first attempt. */
export const DEEPSEEK_SEARCH_API_DEFAULT_MAX_RETRIES = 2

/** API default when the caller does not bound the result count. */
const DEFAULT_COUNT = 10

/** API maximum for `count`. */
const MAX_COUNT = 50

/** Search endpoint appended to the configured API root. */
const SEARCH_PATH = '/v1/tools/search'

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
export type DeepSeekSearchApiFetch = (endpoint: string, init: RequestInit) => Promise<Response>

/** Delay hook used by tests to avoid real backoff waits. */
export type DeepSeekSearchApiSleep = (ms: number, signal: AbortSignal) => Promise<void>

/** Resolved provider options (the plugin supplies credential and constant defaults). */
export interface DeepSeekSearchApiProviderOptions {
  /** Literal DeepSeek API key; when present it wins over {@link resolveApiKey}. */
  apiKey?: string
  /** Resolve the current DeepSeek API key for one search operation. */
  resolveApiKey?: () => Promise<string | undefined>
  /** Credential reference named by missing-credential diagnostics. */
  apiKeyEnv?: CredentialRef
  /** API root; `/v1/tools/search` is appended. */
  baseURL: string
  /** Total budget for one search, including credential resolution and retries. */
  timeoutMs: number
  /** Number of retries after the first attempt. */
  maxRetries: number
  /** HTTP client override for tests; defaults to the process `fetch`. */
  fetch?: DeepSeekSearchApiFetch
  /** Delay hook for tests; defaults to a signal-aware timer. */
  sleep?: DeepSeekSearchApiSleep
}

/**
 * The DeepSeek Search API provider. Redirects fail instead of forwarding the
 * API key to another origin.
 */
export class DeepSeekSearchApiProvider implements WebSearchProvider {
  readonly id = DEEPSEEK_SEARCH_API_PROVIDER_ID
  readonly title = 'DeepSeek Search API'
  /** Picker description: what this provider suits and what it costs or cannot do. */
  readonly description: NonNullable<WebSearchProvider['description']> = {
    en: 'Calls the DeepSeek Search API directly: ranked web results without a model turn. Billed per successful request and requires a DeepSeek API key.',
    zh: '直接调用 DeepSeek Search API，返回排序后的网页结果，不产生模型调用。按成功请求计费，需要 DeepSeek API Key。',
    ja: 'DeepSeek Search API を直接呼び出し、モデル呼び出しなしで順位付けされた Web 結果を返します。成功したリクエストごとに課金され、DeepSeek API キーが必要です。',
    es: 'Llama directamente a la API de búsqueda de DeepSeek: resultados web clasificados sin una llamada al modelo. Se factura por solicitud exitosa y requiere una clave de API de DeepSeek.',
    fr: "Appelle directement l'API de recherche DeepSeek : des résultats web classés sans appel au modèle. Facturé par requête réussie et nécessite une clé API DeepSeek.",
    de: 'Ruft die DeepSeek Search API direkt auf: sortierte Web-Ergebnisse ohne Modellaufruf. Wird pro erfolgreicher Anfrage abgerechnet und erfordert einen DeepSeek-API-Schlüssel.',
    ru: 'Напрямую вызывает DeepSeek Search API: ранжированные веб-результаты без вызова модели. Оплата за каждый успешный запрос, требуется ключ API DeepSeek.',
    pt: 'Chama diretamente a API de pesquisa da DeepSeek: resultados web classificados sem uma chamada ao modelo. Cobrado por solicitação bem-sucedida e requer uma chave de API da DeepSeek.',
  }

  /**
   * @param resolveOptions - options for the next operation, snapshotted at its
   * entry so one search never mixes two settings sections.
   */
  constructor(private readonly resolveOptions: () => DeepSeekSearchApiProviderOptions) {}

  available(): boolean {
    const options = this.resolveOptions()
    return ((options.apiKey?.length ?? 0) > 0 || options.resolveApiKey !== undefined)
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

    const body: DeepSeekSearchRequest = {
      query: request.query,
      count: countFor(request.maxResults),
      need_content: false,
    }
    const payload = JSON.stringify(body)
    const fetchImpl = options.fetch ?? fetch
    const sleep = options.sleep ?? sleepUntil
    const attempts = options.maxRetries + 1

    for (let attempt = 0; attempt < attempts; attempt++) {
      throwIfAborted(d.signal, signal)

      let response: Response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': USER_AGENT,
          },
          body: payload,
          signal: d.signal,
        })
      } catch (error: unknown) {
        const aborted = abortError(d.signal, signal, error)
        if (aborted !== undefined) throw aborted
        if (attempt + 1 < attempts) {
          await waitBeforeRetry(sleep, backoffMs(attempt), d.signal, signal)
          continue
        }
        throw endpointError(endpoint, `DeepSeek Search API request failed: ${String(error)}`, error)
      }

      if (response.ok) {
        try {
          const parsed = await response.json() as DeepSeekSearchResponse
          return mapDeepSeekSearchResponse(parsed)
        } catch (error: unknown) {
          const aborted = abortError(d.signal, signal, error)
          if (aborted !== undefined) throw aborted
          if (error instanceof WebError) throw error
          throw endpointError(
            endpoint,
            'DeepSeek Search API returned an unprocessable response body',
            error,
          )
        }
      }

      const status = response.status
      const detail = await readErrorDetail(response, d.signal, signal)
      if (isRetryableStatus(status) && attempt + 1 < attempts) {
        await waitBeforeRetry(sleep, retryAfterMs(response) ?? backoffMs(attempt), d.signal, signal)
        continue
      }
      throw httpError(status, detail, endpoint)
    }

    // The final iteration always returns or throws; this keeps the function's
    // return type explicit if the loop bounds ever change.
    throw endpointError(endpoint, 'DeepSeek Search API request failed')
  }

  /**
   * Resolve one operation's API key. A literal key wins; otherwise the
   * injected resolver reads the credentials service or launch environment.
   */
  private async apiKey(
    options: DeepSeekSearchApiProviderOptions,
    deadlineSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
  ): Promise<string> {
    throwIfAborted(deadlineSignal, callerSignal)
    if (options.apiKey !== undefined && options.apiKey.length > 0) return options.apiKey

    const resolver = options.resolveApiKey
    if (resolver !== undefined) {
      let resolved: string | undefined
      try {
        resolved = await abortable(resolver(), deadlineSignal)
      } catch (error: unknown) {
        const aborted = abortError(deadlineSignal, callerSignal, error)
        if (aborted !== undefined) throw aborted
        throw new WebError(
          `DeepSeek Search API credential resolution failed: ${String(error)}`,
          'WEB_PROVIDER_ERROR',
          { cause: error },
        )
      }
      if (resolved !== undefined && resolved.length > 0) return resolved
    }

    const ref = options.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
    throw new WebError(
      `DeepSeek Search API has no API key for "${ref}"; store it through the credentials service,`
      + ' export it in the launching environment, or set a literal "apiKey" in the'
      + ' web-search-deepseek-api config',
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  }
}

/**
 * Map one Search API response to the seam's normalized result. Empty results
 * are a successful outcome. Vendor-only ranking fields are intentionally
 * dropped because no consumer uses them.
 *
 * @param response - the parsed response body.
 * @returns normalized sources in API order, deduplicated by URL.
 * @throws {@link WebError} when `results` is not an array.
 */
export function mapDeepSeekSearchResponse(response: DeepSeekSearchResponse): WebSearchResult {
  if (!Array.isArray(response.results)) {
    throw new WebError(
      'DeepSeek Search API response has no results array',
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
    const snippet = nonEmpty(item.snippet)
    const summary = nonEmpty(item.summary)
    const publishedAt = nonEmpty(item.date)
    sources.push({
      url,
      ...title !== undefined ? { title } : {},
      ...snippet !== undefined ? { snippet } : {},
      ...summary !== undefined ? { summary } : {},
      ...publishedAt !== undefined ? { publishedAt } : {},
    })
  }
  return { sources, truncated: false }
}

/** Clamp a caller's result bound to the API's `count` range. */
function countFor(maxResults: number | undefined): number {
  if (maxResults === undefined || !Number.isFinite(maxResults)) return DEFAULT_COUNT
  return Math.min(MAX_COUNT, Math.max(1, Math.trunc(maxResults)))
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

/** Read the API's OpenAI-compatible error message, if the body carries one. */
async function readErrorDetail(
  response: Response,
  deadlineSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    const parsed = await response.json() as DeepSeekErrorResponse
    const error = parsed.error
    const detail = typeof error === 'string' ? error : error?.message
    if (typeof detail !== 'string' || detail.length === 0) return undefined
    return detail.length > MAX_ERROR_DETAIL_CHARS
      ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
      : detail
  } catch (error: unknown) {
    const aborted = abortError(deadlineSignal, callerSignal, error)
    if (aborted !== undefined) throw aborted
    return undefined
  }
}

/** Build the model-facing error for one non-2xx response. */
function httpError(status: number, detail: string | undefined, endpoint: string): WebError {
  let message = `DeepSeek Search API error (HTTP ${status})`
  if (detail !== undefined) message += `: ${detail}`
  if (status === 400) {
    message += '\n\nCheck that the query is 1–128 characters and the requested result count is between 1 and 50.'
  } else if (status === 401) {
    message += '\n\nThe DeepSeek API key was rejected. Check DEEPSEEK_API_KEY or the web-search-deepseek-api apiKey setting.'
  } else if (status === 402) {
    message += '\n\nThe DeepSeek account has insufficient balance. Recharge the account and retry.'
  } else if (status === 413) {
    message += '\n\nThe request body was too large. Shorten the query and retry.'
  } else if (status === 429) {
    message += '\n\nThe DeepSeek Search API rate limit was exceeded. Reduce concurrent searches or retry later.'
  }
  message += `\n\nThe request used endpoint ${JSON.stringify(endpoint)}. Only the user should choose or change the endpoint.`
  return new WebError(message, 'WEB_PROVIDER_ERROR', {
    // Another backend would reject the same malformed or oversized request.
    fallbackable: status !== 400 && status !== 413,
  })
}

/** Add endpoint recovery instructions to failures after dispatch begins. */
function endpointError(endpoint: string, message: string, cause?: unknown): WebError {
  return new WebError(
    `${message}\n\nThe request used endpoint ${JSON.stringify(endpoint)}. Check the`
    + ' web-search-deepseek-api baseURL and the DeepSeek API key. Only the user should'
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
      `DeepSeek Search API request timed out after ${timedOut.timeoutMs}ms`,
      'WEB_PROVIDER_ERROR',
      { cause: timedOut },
    )
  }
  if (callerSignal?.aborted === true) {
    return new WebError('DeepSeek search aborted', 'WEB_ABORTED', { cause: callerSignal.reason })
  }
  if (deadlineSignal.aborted) {
    return new WebError('DeepSeek search aborted', 'WEB_ABORTED', { cause: deadlineSignal.reason })
  }
  if (fallback instanceof DOMException && fallback.name === 'AbortError') {
    return new WebError('DeepSeek search aborted', 'WEB_ABORTED', { cause: fallback })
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
  sleep: DeepSeekSearchApiSleep,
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
