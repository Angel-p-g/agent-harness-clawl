/**
 * Model-facing `web-search`, `web-evidence`, `web-extract`, `web-fetch`, and `web-browser` tools over `ctx.web`. This package owns schemas,
 * validation, prompt guidance, limits, and presentation, never concrete providers. Enablement
 * controls tool registration; an enabled tool remains visible when its provider is unavailable
 * and fails with a structured error at execution time. A model step does not admit
 * `web-search` or `web-fetch` while `ctx.web.searchReady()` or `ctx.web.fetchReady()`
 * reports that the selected provider cannot authenticate for that step's chat route,
 * does not admit `web-evidence` unless both are ready, and
 * does not admit `web-browser` while `ctx.web.browserReady()` is false.
 * @module @dsh-mini/tool-web
 */

import type { Context } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import type {} from '@dsh-mini/web'
import { applyWebSearchTool, WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS, WEB_SEARCH_SUMMARY_MAX_CHARS } from './search.ts'
import { applyWebFetchTool } from './fetch.ts'
import {
  applyWebEvidenceTool,
  WEB_EVIDENCE_EXCERPT_CHARS,
  WEB_EVIDENCE_MAX_QUERIES,
  WEB_EVIDENCE_MAX_SOURCES,
} from './evidence.ts'
import {
  applyWebBrowserTool,
  DEFAULT_BROWSER_LOGIN_TIMEOUT_MS,
  DEFAULT_BROWSER_MAX_ACTIONS_PER_SESSION,
  DEFAULT_BROWSER_MAX_OUTPUT_CHARS,
  DEFAULT_BROWSER_MIN_ACTION_INTERVAL_MS,
  DEFAULT_BROWSER_TOOL_TIMEOUT_MS,
} from './browser.ts'
import {
  applyWebExtractTool,
  DEFAULT_EXTRACT_TIMEOUT_MS,
  WEB_EXTRACT_MAX_OUTPUT_CHARS,
} from './extract.ts'
import { applyWebImageTool } from './image.ts'
import { applyWebPaperTool } from './paper.ts'
import { PROGRESS_NUDGE_AFTER_SEARCHES, PROGRESS_STOP_AFTER_WEB_CALLS, SearchProgressMonitor } from './progress.ts'

export { WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS, applyWebSearchTool, formatSearchOutput, presentSearchCall, presentSearchResult, searchMetaFromValue, searchMetaFromResult } from './search.ts'
export type { WebSearchMeta } from './search.ts'
export {
  applyWebFetchTool,
  classifyFetchPage,
  fetchBodyTextLength,
  fetchCharLimit,
  fetchStartChar,
  formatFetchOutput,
  isApiEndpointUrl,
  parseFetchArgs,
  presentFetchCall,
  presentFetchResult,
  fetchMetaFromValue,
  fetchMetaFromResult,
  markPageRead,
  pageAlreadyRead,
  WEB_FETCH_BLOCKED_MESSAGE,
  WEB_FETCH_DEFAULT_MAX_CHARS,
  WEB_FETCH_DUPLICATE_CONTENT_MESSAGE,
  WEB_FETCH_DUPLICATE_MESSAGE,
  WEB_FETCH_EMPTY_CONTENT_MESSAGE,
  WEB_FETCH_HOST_RETRY_MESSAGE,
  WEB_FETCH_MAX_CHARS,
  WEB_FETCH_MIN_CONTENT_CHARS,
  WEB_FETCH_QUOTA_MESSAGE,
  WEB_FETCH_TIMEOUT_MESSAGE,
  WEB_FETCH_UNREACHABLE_PREFIX,
} from './fetch.ts'
export type { WebFetchArgs, WebFetchMeta, WebFetchPageKind } from './fetch.ts'
export {
  applyWebEvidenceTool,
  extractEvidenceExcerpt,
  formatEvidenceOutput,
  presentEvidenceCall,
  WEB_EVIDENCE_EXCERPT_CHARS,
  WEB_EVIDENCE_MAX_QUERIES,
  WEB_EVIDENCE_MAX_SOURCES,
} from './evidence.ts'
export type { WebEvidenceItem, WebEvidenceOutput } from './evidence.ts'
export {
  applyWebBrowserTool,
  DEFAULT_BROWSER_LOGIN_TIMEOUT_MS,
  DEFAULT_BROWSER_MAX_ACTIONS_PER_SESSION,
  DEFAULT_BROWSER_MAX_OUTPUT_CHARS,
  DEFAULT_BROWSER_MIN_ACTION_INTERVAL_MS,
  DEFAULT_BROWSER_TOOL_TIMEOUT_MS,
  formatBrowserOutput,
  parseBrowserArgs,
  presentBrowserCall,
} from './browser.ts'
export type { BrowserArgs, BrowserOutput } from './browser.ts'
export {
  applyWebExtractTool,
  detectNextPageUrl,
  extractBody,
  extractDates,
  extractMarkdown,
  extractPage,
  formatExtractOutput,
  parseExtractArgs,
  presentExtractCall,
  selectFollowLinks,
  visibleText,
  DEFAULT_EXTRACT_TIMEOUT_MS,
  WEB_EXTRACT_DEFAULT_FOLLOW_PAGES,
  WEB_EXTRACT_EXCERPT_CHARS,
  WEB_EXTRACT_MAX_FOLLOW_PAGES,
  WEB_EXTRACT_MAX_LINKS,
  WEB_EXTRACT_MAX_OUTPUT_CHARS,
  WEB_EXTRACT_MAX_STRUCTURED,
} from './extract.ts'
export type { ExtractedContent, ExtractedLink, FollowedPage, WebExtractArgs, WebExtractOutput } from './extract.ts'
export {
  applyWebPaperTool,
  formatPaperOutput,
  parsePaperArgs,
  presentPaperCall,
  searchAcademic,
} from './paper.ts'
export type { AuthorRecord, PaperRecord, WebPaperArgs, WebPaperDeps, WebPaperOutput } from './paper.ts'
export {
  applyWebImageTool,
  executeWebImage,
  formatImageOutput,
  parseWebImageArgs,
  presentImageCall,
  visionFromEnv,
  WEB_IMAGE_MAX_OUTPUT_CHARS,
} from './image.ts'
export type { WebImageArgs, WebImageDeps, WebImageOutput, WebImageVision } from './image.ts'
export {
  FETCH_WALL_MESSAGE,
  MAX_FETCH_WALL_NOTICES,
  MAX_PROGRESS_NUDGES,
  PROGRESS_ANGLE_MESSAGE,
  PROGRESS_NUDGE_AFTER_SEARCHES,
  PROGRESS_STOP_AFTER_WEB_CALLS,
  PROGRESS_STOP_MESSAGE,
  SearchProgressMonitor,
  normalizeProgressQuery,
} from './progress.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-web'

/** Services required by the web tool suite. */
export const inject = ['tools', 'web', 'systemPrompt']

/** Default cooperative tool-call timeout budget (ms) for the web tools. */
export const DEFAULT_WEB_TOOL_TIMEOUT_MS = 30_000

/**
 * Default cap on one `web-fetch` output and on source characters converted
 * synchronously. This leaves headroom above the local provider's default
 * 100,000-character body cap while bounding custom providers and rendered output.
 */
export const DEFAULT_FETCH_MAX_OUTPUT_CHARS = 200_000

