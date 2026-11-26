/**
 * Provider-private wire types for the Tavily Search API. The API is a plain
 * JSON endpoint; these types do not depend on `ctx.llm` or a model SDK.
 * @module @dsh-mini/web-search-tavily/types
 */

/** Request body for `POST /search`. Unknown fields are ignored by the API. */
export interface TavilySearchRequest {
  /** Search terms. */
  query: string
  /** Number of results, 1–20. */
  max_results: number
  /** Latency/relevance tradeoff; v1 always uses the one-credit `basic` tier. */
  search_depth: 'basic'
  /** Whether Tavily generates an answer; v1 leaves answer generation to the model. */
  include_answer: boolean
  /** Whether each result carries the cleaned page body; v1 fetches bodies separately. */
  include_raw_content: boolean
  /** Whether images are returned; unused by the seam. */
  include_images: boolean
}

/** One ranked search result. */
export interface TavilySearchResultItem {
  title?: string | null
  url: string
  /** Short excerpt or combined chunks suited to model reading. */
  content?: string | null
  /** Relevance score assigned by Tavily. */
  score?: number | null
  /** Cleaned page body; absent unless `include_raw_content` is true. */
  raw_content?: string | null
  /** Best-effort publication timestamp; absent unless requested. */
  published_date?: string | null
}

/** Successful response envelope. `results` is empty when nothing matched. */
export interface TavilySearchResponse {
  query?: string
  /** LLM-generated answer; absent unless `include_answer` is requested. */
  answer?: string | null
  results: TavilySearchResultItem[]
}

/** Error envelope returned by the Search API. */
export interface TavilyErrorResponse {
  detail?:
    | string
    | { error?: string }
    | Array<{ msg?: string }>
}
