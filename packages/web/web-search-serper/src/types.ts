/**
 * Provider-private wire types for the Serper Search API. The API is a plain
 * JSON endpoint; these types do not depend on `ctx.llm` or a model SDK.
 * @module @dsh-mini/web-search-serper/types
 */

/** Request body for `POST /search`. Unknown fields are ignored by the API. */
export interface SerperSearchRequest {
  /** Search terms. */
  q: string
  /** Number of results. */
  num: number
}

/** One ranked organic result. */
export interface SerperOrganicItem {
  title?: string | null
  /** Result URL. */
  link: string
  /** Short excerpt suited to display and model reading. */
  snippet?: string | null
  /** Best-effort publication date as a free-form string. */
  date?: string | null
  /** Result rank, 1-based. */
  position?: number | null
}

/** Highlighted direct-answer box; present when Google extracted one. */
export interface SerperAnswerBox {
  answer?: string | null
  snippet?: string | null
  title?: string | null
}

/** Knowledge-panel summary; present for entity queries. */
export interface SerperKnowledgeGraph {
  description?: string | null
}

/** Successful response envelope. `organic` is empty when nothing matched. */
export interface SerperSearchResponse {
  searchParameters?: Record<string, unknown>
  organic: SerperOrganicItem[]
  answerBox?: SerperAnswerBox
  knowledgeGraph?: SerperKnowledgeGraph
  /** Credits consumed by this request. */
  credits?: number
}

/** Error envelope returned by the Search API; the field name is not contractual. */
export interface SerperErrorResponse {
  message?: string
  error?: string
}
