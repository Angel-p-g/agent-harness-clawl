/** Direct Messages transport with one cancellable lifecycle per model request. */

import { attributionHeaders, LlmAdapter, LlmError } from '@dsh-mini/llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@dsh-mini/llm'
import { retryDelayMs, retryEligible, retrySleep } from '@dsh-mini/llm'
import { idleWatchdog, timeoutOf } from '@dsh-mini/timeout'
import { modelInfo } from './model-info.ts'
import type { DeepSeekAdapterOptions, DeepSeekConnectionOptions as Connection } from './types.ts'
import { MESSAGES_TOOL_CHANGES_BETA, messagesApiRoot } from './messages-api.ts'
import { serialize } from './serialize.ts'
import { parseSse } from './sse.ts'
import { translate } from './translate.ts'
import { providerError } from './transport.ts'

/** DeepSeek provider using Messages content and native thinking replay. */
export class DeepSeekAdapter<C extends Connection = Connection> extends LlmAdapter {
  constructor(private readonly dependencies: DeepSeekAdapterOptions<C>) {
    super()
  }

  override providerInfo(provider: string) { return { id: provider, name: this.dependencies.providerName ?? 'DeepSeek' } }
  override providerRetryPolicy(_provider: string) { return this.dependencies.options().retryPolicy }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal) {
    return modelInfo(await this.connection(signal), provider, model)
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const connection = await this.connection(signal)
    this.dependencies.admit?.(connection, model)
    return { model: modelInfo(connection, provider, model), stream: options => this.generate(options, connection) }
  }
  stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    const connection = this.dependencies.options()
    this.dependencies.admit?.(connection, options.model)
    return this.generate(options, connection)
  }

  private connection(signal: AbortSignal | undefined): Promise<C> {
    return this.dependencies.connect?.(signal) ?? Promise.resolve(this.dependencies.options())
  }

  private async * generate(options: GenerateOptions<string>, connection: C): AsyncGenerator<StreamChunk> {
    const consumer = new AbortController()
    const signal = options.signal === undefined ? consumer.signal : AbortSignal.any([consumer.signal, options.signal])
    using watchdog = idleWatchdog(signal, connection.streamIdleTimeoutMs, 'MESSAGES_IDLE')
    const policy = connection.retryPolicy
    let yielded = false
    try {
      for (let attempt = 1; ; attempt += 1) {
        const iterator = this.request(options, connection, watchdog.signal, () => { watchdog.pulse() })
        try {
          while (true) {
            const next = await watchdog.next(iterator)
            if (next.done) return
            yielded = true
            yield next.value
          }
        } catch (error) {
          if (timeoutOf(watchdog.signal, 'MESSAGES_IDLE') !== undefined) throw new LlmError('DeepSeek Messages stream idle timeout', 'TIMEOUT', { cause: error })
          if (options.signal?.aborted) throw new LlmError('DeepSeek Messages request aborted', 'ABORTED', { cause: error })
          if (yielded || !retryEligible(policy, error, attempt)) throw this.transportError(error)
          const retryAfter = error instanceof LlmError ? error.failure.providerRetryAfterMs : undefined
          await retrySleep(retryDelayMs(policy, retryAfter, attempt), signal)
          if (signal.aborted) throw new LlmError('DeepSeek Messages request aborted', 'ABORTED', { cause: error })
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
    return new LlmError(`DeepSeek Messages transport failed: ${causeMessage}`, 'TRANSPORT', { cause: error })
  }

  private async * request(
    options: GenerateOptions<string>, connection: C, signal: AbortSignal, activity: () => void,
  ): AsyncGenerator<StreamChunk> {
    signal.throwIfAborted()
    const auth = await this.dependencies.resolveAuth(connection)
    try {
      const body = serialize(options, connection, options.messages, (reason) => {
        this.dependencies.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      })
      const payload = JSON.stringify(body)
      signal.throwIfAborted()
      const betas = body.messages.some(message => message.content.some(block => block.type === 'tool_addition' || block.type === 'tool_removal'))
        ? [MESSAGES_TOOL_CHANGES_BETA]
        : []
      const response = await fetch(`${messagesApiRoot(connection.baseURL)}/messages`, {
        method: 'POST', signal, body: payload, redirect: 'error',
        headers: {
          ...attributionHeaders(),
          'content-type': 'application/json', 'accept': 'text/event-stream',
          ...auth.headers,
          'anthropic-version': '2023-06-01',
          ...betas.length === 0 ? {} : { 'anthropic-beta': betas.join(',') },
          'x-deepseek-harness-user-id': this.dependencies.resolveUserId(),
          ...options.sessionId === undefined ? {} : { 'x-deepseek-harness-session-id': String(options.sessionId) },
          ...options.purpose === 'compaction' ? { 'x-deepseek-harness-compact': '1' } : {},
        },
      })
      if (!response.ok) {
        const text = await response.text()
        let raw: unknown
        try { raw = JSON.parse(text) } catch (_nonJsonGatewayError) {
          // HTTP status is authoritative when a gateway does not return JSON.
        }
        const failure = providerError(raw, response.status, response.headers)
        throw new LlmError(failure.message, failure.code, { ...failure.failure, cause: new Error(text) })
      }
      if (response.body === null) throw new LlmError('DeepSeek Messages returned no response body', 'EMPTY_RESPONSE')
      yield* translate(parseSse(response.body, activity), options.model)
    } catch (error) {
      if (auth.onRequestError !== undefined) {
        let mapped: unknown
        try { mapped = await auth.onRequestError(error) }
        catch (_credentialUpdateFailed) { throw error }
        throw mapped
      }
      throw error
    }
  }
}
