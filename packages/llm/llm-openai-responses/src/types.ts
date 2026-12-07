/** Model catalog and request-local dependencies for OpenAI Responses. */
import type { ResolvedRetryPolicy } from '@dsh-mini/llm'

/** One optional model entry advertised by the adapter. */
export interface ResponsesCatalogModel {
  /** Wire model id accepted by the configured endpoint. */
  id: string
  /** Selector label; defaults to {@link id}. */
  name?: string
  /** Optional selector detail for deployments with similar model variants. */
  description?: string
  /** Known combined request/response context capacity; omitted when deployment metadata is unavailable. */
  contextWindow?: number
  /** Per-request output cap for this model; omission falls back to the connection's maxTokens. */
  maxTokens?: number
}

/**
 * Validated connection facts for one operation. The plugin's
 * `resolveAdapterOptions` is the one explicit resolve step producing this
 * shape; the adapter re-reads it per operation, so a configuration change
 * reaches the next request without re-registration.
 */
export interface ResponsesConnectionOptions {
  /** Responses endpoint root; `/responses` is appended. */
  baseURL: string
  /** Reasoning effort applied when the caller selects none; omission keeps the provider default. */
  reasoningEffort: 'off' | 'low' | 'medium' | 'high' | undefined
  /** Default per-request output cap; explicit request values win. */
  maxTokens: number
  /** Positive context capacity used when the selected model has no exact value. */
  defaultContextWindow: number
  /** Advisory models exposed to discovery consumers; requests remain unrestricted. */
  models: readonly ResponsesCatalogModel[]
  /** Maximum provider idle time while one stream read is outstanding. */
  streamIdleTimeoutMs: number
  /** Provider-owned model-request retry policy, already resolved. */
  retryPolicy: ResolvedRetryPolicy
}

/** Constructor options for {@link ResponsesAdapter}: the operation-local hooks the plugin owns. */
export interface ResponsesAdapterOptions {
  /** Provider label for selectors; omission uses the protocol family name. */
  providerName?: string
  /** Current validated connection facts; called once per operation. */
  options: () => ResponsesConnectionOptions
  /** Resolve one request credential; throws an `AUTH` LlmError when none is configured. */
  resolveApiKey: () => Promise<string>
}
