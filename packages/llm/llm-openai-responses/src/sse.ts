/** SSE framing and HTTP/in-band error normalization for OpenAI Responses. */

import { EventSourceParserStream } from 'eventsource-parser/stream'
import { isContextWindowExceededError, isQuotaExceededError, LlmError, ProviderRequestId } from '@dsh-mini/llm'

/** End-of-stream sentinel carried by tolerant gateways. */
export const DONE: unique symbol = Symbol('openai-responses-done')

/** One decoded provider event or the terminal sentinel. */
export type ResponsesEvent = Record<string, unknown> | typeof DONE

/** Reject malformed JSON objects at provider reads.
 * @param value - untrusted decoded JSON.
 * @param label - provider display name used in diagnostics.
 * @returns the validated object.
 */
export function object(value: unknown, label = 'OpenAI Responses'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LlmError(`${label} expected a JSON object`, 'MALFORMED_RESPONSE')
  }
  return value as Record<string, unknown>
}

/** Normalize HTTP and in-band errors into provider-neutral failures. */
export function providerError(
  raw: unknown,
  status: number | undefined,
  headers?: Headers,
  label = 'OpenAI Responses',
): LlmError {
  const envelope = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const nested = typeof envelope.error === 'object' && envelope.error !== null
    ? envelope.error as Record<string, unknown>
    : envelope
  const message = typeof nested.message === 'string'
    ? nested.message
    : `${label} request failed (${status ?? 'stream error'})`
  const type = typeof nested.type === 'string' ? nested.type : ''
  const codeText = typeof nested.code === 'string' ? nested.code : ''
  const detail = `${type} ${codeText} ${message}`
  let code: string
  if (status === 401 || status === 403 || ['authentication_error', 'permission_error'].includes(type)) code = 'AUTH'
  else if (isQuotaExceededError(detail) || status === 402) code = 'QUOTA'
  else if (status === 429 || type === 'rate_limit_error' || type === 'usage_limit_reached') code = 'RATE_LIMIT'
  else if (isContextWindowExceededError(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (status === 400 || status === 413 || status === 422 || type === 'invalid_request_error') code = 'INVALID_REQUEST'
  else if ((status !== undefined && status >= 500) || ['api_error', 'overloaded_error', 'server_error'].includes(type)) code = 'SERVER'
  else code = status === undefined ? 'SERVER' : `HTTP_${status}`
  const retry = headers?.get('retry-after')
  const delay = retry == null ? NaN : /^\d+(?:\.\d+)?$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
  const id = headers?.get('x-request-id')
  return new LlmError(message, code, {
    ...status === undefined ? {} : { status },
    ...id ? { requestId: ProviderRequestId(id) } : {},
    ...Number.isFinite(delay) && delay > 0 ? { providerRetryAfterMs: delay } : {},
  })
}

/**
 * Decode complete SSE frames; comments keep the idle watchdog alive.
 * @param body - provider response bytes.
 * @param activity - pulse the idle watchdog for events and heartbeat comments.
 * @param label - provider display name used in diagnostics.
 * @returns decoded JSON events followed by {@link DONE}.
 */
export async function* parseSse(
  body: ReadableStream<BufferSource>,
  activity: () => void,
  label = 'OpenAI Responses',
): AsyncGenerator<ResponsesEvent> {
  const events = body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ onComment: activity }))
  for await (const frame of events) {
    activity()
    const data = frame.data.trim()
    if (data === '[DONE]') {
      yield DONE
      return
    }
    let raw: unknown
    try { raw = JSON.parse(data) } catch (_invalidSseJson) {
      throw new LlmError(`${label} SSE contains invalid JSON`, 'MALFORMED_RESPONSE')
    }
    const event = object(raw, label)
    if (event.type === 'error' || event.error !== undefined && event.error !== null) {
      throw providerError(event, undefined, undefined, label)
    }
    yield event
  }
}
