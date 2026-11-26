/**
 * Provider-private wire types for the DeepSeek Search API. The API is a plain
 * JSON endpoint whose error envelope is OpenAI-compatible; these types do not
 * depend on `ctx.llm` or the Anthropic compatibility layer.
 * @module @dsh-mini/web-search-deepseek-api/types
 */

/** Request body for `POST /v1/tools/search`. Unknown fields are ignored by the API. */
export interface DeepSeekSearchRequest {
  /** Search terms, 1–128 Unicode characters. */
  query: string
  /** Number of results, 1–50. Omitted means the API default of 10. */
  count?: number
  /** The user's original question, useful for intent understanding. */
  ori_question?: string | null
  /** IP address used to prefer localized results. */
  localization?: string
  /** Whether each result's `content` carries the page body. */
  need_content?: boolean
}

/** One ranked search result. */
export interface DeepSeekSearchResultItem {
  /** Ranking score from 0 to 3; at least 1.5 is considered a quality result. */
  rerank_score?: number | null
  title?: string | null
  url: string
  /** Short excerpt suited to display, usually 100–200 characters. */
  snippet?: string | null
  /** Long excerpt suited to model reading, usually 600–800 characters. */
  summary?: string | null
  /** Page body; empty unless `need_content` is true. */
  content?: string | null
  site_name?: string | null
  site_icon?: string | null
  /** Publication time as an RFC 3339 UTC timestamp. */
  date?: string | null
  /** Authority score from 0 to 4; -1 means unknown. */
  authority?: number | null
}

/** Successful response envelope. `results` is empty when nothing matched. */
export interface DeepSeekSearchResponse {
  results: DeepSeekSearchResultItem[]
}

/** OpenAI-compatible error envelope returned by the Search API. */
export interface DeepSeekErrorResponse {
  error?: string | {
    message?: string
    type?: string
    param?: unknown
    code?: string
  }
}
