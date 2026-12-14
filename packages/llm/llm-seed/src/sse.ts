/** SSE framing and HTTP/in-band error normalization for Doubao Seed. */

import { EventSourceParserStream } from 'eventsource-parser/stream'
import { isContextWindowExceededError, isQuotaExceededError, LlmError, ProviderRequestId } from '@dsh-mini/llm'

/** End-of-stream sentinel carried by the provider. */
export const DONE: unique symbol = Symbol('doubao-seed-done')

/** One decoded provider event or the terminal sentinel. */
export type SeedEvent = Record<string, unknown> | typeof DONE

/** Reject malformed JSON objects at provider reads.
 * @param value - untrusted decoded JSON.
 * @param label - provider display name used in diagnostics.
 * @returns the validated object.
 */
export function object(value: unknown, label = 'Chat Completions'): Record<string, unknown> {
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
  label = 'Chat Completions',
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
  else if (status === 429 || type === 'rate_limit_error') code = 'RATE_LIMIT'
  else if (isContextWindowExceededError(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (status === 400 || status === 413 || status === 422 || type === 'invalid_request_error') code = 'INVALID_REQUEST'
  else if ((status !== undefined && status >= 500) || ['api_error', 'overloaded_error', 'server_error'].includes(type)) code = 'SERVER'
  else code = status === undefined ? 'SERVER' : `HTTP_${status}`
  const retry = headers?.get('retry-after')
  const delay = retry == null ? NaN : /^\d+(?:\.\d+)?$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
  const id = headers?.get('x-request-id') ?? headers?.get('x-tt-logid')
  return new LlmError(message, code, {
    ...status === undefined ? {} : { status },
    ...id ? { requestId: ProviderRequestId(id) } : {},
    ...Number.isFinite(delay) && delay > 0 ? { providerRetryAfterMs: delay } : {},
  })
}

/**
 * Normalize one non-streaming Chat Completions response into the same event
 * shape as an SSE chunk. Some gateways ignore `stream: true` and return the
 * complete JSON object; the caller still uses one translation path.
 * @param raw - decoded provider response.
 * @param label - provider display name used in diagnostics.
 * @returns one synthetic event carrying the message as a delta plus usage.
 */
export async function* completionEvents(
  raw: unknown,
  label = 'Chat Completions',
): AsyncGenerator<SeedEvent> {
  const response = object(raw, label)
  const choices = response.choices
  if (choices === undefined || choices === null) {
    throw new LlmError(`${label} response has no choices`, 'MALFORMED_RESPONSE')
  }
  if (!Array.isArray(choices)) throw new LlmError(`${label} choices must be an array`, 'MALFORMED_RESPONSE')
  const mapped = choices.map((rawChoice) => {
    const choice = object(rawChoice, label)
    const message = choice.message === undefined || choice.message === null
      ? undefined
      : object(choice.message, label)
    if (message === undefined) return choice
    const delta: Record<string, unknown> = {}
    for (const field of ['role', 'content', 'reasoning_content', 'reasoning'] as const) {
      if (message[field] !== undefined) delta[field] = message[field]
    }
    if (Array.isArray(message.tool_calls)) {
      delta.tool_calls = message.tool_calls.map((rawCall, index) => {
        const call = object(rawCall, label)
        const fn = call.function === undefined || call.function === null
          ? undefined
          : object(call.function, label)
        return {
          index: typeof call.index === 'number' ? call.index : index,
          id: call.id,
          type: call.type ?? 'function',
          function: fn === undefined ? undefined : {
            name: fn.name,
            arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
          },
        }
      })
    }
    return { ...choice, delta }
  })
  yield {
    choices: mapped,
    ...response.usage === undefined ? {} : { usage: response.usage },
  }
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
  label = 'Chat Completions',
): AsyncGenerator<SeedEvent> {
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
    if (frame.event === 'error' || (event.error !== undefined && event.error !== null)) {
      throw providerError(event, undefined, undefined, label)
    }
    yield event
  }
}
