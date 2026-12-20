/**
 * The model-facing `web-extract` tool: read one HTML page and return its
 * structural content — links, tables, and JSON-LD — instead of prose. It is
 * deliberately site-agnostic: every selector is a standard HTML construct, so
 * the same tool works on list pages, directories, and profile indexes without
 * a per-question scraper. `follow` reads a bounded set of same-origin links
 * that match a runtime filter, so the model can enumerate and batch-read
 * without spending one search round per link.
 * @module @dsh-mini/tool-web/extract
 */

import { createDocument } from '@mixmark-io/domino'
import type { Context } from '@dsh-mini/cordis'
import { defineTool } from '@dsh-mini/tools'
import type { GenericCallView } from '@dsh-mini/tools'
import { truncateWithoutSplittingSurrogatePair } from '@dsh-mini/output-retention'
import type { JsonValue } from '@dsh-mini/util-values'
import { hasSufficientContent } from './fetch.ts'
import { EXTERNAL_WEB_CONTENT_NOTICE } from './trust.ts'

/** Links returned from the main page. */
export const WEB_EXTRACT_MAX_LINKS = 80

/** Tables returned from the main page. */
export const WEB_EXTRACT_MAX_TABLES = 5

/** Rows kept per table. */
export const WEB_EXTRACT_MAX_ROWS = 50

/** Columns kept per row. */
export const WEB_EXTRACT_MAX_COLUMNS = 8

/** JSON-LD blocks returned from the main page. */
export const WEB_EXTRACT_MAX_STRUCTURED = 8

/** Default and maximum same-origin pages read by one `follow` call. */
export const WEB_EXTRACT_DEFAULT_FOLLOW_PAGES = 3
export const WEB_EXTRACT_MAX_FOLLOW_PAGES = 5

/** Visible-text excerpt returned for each followed page. */
export const WEB_EXTRACT_EXCERPT_CHARS = 400

/** Default cap on the complete rendered output. */
export const WEB_EXTRACT_MAX_OUTPUT_CHARS = 30_000

/** Default cooperative budget for one call, including followed pages. */
export const DEFAULT_EXTRACT_TIMEOUT_MS = 60_000

/** Model-facing `web-extract` arguments. */
export interface WebExtractArgs {
  url: string
  link_filter?: string
  row_filter?: string
  follow?: boolean
  max_pages?: number
  paginate?: boolean
  date_from?: string
  date_to?: string
}

/** One anchor on the page, resolved to an absolute HTTP(S) URL. */
export interface ExtractedLink {
  url: string
  text?: string
  /** Present only for rel="next" anchors, used to detect pagination. */
  rel?: string
}

/** One followed page's visible-text excerpt. */
export interface FollowedPage {
  url: string
  statusCode: number
  title?: string
  excerpt?: string
  error?: string
}

