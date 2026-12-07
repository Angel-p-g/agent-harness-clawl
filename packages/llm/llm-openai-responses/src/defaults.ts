/** Shared OpenAI Responses adapter defaults. */

/** Default maximum idle interval while an adapter stream read is outstanding. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/** Default combined request/response context capacity for Responses models. */
export const DEFAULT_CONTEXT_WINDOW = 400_000
/** Default per-request output-token cap. */
export const DEFAULT_MAX_TOKENS = 32_768
/** OpenAI Responses API root. */
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1'
/** Credential reference read when the plugin config names no literal key. */
export const DEFAULT_API_KEY_ENV = 'OPENAI_API_KEY'
/** Environment variable naming the endpoint, honored only from trusted layers. */
export const BASE_URL_ENV = 'OPENAI_BASE_URL'
/** Provider route owned by one plugin instance unless configured otherwise. */
export const DEFAULT_PROVIDER_ID = 'openai-responses'
/** Human-readable provider label. */
export const PROVIDER_NAME = 'OpenAI Responses'