/** Plugin config: which web tools to register, search bounds, per-tool budgets, and the fetch and browser caps. */
export interface Config {
  /** Register `web-search`. Defaults to true. */
  search?: boolean
  /** Register `web-fetch`. Defaults to true. */
  fetch?: boolean
  /** Register `web-evidence`. Defaults to true. */
  evidence?: boolean
  /** Register `web-extract`. Defaults to true. */
  extract?: boolean
  /** Register `web-browser`. Defaults to true; the tool stays hidden while no browser provider is usable. */
  browser?: boolean
  /** Register `web-image` (image URL OCR with optional vision fallback). Defaults to true. */
  image?: boolean
  /** Register `web-paper` (free academic metadata APIs). Defaults to true. */
  paper?: boolean
  /** Upper bound on sources returned by one `web-search` call. Defaults to 10. */
  searchMaxResults?: number
  /** Upper bound on queries accepted by one `web-search` call. Defaults to 10. */
  searchMaxQueries?: number
  /** Cap on each source summary in `web-search` output, in characters. Defaults to 800. */
  searchSummaryMaxChars?: number
  /** Upper bound on targeted queries in one `web-evidence` call. Defaults to 3. */
  evidenceMaxQueries?: number
  /** Upper bound on pages read and returned by one `web-evidence` call. Defaults to 3. */
  evidenceMaxSources?: number
  /** Cap on each cited excerpt in `web-evidence` output, in characters. Defaults to 800. */
  evidenceExcerptChars?: number
  /** Cooperative timeout budget (ms) for `web-fetch`. Defaults to 30000. */
  fetchTimeoutMs?: number
  /** Cooperative timeout budget (ms) for `web-extract`, including followed pages. Defaults to 60000. */
  extractTimeoutMs?: number
  /** Cooperative timeout budget (ms) for `web-search`. Defaults to 30000. */
  searchTimeoutMs?: number
  /** Cap on source characters converted and complete `web-fetch` output characters. Defaults to 200000. */
  fetchMaxOutputChars?: number
  /** Minimum spacing between page-touching actions on one origin, in milliseconds. Defaults to 3000. */
  browserMinActionIntervalMs?: number
  /** Lifetime cap on page-touching actions in one browser session. Defaults to 200. */
  browserMaxActionsPerSession?: number
  /** Cap on page text in one `web-browser` output, in characters. Defaults to 20000. */
  browserMaxOutputChars?: number
  /** Cooperative tool-call budget (ms) for `web-browser`. Defaults to 360000. */
  browserTimeoutMs?: number
  /** Budget (ms) for one user-driven login wait. Defaults to 300000. */
  browserLoginTimeoutMs?: number
  /** Research rounds before the progress monitor's first notice. Defaults to 3. */
  researchNudgeAfterSearches?: number
  /** Web-tool calls before the progress monitor's final notice. Defaults to 8. */
  researchStopAfterWebCalls?: number
}

export const Config: z<Config> = z.object({
  search: z.boolean().default(true),
  fetch: z.boolean().default(true),
  evidence: z.boolean().default(true),
  extract: z.boolean().default(true),
  browser: z.boolean().default(true),
  image: z.boolean().default(true),
  paper: z.boolean().default(true),
  searchMaxResults: z.number().default(WEB_SEARCH_MAX_RESULTS),
  searchMaxQueries: z.number().default(WEB_SEARCH_MAX_QUERIES),
  searchSummaryMaxChars: z.number().default(WEB_SEARCH_SUMMARY_MAX_CHARS),
  evidenceMaxQueries: z.number().default(WEB_EVIDENCE_MAX_QUERIES),
  evidenceMaxSources: z.number().default(WEB_EVIDENCE_MAX_SOURCES),
  evidenceExcerptChars: z.number().default(WEB_EVIDENCE_EXCERPT_CHARS),
  fetchTimeoutMs: z.number().default(DEFAULT_WEB_TOOL_TIMEOUT_MS),
  extractTimeoutMs: z.number().default(DEFAULT_EXTRACT_TIMEOUT_MS),
  searchTimeoutMs: z.number().default(DEFAULT_WEB_TOOL_TIMEOUT_MS),
  fetchMaxOutputChars: z.number().default(DEFAULT_FETCH_MAX_OUTPUT_CHARS),
  browserMinActionIntervalMs: z.number().default(DEFAULT_BROWSER_MIN_ACTION_INTERVAL_MS),
  browserMaxActionsPerSession: z.number().default(DEFAULT_BROWSER_MAX_ACTIONS_PER_SESSION),
  browserMaxOutputChars: z.number().default(DEFAULT_BROWSER_MAX_OUTPUT_CHARS),
  browserTimeoutMs: z.number().default(DEFAULT_BROWSER_TOOL_TIMEOUT_MS),
  browserLoginTimeoutMs: z.number().default(DEFAULT_BROWSER_LOGIN_TIMEOUT_MS),
  researchNudgeAfterSearches: z.number().default(PROGRESS_NUDGE_AFTER_SEARCHES),
  researchStopAfterWebCalls: z.number().default(PROGRESS_STOP_AFTER_WEB_CALLS),
})

