/** Plugin configuration and complete request-local resolution for OpenAI Responses. */
import type { Volatile, VolatileSnapshot } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import { resolveRetryPolicy, RetryPolicySchema } from '@dsh-mini/llm'
import type { RetryPolicyConfig } from '@dsh-mini/llm'
import type { LaunchEnvironmentSnapshot } from '@dsh-mini/launch-environment'
import { MAX_TIMER_DELAY_MS } from '@dsh-mini/timeout'
import {
  BASE_URL_ENV,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  PROVIDER_NAME,
} from './defaults.ts'
import { DEFAULT_MODELS } from './models.ts'
import type { ResponsesCatalogModel, ResponsesConnectionOptions } from './types.ts'

/** Plugin configuration. */
export interface Config {
  /** Provider route this plugin owns; fixed for the plugin lifetime. */
  provider: string
  /** Human-readable provider label used by selectors and error text. */
  providerName: string
  /** Literal API key; prefer {@link apiKeyEnv} so no secret enters configuration files. */
  apiKey: Volatile<string | undefined>
  /** Credential reference resolved for each request; defaults to `OPENAI_API_KEY`. */
  apiKeyEnv: Volatile<string>
  /** Endpoint base; falls back to $OPENAI_BASE_URL from a trusted layer, then the public API. */
  baseURL: Volatile<string | undefined>
  /** Reasoning effort applied when the caller selects none; omission keeps the provider default. */
  reasoningEffort: Volatile<'off' | 'low' | 'medium' | 'high' | undefined>
  /** Default per-request output cap. */
  maxTokens: Volatile<number>
  /** Context capacity used when the selected model has no exact value. */
  defaultContextWindow: Volatile<number>
  /** Advisory models shown by discovery consumers. */
  models: Volatile<ResponsesCatalogModel[]>
  /** Maximum provider idle time while one stream read is outstanding. */
  streamIdleTimeoutMs: Volatile<number>
  /** Provider-owned model-request retry policy. */
  retryPolicy: Volatile<RetryPolicyConfig | undefined>
}

const catalogModel: z<ResponsesCatalogModel> = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
})

export const Config = z.object({
  provider: z.string().default(DEFAULT_PROVIDER_ID),
  providerName: z.string().default(PROVIDER_NAME),
  apiKey: z.string().role('secret').volatile(),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV).volatile(),
  baseURL: z.string().volatile(),
  reasoningEffort: z.union(['off', 'low', 'medium', 'high'] as const).volatile(),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_TOKENS).volatile(),
  defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW).volatile(),
  models: z.array(catalogModel).default(DEFAULT_MODELS).volatile(),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS).volatile(),
  retryPolicy: RetryPolicySchema.volatile(),
})

/** Plain values accepted by the resolver, with defaults left unapplied. */
export interface PlainOptions {
  baseURL?: string
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high'
  maxTokens?: number
  defaultContextWindow?: number
  models?: readonly ResponsesCatalogModel[]
  streamIdleTimeoutMs?: number
  retryPolicy?: RetryPolicyConfig | VolatileSnapshot<RetryPolicyConfig>
}

/** Copy a volatile retry snapshot into the mutable shape the resolver validates. */
function detachRetryPolicy(policy: RetryPolicyConfig | VolatileSnapshot<RetryPolicyConfig>): RetryPolicyConfig {
  if (policy.mode === 'always') {
    return { mode: 'always', ...policy.backoff === undefined ? {} : { backoff: { ...policy.backoff } } }
  }
  return {
    mode: 'normal',
    ...policy.maxRetries === undefined ? {} : { maxRetries: policy.maxRetries },
    ...policy.retryableCodes === undefined ? {} : { retryableCodes: [...policy.retryableCodes] },
    ...policy.backoff === undefined ? {} : { backoff: { ...policy.backoff } },
  }
}

/** Resolve, validate, and detach the advisory model catalog. */
function resolveModels(models: readonly ResponsesCatalogModel[] | undefined): ResponsesCatalogModel[] {
  const seen = new Set<string>()
  return (models ?? DEFAULT_MODELS).map((model) => {
    if (model.id.length === 0) throw new Error('llm-openai-responses: catalog model ids must be non-empty')
    if (model.name !== undefined && model.name.length === 0) {
      throw new Error(`llm-openai-responses: catalog model "${model.id}" has an empty name`)
    }
    if (model.contextWindow !== undefined
      && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new Error(`llm-openai-responses: catalog model "${model.id}" contextWindow must be a positive integer`)
    }
    if (model.maxTokens !== undefined
      && (!Number.isInteger(model.maxTokens) || model.maxTokens <= 0)) {
      throw new Error(`llm-openai-responses: catalog model "${model.id}" maxTokens must be a positive integer`)
    }
    if (seen.has(model.id)) throw new Error(`llm-openai-responses: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.description === undefined ? {} : { description: model.description },
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    }
  })
}

/**
 * The one explicit resolve step from raw config to validated protocol
 * settings. Programmatic construction may bypass Schemastery normalization, so
 * every default and bound is re-judged here.
 * @param config - raw plugin config or resolved settings snapshot.
 * @param environment - this run's environment layers, or `undefined` outside the product CLI.
 * @returns validated protocol settings.
 */
export function resolveAdapterOptions(
  config: PlainOptions,
  environment?: LaunchEnvironmentSnapshot,
): ResponsesConnectionOptions {
  const effort: string | undefined = config.reasoningEffort
  if (effort !== undefined && !['off', 'low', 'medium', 'high'].includes(effort)) {
    throw new Error('llm-openai-responses: reasoningEffort must be "off", "low", "medium", or "high"')
  }
  if (config.defaultContextWindow !== undefined
    && (!Number.isInteger(config.defaultContextWindow) || config.defaultContextWindow <= 0)) {
    throw new Error('llm-openai-responses: defaultContextWindow must be a positive integer')
  }
  if (config.maxTokens !== undefined
    && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) {
    throw new Error('llm-openai-responses: maxTokens must be a positive safe integer')
  }
  const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (!Number.isFinite(streamIdleTimeoutMs)
    || streamIdleTimeoutMs <= 0
    || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `llm-openai-responses: streamIdleTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  const baseURL = config.baseURL ?? environment?.get(BASE_URL_ENV)?.value ?? DEFAULT_BASE_URL
  const parsed = new URL(baseURL)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('llm-openai-responses: baseURL must be an HTTP(S) root without credentials, query, or fragment')
  }
  return {
    baseURL,
    reasoningEffort: effort as ResponsesConnectionOptions['reasoningEffort'],
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    defaultContextWindow: config.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    models: resolveModels(config.models),
    streamIdleTimeoutMs,
    retryPolicy: resolveRetryPolicy(
      config.retryPolicy === undefined ? undefined : detachRetryPolicy(config.retryPolicy),
      'llm-openai-responses: retryPolicy',
    ),
  }
}
