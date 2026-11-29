/**
 * Provider-private wire types for the Tavily Extract API. The API is a plain
 * JSON endpoint; these types do not depend on a model SDK.
 * @module @dsh-mini/web-fetch-tavily/types
 */

/** Request body for `POST /extract`. Unknown fields are ignored by the API. */
export interface TavilyExtractRequest {
  /** URLs to extract; this provider always sends exactly one. */
  urls: string[]
  /** Extraction effort; `advanced` costs more and is left to deployment config. */
  extract_depth: 'basic' | 'advanced'
  /** Output format; both values map to the seam's `text` body kind. */
  format: 'markdown' | 'text'
  /** Images are not consumed by the seam. */
  include_images: boolean
}

/** One successfully extracted URL. */
export interface TavilyExtractResultItem {
  /** Final or requested URL, depending on what Tavily reports. */
  url: string
  title?: string | null
  /** Extracted page body in the requested format. */
  raw_content?: string | null
  /** Image URLs; unused by the seam. */
  images?: string[] | null
}

/** One URL Tavily could not retrieve or extract. */
export interface TavilyExtractFailedItem {
  url?: string | null
  error?: string | null
}

/** Successful response envelope. A per-URL failure appears in `failed_results`. */
export interface TavilyExtractResponse {
  results: TavilyExtractResultItem[]
  failed_results?: TavilyExtractFailedItem[] | null
  response_time?: number
  request_id?: string
}

/** Error envelope returned by the Tavily API. */
export interface TavilyErrorResponse {
  detail?:
    | string
    | { error?: string }
    | Array<{ msg?: string }>
}