/** Complete config after schemastery applies every field default. */
type ResolvedConfig = Required<Config>

/** Configured count, timeout, and character caps must be positive integers. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-web: ${name} must be a positive integer`)
  }
}

/**
 * Register the enabled web tools. `search`/`fetch`/`browser` default to true; a product
 * that wants only some disables the rest in config. Each tool's cooperative
 * timeout budget (`fetchTimeoutMs`/`searchTimeoutMs`/`browserTimeoutMs`) is resolved
 * here and attached to the tool as `ToolDefinition.timeoutMs`; a deployment's
 * timeout policy may enforce it, and provider-level deadlines are the built-in
 * backstop. The tools' disposers are
 * fiber-scoped (the effect-based registries clean up on dispose), so no manual
 * teardown is needed.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  assertPositiveInteger('searchMaxResults', resolved.searchMaxResults)
  assertPositiveInteger('searchMaxQueries', resolved.searchMaxQueries)
  assertPositiveInteger('searchSummaryMaxChars', resolved.searchSummaryMaxChars)
  assertPositiveInteger('evidenceMaxQueries', resolved.evidenceMaxQueries)
  assertPositiveInteger('evidenceMaxSources', resolved.evidenceMaxSources)
  assertPositiveInteger('evidenceExcerptChars', resolved.evidenceExcerptChars)
  assertPositiveInteger('fetchTimeoutMs', resolved.fetchTimeoutMs)
  assertPositiveInteger('extractTimeoutMs', resolved.extractTimeoutMs)
  assertPositiveInteger('searchTimeoutMs', resolved.searchTimeoutMs)
  assertPositiveInteger('fetchMaxOutputChars', resolved.fetchMaxOutputChars)
  assertPositiveInteger('browserMinActionIntervalMs', resolved.browserMinActionIntervalMs)
  assertPositiveInteger('browserMaxActionsPerSession', resolved.browserMaxActionsPerSession)
  assertPositiveInteger('browserMaxOutputChars', resolved.browserMaxOutputChars)
  assertPositiveInteger('browserTimeoutMs', resolved.browserTimeoutMs)
  assertPositiveInteger('browserLoginTimeoutMs', resolved.browserLoginTimeoutMs)
  assertPositiveInteger('researchNudgeAfterSearches', resolved.researchNudgeAfterSearches)
  assertPositiveInteger('researchStopAfterWebCalls', resolved.researchStopAfterWebCalls)
  if (resolved.search) {
    applyWebSearchTool(
      ctx, resolved.searchMaxResults, resolved.searchMaxQueries, resolved.searchSummaryMaxChars, resolved.searchTimeoutMs, resolved.fetch,
    )
  }
  if (resolved.fetch) applyWebFetchTool(ctx, resolved.fetchTimeoutMs, resolved.fetchMaxOutputChars)
  if (resolved.extract) {
    applyWebExtractTool(ctx, resolved.extractTimeoutMs, WEB_EXTRACT_MAX_OUTPUT_CHARS)
  }
  if (resolved.evidence) {
    applyWebEvidenceTool(
      ctx,
      resolved.evidenceMaxQueries,
      resolved.evidenceMaxSources,
      resolved.evidenceExcerptChars,
      resolved.fetchTimeoutMs,
    )
  }
  if (resolved.image) applyWebImageTool(ctx, resolved.fetchTimeoutMs)
  if (resolved.paper) applyWebPaperTool(ctx, resolved.fetchTimeoutMs)
  if (resolved.browser) {
    applyWebBrowserTool(
      ctx,
      resolved.browserMinActionIntervalMs,
      resolved.browserMaxActionsPerSession,
      resolved.browserMaxOutputChars,
      resolved.browserLoginTimeoutMs,
      resolved.browserTimeoutMs,
    )
  }

  const progress = new SearchProgressMonitor(resolved.researchNudgeAfterSearches, resolved.researchStopAfterWebCalls)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') progress.startTurn(String(session.id))
    else if (event.type === 'turn/end') progress.endTurn(String(session.id))
  })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    const notice = progress.observe(exec, result)
    if (notice === undefined) return decision
    return {
      ...decision,
      additionalContexts: [...decision.additionalContexts ?? [], notice],
    }
  })
}
