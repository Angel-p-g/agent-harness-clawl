/** Doubao Seed transport with one cancellable lifecycle per model request. */

import { appendFileSync } from 'node:fs'
import { attributionHeaders, LlmAdapter, LlmError } from '@dsh-mini/llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@dsh-mini/llm'
import { retryDelayMs, retryEligible, retrySleep } from '@dsh-mini/llm'
import { idleWatchdog, timeoutOf } from '@dsh-mini/timeout'
import { modelInfo } from './model-info.ts'
import { PROVIDER_NAME } from './defaults.ts'
import { serialize } from './serialize.ts'
import { parseSse, providerError, completionEvents } from './sse.ts'
import { translate } from './translate.ts'
import type { SeedAdapterOptions, SeedConnectionOptions } from './types.ts'

const IDLE_CODE = 'SEED_STREAM_IDLE'

/**
 * Append one JSON line to DSH_DIAG_FILE when set, else no-op. The bench workdir
 * survives a runner-side kill (the trace file does not), so per-attempt records
 * are the only way to tell a hung transport from a rejected one afterwards.
 */
function diag(event: Record<string, unknown>): void {
  const file = process.env.DSH_DIAG_FILE
  if (file === undefined || file.length === 0) return
  try {
    appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`)
  } catch {
    // Diagnostics must never break the request path.
  }
}

/** Whether a proxy env var is present; values are never logged (may embed credentials). */
function proxyEnvPresent(): Record<string, boolean> {
  return {
    httpProxy: (process.env.HTTP_PROXY ?? process.env.http_proxy ?? '').trim() !== '',
    httpsProxy: (process.env.HTTPS_PROXY ?? process.env.https_proxy ?? '').trim() !== '',
    allProxy: (process.env.ALL_PROXY ?? process.env.all_proxy ?? '').trim() !== '',
    noProxy: (process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim() !== '',
  }
}

/** Resolve the chat-completions URL without duplicating an explicit endpoint. */
function endpoint(baseURL: string): string {
  const base = baseURL.replace(/\/+$/u, '')
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
}

/** OpenAI-compatible Chat Completions adapter for Volcengine Ark. */
export class SeedAdapter extends LlmAdapter {
  constructor(private readonly dependencies: SeedAdapterOptions) {
    super()
  }

  override providerInfo(provider: string) {
    return { id: provider, name: this.label() }
  }

  private label(): string {
    return this.dependencies.providerName ?? PROVIDER_NAME
  }

  override providerRetryPolicy(_provider: string) {
    return this.dependencies.options().retryPolicy
  }

  override async resolveModel(provider: string, model: string) {
    return modelInfo(this.dependencies.options(), provider, model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    signal?.throwIfAborted()
    const connection = this.dependencies.options()
    return {
      model: modelInfo(connection, provider, model),
      stream: options => this.generate(options, connection),
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.generate(options, this.dependencies.options())
  }

  private async * generate(
    options: GenerateOptions<string>,
    connection: SeedConnectionOptions,
  ): AsyncGenerator<StreamChunk> {
    const consumer = new AbortController()
    const signal = options.signal === undefined ? consumer.signal : AbortSignal.any([consumer.signal, options.signal])
    using watchdog = idleWatchdog(signal, connection.streamIdleTimeoutMs, IDLE_CODE)
    const policy = connection.retryPolicy
    let yielded = false
    diag({ event: 'llm-start', baseURL: connection.baseURL, proxyEnv: proxyEnvPresent() })
    try {
      for (let attempt = 1; ; attempt += 1) {
        const startedAt = Date.now()
        const iterator = this.request(options, connection, watchdog.signal, () => { watchdog.pulse() })
        try {
          while (true) {
            const next = await watchdog.next(iterator)
            if (next.done) {
              diag({ event: 'llm-attempt-ok', attempt, ms: Date.now() - startedAt })
              return
            }
            yielded = true
            yield next.value
          }
        } catch (error) {
          diag({
            event: 'llm-attempt-error',
            attempt,
            code: error instanceof LlmError ? error.code : 'RAW',
            message: (error instanceof Error ? error.message : String(error)).slice(0, 200),
            ms: Date.now() - startedAt,
          })
          if (timeoutOf(watchdog.signal, IDLE_CODE) !== undefined) {
            throw new LlmError(`${this.label()} stream idle timeout`, 'TIMEOUT', { cause: error })
          }
          if (options.signal?.aborted) throw new LlmError(`${this.label()} request aborted`, 'ABORTED', { cause: error })
          if (yielded || !retryEligible(policy, error, attempt)) throw this.transportError(error)
          const retryAfter = error instanceof LlmError ? error.failure.providerRetryAfterMs : undefined
          await retrySleep(retryDelayMs(policy, retryAfter, attempt), signal)
          if (signal.aborted) throw new LlmError(`${this.label()} request aborted`, 'ABORTED', { cause: error })
        } finally {
          // A retried attempt's iterator already unwound with its error; the
          // drain covers the watchdog-abandoned case, which must not be awaited.
          /* v8 ignore next -- the detached drain only rejects while unwinding an abandoned request. */
          void iterator.return(undefined).catch(() => {})
        }
      }
    } finally {
      consumer.abort()
    }
  }

  /** Wrap a raw stream fault as TRANSPORT, passing provider errors through. */
  private transportError(error: unknown): LlmError {
    if (error instanceof LlmError) return error
    const causeMessage = error instanceof Error && error.message !== '' ? error.message : String(error)
    return new LlmError(`${this.label()} transport failed: ${causeMessage}`, 'TRANSPORT', { cause: error })
  }

  private async * request(
    options: GenerateOptions<string>,
    connection: SeedConnectionOptions,
    signal: AbortSignal,
    activity: () => void,
  ): AsyncGenerator<StreamChunk> {
    signal.throwIfAborted()
    const apiKey = await this.dependencies.resolveApiKey()
    signal.throwIfAborted()
    const body = serialize(options, connection)
    const response = await fetch(endpoint(connection.baseURL), {
      method: 'POST',
      signal,
      body: JSON.stringify(body),
      redirect: 'error',
      headers: {
        ...attributionHeaders(),
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${apiKey}`,
      },
    })
    if (!response.ok) {
      const text = await response.text()
      let raw: unknown
      try { raw = JSON.parse(text) } catch (_nonJsonGatewayError) {
        // HTTP status is authoritative when a gateway does not return JSON.
      }
      const failure = providerError(raw, response.status, response.headers, this.label())
      throw new LlmError(failure.message, failure.code, { ...failure.failure, cause: new Error(text) })
    }
    if (response.body === null) throw new LlmError(`${this.label()} returned no response body`, 'EMPTY_RESPONSE')
    const label = this.label()
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!contentType.includes('text/event-stream')) {
      yield* translate(completionEvents(await response.json(), label), label)
      return
    }
    yield* translate(parseSse(response.body, activity, label), label)
  }
}
