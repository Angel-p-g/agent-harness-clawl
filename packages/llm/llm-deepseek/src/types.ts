/** Model catalog and request-local dependencies for DeepSeek Messages. */
import type { SystemPromptUpdate, ToolUpdate, ResolvedRetryPolicy } from '@dsh-mini/llm'
import type { AnonymousUserId } from '@dsh-mini/anonymous-user-id'

/** One optional model entry advertised by the direct-fetch adapter. */
export interface DeepSeekCatalogModel {
  /** Wire model id accepted by the configured endpoint. */
  id: string
  /** Selector label; defaults to {@link id}. */
  name?: string
  /** Optional selector detail for deployments with similar model variants. */
  description?: string
  /** Known combined request/response context capacity; omitted when deployment metadata is unavailable. */
  contextWindow?: number
  /** Per-request output cap for this model; omission falls back to the profile's {@link DeepSeekConnectionOptions.maxTokens}. */
  maxTokens?: number
  /**
   * `'in-history'` declares that the endpoint reads the latest `system`
   * message at any position of the conversation as the complete effective
   * system prompt; omission means only a leading system message is read.
   */
  systemPromptUpdate?: SystemPromptUpdate
  /**
   * `'addition-only'` declares that the endpoint activates a `defer_loading`
   * tool from a later `tool_addition` block; `'in-history'` additionally
   * reads removal notices in conversation order. Omission declares the
   * complete tool list on every request.
   */
  toolUpdate?: ToolUpdate
}

/**
 * Validated connection facts for one operation. The plugin's
 * `resolveAdapterOptions` is the one explicit resolve step producing this
 * shape; the adapter trusts it and re-reads it per operation, which is what
 * makes a configuration change reach the next request without re-registration.
 */
export interface DeepSeekConnectionOptions {
  /** Messages API root; custom paths remain unchanged. */
  baseURL: string
  /** Request defaults applied to every call (thinking mode, effort). */
  defaults: RequestDefaults
  /** Default per-request output cap; explicit request values win. */
  maxTokens: number
  /** Positive context capacity used when the selected model has no exact value. */
  defaultContextWindow: number
  /** Advisory models exposed to discovery consumers; requests remain unrestricted. */
  models: readonly DeepSeekCatalogModel[]
  /** Maximum provider idle time while one stream read is outstanding. */
  streamIdleTimeoutMs: number
  /** Provider-owned model-request retry policy, already resolved. */
  retryPolicy: ResolvedRetryPolicy
}

/** Authentication captured by the provider for one request. */
export interface DeepSeekRequestAuth {
  /** Credential headers sent unchanged to the resolved endpoint. */
  headers: Readonly<Record<string, string>>
  /** Classify a failure using the captured credential; callback failure preserves the original error. */
  onRequestError?: (error: unknown) => Promise<unknown>
}

/** Constructor options for {@link DeepSeekAdapter}: the operation-local resolution hooks the plugin owns. */
export interface DeepSeekAdapterOptions<Connection extends DeepSeekConnectionOptions = DeepSeekConnectionOptions> {
  /** Report unusable native Messages replay metadata without exposing content or signatures. */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
  /** Provider label for selectors; omission uses the protocol family name. */
  providerName?: string
  /** Current validated connection facts; called once per operation. */
  options: () => Connection
  /**
   * Resolve the connection for one exact-model lookup or prepared call, for
   * example after a provider-owned catalog load; must settle promptly after
   * `signal` aborts. Omission uses {@link options}.
   */
  connect?: (signal?: AbortSignal) => Promise<Connection>
  /** Refuse a model before any network I/O by throwing an `LlmError`; omission admits every model. */
  admit?: (connection: Connection, model: string) => void
  /** Resolve authentication from this request's connection snapshot; never re-read the endpoint. */
  resolveAuth: (connection: Connection) => Promise<DeepSeekRequestAuth>
  /** Resolve the harness-home anonymous id sent to the provider as a stable end-user identifier. */
  resolveUserId: () => AnonymousUserId
}

/** Adapter-level request defaults (from plugin config). */
export interface RequestDefaults {
  thinking?: 'enabled' | 'disabled' | undefined
  reasoningEffort?: 'off' | 'low' | 'high' | 'max' | undefined
}
