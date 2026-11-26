/** Model catalog and request-local dependencies for Doubao Seed. */
import type { ResolvedRetryPolicy } from '@dsh-mini/llm'

/** One optional model entry advertised by the adapter. */
export interface SeedCatalogModel {
  /** Wire model id or Ark endpoint id accepted by the configured endpoint. */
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
export interface SeedConnectionOptions {
  /** Chat-completions endpoint root; `/chat/completions` is appended. */
  baseURL: string
  /** Thinking policy applied when the caller selects no reasoning effort. */
  thinking: 'enabled' | 'disabled' | 'auto' | undefined
  /** Default per-request output cap; explicit request values win. */
  maxTokens: number
  /** Positive context capacity used when the selected model has no exact value. */
  defaultContextWindow: number
  /** Advisory models exposed to discovery consumers; requests remain unrestricted. */
  models: readonly SeedCatalogModel[]
  /** Maximum provider idle time while one stream read is outstanding. */
  streamIdleTimeoutMs: number
  /** Provider-owned model-request retry policy, already resolved. */
  retryPolicy: ResolvedRetryPolicy
}

/** Constructor options for {@link SeedAdapter}: the operation-local hooks the plugin owns. */
export interface SeedAdapterOptions {
  /** Provider label for selectors; omission uses the protocol family name. */
  providerName?: string
  /** Current validated connection facts; called once per operation. */
  options: () => SeedConnectionOptions
  /** Resolve one request credential; throws an `AUTH` LlmError when none is configured. */
  resolveApiKey: () => Promise<string>
}
