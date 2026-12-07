/**
 * Provider-private wire types for the Firecrawl v2 Scrape API. The API is a
 * plain JSON endpoint; these types do not depend on a model SDK.
 * @module @dsh-mini/web-fetch-firecrawl/types
 */

/** Request body for `POST /v2/scrape`. Unknown fields are ignored by the API. */
export interface FirecrawlScrapeRequest {
  /** URL to scrape; this provider always sends exactly one. */
  url: string
  /** Output formats; the seam consumes only the markdown body. */
  formats: ['markdown']
}

/** Scraped page metadata reported alongside the body. */
export interface FirecrawlScrapeMetadata {
  /** Status the scraper received from the target origin, when known. */
  statusCode?: number | null
  /** Final URL after redirects, when the scraper reports one. */
  url?: string | null
  /** Originally requested URL. */
  sourceURL?: string | null
  /** Page title when available. */
  title?: string | null
  /** Firecrawl reports additional implementation-defined metadata. */
  [key: string]: unknown
}

/** Successful scrape payload. */
export interface FirecrawlScrapeData {
  /** Scraped page body in markdown. */
  markdown?: string | null
  metadata?: FirecrawlScrapeMetadata | null
}

/**
 * Response envelope for both success and failure. A scrape the crawler could
 * not complete returns HTTP 200 with `success: false`.
 */
export interface FirecrawlScrapeResponse {
  success?: boolean
  data?: FirecrawlScrapeData | null
  error?: string | null
  /** Machine-readable failure code, e.g. `BAD_REQUEST`. */
  code?: string | null
}