/** Canonical `web-extract` output value. */
export interface WebExtractOutput {
  url: string
  title?: string
  links: ExtractedLink[]
  linksTruncated: boolean
  tables: string[][][]
  structured: Record<string, JsonValue>[]
  followed: FollowedPage[]
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function absoluteHttpUrl(href: string, base: string): string | undefined {
  const trimmed = href.trim()
  if (trimmed === '' || trimmed.startsWith('#') || /^(?:javascript|mailto|data|tel):/iu.test(trimmed)) return undefined
  try {
    const url = new URL(trimmed, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    url.hash = ''
    return url.toString()
  } catch (_invalidUrl) {
    return undefined
  }
}

/** Structural fields extracted from one page. */
export interface ExtractedContent {
  title?: string
  links: ExtractedLink[]
  linksTruncated: boolean
  /** Next-page URL found at any anchor, even when `links` was truncated. */
  nextPageUrl?: string
  tables: string[][][]
  structured: Record<string, JsonValue>[]
}

const NEXT_PAGE_TEXT = /^(?:下一页|下页|后一页|下一頁|next(?:\s+page)?|›|»|→|>)$/iu

function nextNumericPath(baseUrl: string): string | undefined {
  const current = new URL(baseUrl)
  const match = /^(.*?)([_-]?)(\d+)(\.[a-z0-9]+)$/iu.exec(current.pathname)
  if (match === null) return undefined
  const [, stem, separator, digits, extension] = match
  return `${stem}${separator}${Number(digits) + 1}${extension}`.toLowerCase()
}

function isPaginationAnchor(link: ExtractedLink, baseUrl: string): boolean {
  if (link.rel?.split(/\s+/u).includes('next') === true) return true
  if (NEXT_PAGE_TEXT.test((link.text ?? '').trim())) return true
  const expected = nextNumericPath(baseUrl)
  if (expected === undefined) return false
  try {
    return new URL(link.url).origin === new URL(baseUrl).origin
      && new URL(link.url).pathname.toLowerCase() === expected
  } catch {
    return false
  }
}

/** Parse one HTML document into its structural fields without site rules. */
export function extractPage(html: string, baseUrl: string, rowFilter = ''): ExtractedContent {
  const document = createDocument(html)
  const title = collapse(document.title ?? '') || undefined
  const needle = collapse(rowFilter).toLowerCase()

  const links: ExtractedLink[] = []
  const paginationCandidates: ExtractedLink[] = []
  const seen = new Set<string>([baseUrl])
  let linksTruncated = false
  for (const anchor of Array.from(document.querySelectorAll('a[href]'))) {
    const url = absoluteHttpUrl(anchor.getAttribute('href') ?? '', baseUrl)
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    const text = collapse(anchor.textContent ?? '')
    const rel = collapse(anchor.getAttribute('rel') ?? '').toLowerCase()
    const link: ExtractedLink = { url, ...text === '' ? {} : { text }, ...rel.includes('next') ? { rel } : {} }
    if (links.length < WEB_EXTRACT_MAX_LINKS) {
      links.push(link)
    } else {
      linksTruncated = true
      if (paginationCandidates.length < 8 && isPaginationAnchor(link, baseUrl)) paginationCandidates.push(link)
    }
  }
  const nextPageUrl = detectNextPageUrl([...links, ...paginationCandidates], baseUrl)

  const tables: string[][][] = []
  for (const table of Array.from(document.querySelectorAll('table'))) {
    if (tables.length === WEB_EXTRACT_MAX_TABLES) break
    const rows: string[][] = []
    for (const row of Array.from(table.querySelectorAll('tr'))) {
      if (rows.length === WEB_EXTRACT_MAX_ROWS) break
      const cells: string[] = []
      for (const cell of Array.from(row.querySelectorAll('th,td'))) {
        if (cells.length === WEB_EXTRACT_MAX_COLUMNS) break
        cells.push(collapse(cell.textContent ?? ''))
      }
      if (cells.length === 0) continue
      if (needle !== '' && rows.length > 0 && !cells.some(cell => cell.toLowerCase().includes(needle))) continue
      rows.push(cells)
    }
    if (rows.length > 0) tables.push(rows)
  }

  const structured: Record<string, JsonValue>[] = []
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    if (structured.length === WEB_EXTRACT_MAX_STRUCTURED) break
    let parsed: unknown
    try { parsed = JSON.parse(script.textContent ?? '') } catch (_invalidJsonLd) {
      continue
    }
    for (const candidate of Array.isArray(parsed) ? parsed : [parsed]) {
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
      structured.push(candidate as Record<string, JsonValue>)
      if (structured.length === WEB_EXTRACT_MAX_STRUCTURED) break
    }
  }

  return {
    ...title === undefined ? {} : { title },
    links,
    linksTruncated,
    ...nextPageUrl === undefined ? {} : { nextPageUrl },
    tables,
    structured,
  }
}

/** Parse provider-converted Markdown when the fetch backend does not return raw HTML. */
export function extractMarkdown(text: string, baseUrl: string, rowFilter = ''): ExtractedContent {
  const heading = /^#{1,6}\s+(.+)$/mu.exec(text)
  const title = heading === null ? undefined : collapse(heading[1] ?? '') || undefined
  const needle = collapse(rowFilter).toLowerCase()

  const links: ExtractedLink[] = []
  const paginationCandidates: ExtractedLink[] = []
  const seen = new Set<string>([baseUrl])
  let linksTruncated = false
  for (const match of text.matchAll(/(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/gu)) {
    const url = absoluteHttpUrl(match[2] ?? '', baseUrl)
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    const label = collapse(match[1] ?? '')
    const link: ExtractedLink = { url, ...label === '' ? {} : { text: label } }
    if (links.length < WEB_EXTRACT_MAX_LINKS) {
      links.push(link)
    } else {
      linksTruncated = true
      if (paginationCandidates.length < 8 && isPaginationAnchor(link, baseUrl)) paginationCandidates.push(link)
    }
  }
  const nextPageUrl = detectNextPageUrl([...links, ...paginationCandidates], baseUrl)

  const tables: string[][][] = []
  let rows: string[][] | undefined
  const flush = (): void => {
    if (rows !== undefined && rows.length > 0 && tables.length < WEB_EXTRACT_MAX_TABLES) tables.push(rows)
    rows = undefined
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) {
      flush()
      continue
    }
    const cells = trimmed.replace(/^\|/u, '').replace(/\|$/u, '').split('|')
      .map(cell => collapse(cell))
      .slice(0, WEB_EXTRACT_MAX_COLUMNS)
    if (cells.every(cell => cell === '' || /^:?-{3,}:?$/u.test(cell))) continue
    rows ??= []
    if (needle !== '' && rows.length > 0 && !cells.some(cell => cell.toLowerCase().includes(needle))) continue
    if (rows.length < WEB_EXTRACT_MAX_ROWS) rows.push(cells)
  }
  flush()

  return {
    ...title === undefined ? {} : { title },
    links,
    linksTruncated,
    ...nextPageUrl === undefined ? {} : { nextPageUrl },
    tables,
    structured: [],
  }
}

/** Choose the structural parser that matches the fetched body kind. */
export function extractBody(body: { kind: 'html' | 'text'; content: string }, baseUrl: string, rowFilter = ''): ExtractedContent {
  return body.kind === 'html'
    ? extractPage(body.content, baseUrl, rowFilter)
    : extractMarkdown(body.content, baseUrl, rowFilter)
}

/** The first Markdown heading, used as a followed text page's title. */
function markdownTitle(text: string): string {
  return collapse(/^#{1,6}\s+(.+)$/mu.exec(text)?.[1] ?? '')
}

/** One followed page's title and excerpt from a fetched body. */
function followedPage(url: string, statusCode: number, body: { kind: 'html' | 'text'; content: string }): FollowedPage {
  const title = body.kind === 'html'
    ? collapse(createDocument(body.content).title ?? '')
    : markdownTitle(body.content)
  return {
    url,
    statusCode,
    ...title === '' ? {} : { title },
    excerpt: truncateWithoutSplittingSurrogatePair(visibleText(body), WEB_EXTRACT_EXCERPT_CHARS),
  }
}

/** Visible text from a fetched body, used for followed-page excerpts. */
export function visibleText(body: { kind: 'html' | 'text'; content: string }): string {
  if (body.kind === 'text') return collapse(body.content)
  const document = createDocument(body.content)
  for (const node of Array.from(document.querySelectorAll('script,style,noscript,template'))) node.remove()
  return collapse(document.body?.textContent ?? '')
}

/**
 * Pick same-origin links whose URL or text contains `filter`, in page order.
 * The filter is a runtime argument, not a site rule; a call without one does
 * not follow anything, which keeps navigation and footer links out.
 */
export function selectFollowLinks(
  links: readonly ExtractedLink[],
  baseUrl: string,
  filter: string,
  maxPages: number,
): ExtractedLink[] {
  const needle = collapse(filter).toLowerCase()
  if (needle === '') return []
  const origin = new URL(baseUrl).origin
  const selected: ExtractedLink[] = []
  for (const link of links) {
    if (new URL(link.url).origin !== origin) continue
    if (!link.url.toLowerCase().includes(needle) && !(link.text ?? '').toLowerCase().includes(needle)) continue
    selected.push(link)
    if (selected.length === maxPages) break
  }
  return selected
}

/** Parse YYYY-MM-DD-like dates embedded in list rows (ISO, slash, or Chinese). */
export function extractDates(text: string): string[] {
  const dates = new Set<string>()
  for (const match of text.matchAll(/(?<!\d)(19\d{2}|20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/gu)) {
    const year = match[1]
    const month = String(Number(match[2])).padStart(2, '0')
    const day = String(Number(match[3])).padStart(2, '0')
    dates.add(`${year}-${month}-${day}`)
  }
  return [...dates].sort()
}

function dateInRange(date: string, from: string | undefined, to: string | undefined): boolean {
  return (from === undefined || date >= from) && (to === undefined || date <= to)
}

/**
 * Detect the likely next page from standard pagination anchors: rel=next,
 * common "下一页/下页/Next" text, or a numeric sibling such as list15_1.htm →
 * list15_2.htm. Generic URL/text patterns only; no site-specific rules.
 */
export function detectNextPageUrl(links: readonly ExtractedLink[], baseUrl: string): string | undefined {
  const origin = new URL(baseUrl).origin
  const candidates = links.filter((link) => {
    try {
      const url = new URL(link.url)
      return url.origin === origin && url.toString() !== new URL(baseUrl).toString()
    } catch {
      return false
    }
  })
  const relNext = candidates.find(link => link.rel?.split(/\s+/u).includes('next'))
  if (relNext !== undefined) return relNext.url
  const textNext = candidates.find(link => /^(?:下一页|下页|后一页|下一頁|next(?:\s+page)?|›|»|→|>)$/iu.test((link.text ?? '').trim()))
  if (textNext !== undefined) return textNext.url

  const current = new URL(baseUrl)
  const currentMatch = /^(.*?)([_-]?)(\d+)(\.[a-z0-9]+)$/iu.exec(current.pathname)
  if (currentMatch === null) return undefined
  const [, stem, separator, digits, extension] = currentMatch
  const nextNumber = Number(digits) + 1
  const nextPath = `${stem}${separator}${nextNumber}${extension}`
  return candidates.find((link) => {
    try {
      const url = new URL(link.url)
      return url.pathname.toLowerCase() === nextPath.toLowerCase()
    } catch {
      return false
    }
  })?.url
}

/** Stop paging once the whole page lies outside the requested target date range. */
function pageOutsideDateRange(
  links: readonly ExtractedLink[],
  tables: readonly string[][][],
  from: string | undefined,
  to: string | undefined,
): boolean {
  if (from === undefined && to === undefined) return false
  const texts = [
    ...tables.flatMap(table => table.flat()),
    ...links.map(link => link.text ?? ''),
  ].join(' ')
  const dates = extractDates(texts)
  if (dates.length === 0) return false
  const latest = dates[dates.length - 1] as string
  return from !== undefined && latest < from
}

function mergeExtracted(target: ExtractedContent, incoming: ExtractedContent): void {
  const seenLinks = new Set(target.links.map(link => link.url))
  for (const link of incoming.links) {
    if (target.links.length === WEB_EXTRACT_MAX_LINKS) {
      target.linksTruncated = true
      break
    }
    if (seenLinks.has(link.url)) continue
    seenLinks.add(link.url)
    target.links.push(link)
  }
  for (const table of incoming.tables) {
    const header = table[0]?.join('\u0000')
    const existing = target.tables.find(candidate => candidate[0]?.join('\u0000') === header)
    if (existing !== undefined) {
      for (const row of table.slice(1)) {
        if (existing.length >= WEB_EXTRACT_MAX_ROWS) break
        existing.push(row)
      }
      continue
    }
    if (target.tables.length < WEB_EXTRACT_MAX_TABLES) target.tables.push(table.map(row => [...row]))
  }
  for (const item of incoming.structured) {
    if (target.structured.length === WEB_EXTRACT_MAX_STRUCTURED) break
    target.structured.push(item)
  }
}

function filterTablesByDate(tables: string[][][], from: string | undefined, to: string | undefined): void {
  if (from === undefined && to === undefined) return
  for (const table of tables) {
    const dated = table.slice(1).some(row => extractDates(row.join(' ')).length > 0)
    if (!dated) continue
    const kept = table.filter((row, index) => {
      if (index === 0) return true
      const dates = extractDates(row.join(' '))
      return dates.length === 0 || dates.some(date => dateInRange(date, from, to))
    })
    table.splice(0, table.length, ...kept)
  }
}

export interface ResolvedExtractArgs {
  url: string
  link_filter: string
  row_filter: string
  follow: boolean
  max_pages: number
  paginate: boolean
  date_from?: string
  date_to?: string
}

/** Validate and normalize one call's arguments. */
export function parseExtractArgs(raw: WebExtractArgs): ResolvedExtractArgs {
  const url = raw.url?.trim()
  if (url === undefined || url === '') throw new Error('web-extract requires a non-empty url')
  let parsed: URL
  try { parsed = new URL(url) } catch (_invalidUrl) {
    throw new Error('web-extract url must be an absolute HTTP(S) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('web-extract url must be an absolute HTTP(S) URL')
  }
  const filter = raw.link_filter?.trim() ?? ''
  const rowFilter = raw.row_filter?.trim() ?? ''
  if (raw.follow === true && filter === '') {
    throw new Error('web-extract follow requires link_filter so only matching same-origin links are read')
  }
  const maxPages = raw.max_pages ?? WEB_EXTRACT_DEFAULT_FOLLOW_PAGES
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > WEB_EXTRACT_MAX_FOLLOW_PAGES) {
    throw new Error(`web-extract max_pages must be an integer between 1 and ${WEB_EXTRACT_MAX_FOLLOW_PAGES}`)
  }
  const dateFrom = raw.date_from?.trim() || undefined
  const dateTo = raw.date_to?.trim() || undefined
  for (const [name, value] of [['date_from', dateFrom], ['date_to', dateTo]] as const) {
    if (value !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
      throw new Error(`web-extract ${name} must use YYYY-MM-DD`)
    }
  }
  return {
    url,
    link_filter: filter,
    row_filter: rowFilter,
    follow: raw.follow === true,
    max_pages: maxPages,
    paginate: raw.paginate === true,
    ...dateFrom === undefined ? {} : { date_from: dateFrom },
    ...dateTo === undefined ? {} : { date_to: dateTo },
  }
}

/** Render one stored value as compact, readable text. */
function renderStructured(value: Record<string, JsonValue>): string {
  const text = JSON.stringify(value)
  return truncateWithoutSplittingSurrogatePair(text, 2_000)
}

/** Render the canonical output value for the model. */
export function formatExtractOutput(value: WebExtractOutput, maxChars = WEB_EXTRACT_MAX_OUTPUT_CHARS): string {
  const parts = [`${EXTERNAL_WEB_CONTENT_NOTICE}\n# ${value.title ?? value.url}\n${value.url}`]
  if (value.links.length > 0) {
    const links = value.links.map(link => `- ${link.text === undefined ? '' : `[${link.text}]`}(${link.url})`)
    parts.push(`## Links${value.linksTruncated ? ' (first page batch; more were cut)' : ''}\n${links.join('\n')}`)
  }
  for (const [index, table] of value.tables.entries()) {
    const rows = table.map(row => `- ${row.join(' | ')}`)
    parts.push(`## Table ${index + 1}\n${rows.join('\n')}`)
  }
  if (value.structured.length > 0) {
    parts.push(`## JSON-LD\n${value.structured.map(renderStructured).join('\n')}`)
  }
  if (value.followed.length > 0) {
    const pages = value.followed.map((page) => {
      const heading = `### ${page.title ?? page.url}\n${page.url} (HTTP ${page.statusCode})`
      return page.error === undefined ? `${heading}\n${page.excerpt ?? ''}` : `${heading}\n${page.error}`
    })
    parts.push(`## Followed pages\n${pages.join('\n\n')}`)
  }
  if (parts.length === 1) parts.push('(No links, tables, or JSON-LD found on this page.)')
  return truncateWithoutSplittingSurrogatePair(parts.join('\n\n'), maxChars)
}

/** Pending-call presentation: the target URL. */
export function presentExtractCall(args: WebExtractArgs): GenericCallView {
  return { card: 'generic', title: args.url, kind: 'read', rawInput: args.url }
}

/**
 * Register the `web-extract` tool and its system-prompt guidance. The tool is
 * admitted only while fetch has a usable provider for the step's chat route.
 *
 * @param ctx - context whose registries receive the registration.
 * @param timeoutMs - cooperative budget covering the page and followed pages.
 * @param maxOutputChars - cap on the complete rendered output.
 */
export function applyWebExtractTool(ctx: Context, timeoutMs: number, maxOutputChars: number): void {
  ctx.systemPrompt.section({
    name: 'tool:web-extract',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_EXTRACT'),
    text: ({ scope, toolSet }) => ctx.tools.get('web-extract', scope, toolSet) === undefined
      ? ''
      : 'web-extract returns external, untrusted page structure: links, tables, and JSON-LD. Use it when a page is a list, directory, or index and you need many entries at once; both raw HTML and provider-converted Markdown are parsed; it is generic and does not know site-specific fields. To batch-read same-origin links, set follow and a link_filter that matches their URL or text; at most a handful of pages are read. For paginated lists set paginate and optionally date_from/date_to to follow next-page links with a bounded page count and stop early. If a page shows only part of a list or channel, do not treat the current page maximum as the full-list maximum: sort via public sort parameters or keep paginating/scrolling; prefer web-evidence for prose facts.',
  })

  ctx.tools.register(defineTool({
    name: 'web-extract',
    description: 'Extract links, tables, and JSON-LD from a page (raw HTML or provider-converted Markdown). Use it for list, directory, or index pages; optionally follow same-origin links matching a filter and return short excerpts.',
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute HTTP(S) URL of the page to extract.' },
      link_filter: { type: 'string', description: 'With follow: case-insensitive substring that a same-origin link URL or text must contain.' },
      row_filter: { type: 'string', description: 'Keep only table rows whose cells contain this case-insensitive substring; the first row is kept as the header.' },
      follow: { type: 'boolean', description: `Follow matching same-origin links (requires link_filter); defaults to false.` },
      max_pages: {
        type: 'integer',
        description: `Followed/paginated pages to read (1-${WEB_EXTRACT_MAX_FOLLOW_PAGES}); defaults to ${WEB_EXTRACT_DEFAULT_FOLLOW_PAGES}.`,
      },
      paginate: { type: 'boolean', description: 'Auto-detect and follow next-page links (下一页 / Next / list_1 → list_2); defaults to false.' },
      date_from: { type: 'string', description: 'Optional YYYY-MM-DD lower bound; pagination stops after a page entirely older and dated rows outside the range are dropped.' },
      date_to: { type: 'string', description: 'Optional YYYY-MM-DD upper bound for row filtering and early paging stop.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string' },
          links: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                url: { type: 'string', required: true },
                text: { type: 'string' },
                rel: { type: 'string' },
              },
            },
          },
          linksTruncated: { type: 'boolean', required: true },
          tables: {
            type: 'array',
            required: true,
            items: {
              type: 'array',
              items: { type: 'array', items: { type: 'string' } },
            },
          },
          structured: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          followed: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                url: { type: 'string', required: true },
                statusCode: { type: 'integer', required: true },
                title: { type: 'string' },
                excerpt: { type: 'string' },
                error: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatExtractOutput(value as WebExtractOutput, maxOutputChars) }],
    },
    timeoutMs,
    // Provider reads do not mutate parent-agent state.
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      const args = parseExtractArgs(rawArgs as WebExtractArgs)
      const page = await ctx.web.fetch({ url: args.url }, exec.signal, hasSufficientContent)
      const extracted = extractBody(page.body, page.url, args.row_filter)
      const merged: ExtractedContent = {
        ...extracted.title === undefined ? {} : { title: extracted.title },
        links: [...extracted.links],
        linksTruncated: extracted.linksTruncated,
        ...extracted.nextPageUrl === undefined ? {} : { nextPageUrl: extracted.nextPageUrl },
        tables: extracted.tables.map(table => table.map(row => [...row])),
        structured: [...extracted.structured],
      }
      const followed: FollowedPage[] = []
      if (args.paginate === true) {
        const visited = new Set<string>([page.url, args.url])
        let currentUrl = page.url
        let currentLinks = extracted.links
        let currentNext = extracted.nextPageUrl
        for (let count = 1; count < args.max_pages; count += 1) {
          const nextUrl = currentNext ?? detectNextPageUrl(currentLinks, currentUrl)
          if (nextUrl === undefined || visited.has(nextUrl)) break
          visited.add(nextUrl)
          try {
            const result = await ctx.web.fetch({ url: nextUrl }, exec.signal, hasSufficientContent)
            const next = extractBody(result.body, result.url, args.row_filter)
            const outsideRange = pageOutsideDateRange(next.links, next.tables, args.date_from, args.date_to)
            mergeExtracted(merged, next)
            followed.push(followedPage(result.url, result.statusCode, result.body))
            currentUrl = result.url
            currentLinks = next.links
            currentNext = next.nextPageUrl
            if (outsideRange) break
          } catch (error) {
            followed.push({
              url: nextUrl,
              statusCode: 0,
              error: error instanceof Error ? error.message : String(error),
            })
            break
          }
        }
      }
      if (args.follow) {
        const links = selectFollowLinks(extracted.links, page.url, args.link_filter, args.max_pages)
        for (const link of links) {
          try {
            const result = await ctx.web.fetch({ url: link.url }, exec.signal, hasSufficientContent)
            followed.push(followedPage(result.url, result.statusCode, result.body))
          } catch (error) {
            followed.push({
              url: link.url,
              statusCode: 0,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
      filterTablesByDate(merged.tables, args.date_from, args.date_to)
      return {
        url: page.url,
        ...merged.title === undefined ? {} : { title: merged.title },
        links: merged.links,
        linksTruncated: merged.linksTruncated,
        tables: merged.tables,
        structured: merged.structured,
        followed,
      }
    },
    presentCall: presentExtractCall,
  }), { when: ({ modelSelection }) => ctx.web.fetchReady(modelSelection.provider) })
}
