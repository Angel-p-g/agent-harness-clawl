/**
 * The model-facing `web-paper` tool: query free scholarly metadata APIs
 * (OpenAlex, Crossref, Semantic Scholar) instead of scraping publisher pages.
 * Works and author profiles stay separate so citation records are never
 * presented as the author's own identity data.
 * @module @dsh-mini/tool-web/paper
 */

import type { Context } from '@dsh-mini/cordis'
import { defineTool } from '@dsh-mini/tools'
import type { GenericCallView } from '@dsh-mini/tools'
import { truncateWithoutSplittingSurrogatePair } from '@dsh-mini/output-retention'
import { beforeTimeout, drainResponseBody } from './timeout.ts'
import { EXTERNAL_WEB_CONTENT_NOTICE } from './trust.ts'

const DEFAULT_TIMEOUT_MS = 12_000
const MAX_LIMIT = 20
const DEFAULT_LIMIT = 5
const MAX_OUTPUT_CHARS = 8_000
const API_BASE = {
  openalex: 'https://api.openalex.org',
  crossref: 'https://api.crossref.org',
  semanticScholar: 'https://api.semanticscholar.org/graph/v1',
} as const

export interface WebPaperArgs {
  query?: string
  doi?: string
  author?: string
  limit?: number
}

export interface PaperRecord {
  title: string
  authors: string[]
  year?: number
  venue?: string
  doi?: string
  url?: string
  citedBy?: number
  type?: string
  source: 'openalex' | 'crossref' | 'semantic-scholar'
}

export interface AuthorRecord {
  name: string
  affiliations: string[]
  worksCount?: number
  citedByCount?: number
  hIndex?: number
  orcid?: string
  homepage?: string
  source: 'openalex' | 'semantic-scholar'
}

export interface WebPaperOutput {
  query?: string
  doi?: string
  author?: string
  works: PaperRecord[]
  authors: AuthorRecord[]
  notes?: string[]
}

export interface WebPaperDeps {
  fetch?: typeof fetch
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeDoi(value: unknown): string | undefined {
  const text = asString(value)
  if (text === undefined) return undefined
  return text.replace(/^https?:\/\/doi\.org\//iu, '').replace(/^doi:/iu, '').trim() || undefined
}

function parseYear(value: unknown): number | undefined {
  const number = asNumber(value)
  if (number !== undefined) return number
  const text = asString(value)
  const match = text === undefined ? null : /\b(1[89]\d{2}|20\d{2})\b/u.exec(text)
  return match === null ? undefined : Number(match[1])
}

export function parsePaperArgs(raw: WebPaperArgs): Required<Pick<WebPaperArgs, 'limit'>> & WebPaperArgs {
  const query = raw.query?.trim() || undefined
  const doi = normalizeDoi(raw.doi)
  const author = raw.author?.trim() || undefined
  if (query === undefined && doi === undefined && author === undefined) {
    throw new Error('web-paper requires a query, doi, or author')
  }
  const limit = raw.limit ?? DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`web-paper limit must be an integer between 1 and ${MAX_LIMIT}`)
  }
  return {
    limit,
    ...query === undefined ? {} : { query },
    ...doi === undefined ? {} : { doi },
    ...author === undefined ? {} : { author },
  }
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const operation = (async () => {
    const response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json', ...headers } })
    if (!response.ok) {
      await drainResponseBody(response)
      throw new Error(`HTTP ${response.status}`)
    }
    return JSON.parse(await response.text()) as unknown
  })()
  return await beforeTimeout(operation, timeoutMs, `request timed out after ${timeoutMs}ms`)
}

function openAlexWork(raw: unknown): PaperRecord | undefined {
  const work = asRecord(raw)
  const title = asString(work.display_name) ?? asString(work.title)
  if (title === undefined) return undefined
  const authors = asArray(work.authorships)
    .map(authorship => asString(asRecord(asRecord(authorship).author).display_name))
    .filter((name): name is string => name !== undefined)
  const location = asRecord(work.primary_location)
  const year = asNumber(work.publication_year)
  const venue = asString(asRecord(location.source).display_name)
  const doi = normalizeDoi(work.doi)
  const url = asString(work.id)
  const citedBy = asNumber(work.cited_by_count)
  const type = asString(work.type)
  return {
    title,
    authors,
    ...year === undefined ? {} : { year },
    ...venue === undefined ? {} : { venue },
    ...doi === undefined ? {} : { doi },
    ...url === undefined ? {} : { url },
    ...citedBy === undefined ? {} : { citedBy },
    ...type === undefined ? {} : { type },
    source: 'openalex',
  }
}

function crossrefWork(raw: unknown): PaperRecord | undefined {
  const work = asRecord(raw)
  const titles = asArray(work.title).map(asString).filter((title): title is string => title !== undefined)
  const title = titles[0]
  if (title === undefined) return undefined
  const authors = asArray(work.author).map((entry) => {
    const author = asRecord(entry)
    const given = asString(author.given)
    const family = asString(author.family)
    return asString(author.name) ?? [given, family].filter(Boolean).join(' ')
  }).filter((name): name is string => name !== undefined && name !== '')
  const dateParts = asRecord(work.issued)['date-parts']
  const issued = asArray(asArray(dateParts)[0])[0]
  const containers = asArray(work['container-title']).map(asString).filter((name): name is string => name !== undefined)
  const doi = normalizeDoi(work.DOI)
  const year = parseYear(issued)
  const venue = containers[0]
  const url = asString(work.URL)
  const citedBy = asNumber(work['is-referenced-by-count'])
  const type = asString(work.type)
  return {
    title,
    authors,
    ...year === undefined ? {} : { year },
    ...venue === undefined ? {} : { venue },
    ...doi === undefined ? {} : { doi },
    ...url === undefined ? {} : { url },
    ...citedBy === undefined ? {} : { citedBy },
    ...type === undefined ? {} : { type },
    source: 'crossref',
  }
}

function semanticScholarWork(raw: unknown): PaperRecord | undefined {
  const work = asRecord(raw)
  const title = asString(work.title)
  if (title === undefined) return undefined
  const authors = asArray(work.authors)
    .map(author => asString(asRecord(author).name))
    .filter((name): name is string => name !== undefined)
  const externalIds = asRecord(work.externalIds)
  const doi = normalizeDoi(externalIds.DOI)
  const year = asNumber(work.year)
  const venue = asString(work.venue)
  const url = asString(work.url)
  const citedBy = asNumber(work.citationCount)
  return {
    title,
    authors,
    ...year === undefined ? {} : { year },
    ...venue === undefined ? {} : { venue },
    ...doi === undefined ? {} : { doi },
    ...url === undefined ? {} : { url },
    ...citedBy === undefined ? {} : { citedBy },
    source: 'semantic-scholar',
  }
}

function openAlexAuthor(raw: unknown): AuthorRecord | undefined {
  const author = asRecord(raw)
  const name = asString(author.display_name)
  if (name === undefined) return undefined
  const institutions = [
    ...asArray(author.last_known_institutions).map(entry => asString(asRecord(entry).display_name)),
    ...asArray(author.affiliations).map(entry => asString(asRecord(asRecord(entry).institution).display_name)),
  ].filter((value, index, all): value is string => value !== undefined && all.indexOf(value) === index)
  const orcid = asString(author.orcid)?.replace(/^https?:\/\/orcid\.org\//iu, '')
  const summary = asRecord(author.summary_stats)
  const worksCount = asNumber(author.works_count)
  const citedByCount = asNumber(author.cited_by_count)
  const hIndex = asNumber(summary.h_index)
  const homepage = asString(author.homepage_url)
  return {
    name,
    affiliations: institutions,
    ...worksCount === undefined ? {} : { worksCount },
    ...citedByCount === undefined ? {} : { citedByCount },
    ...hIndex === undefined ? {} : { hIndex },
    ...orcid === undefined ? {} : { orcid },
    ...homepage === undefined ? {} : { homepage },
    source: 'openalex',
  }
}

function semanticScholarAuthor(raw: unknown): AuthorRecord | undefined {
  const author = asRecord(raw)
  const name = asString(author.name)
  if (name === undefined) return undefined
  const affiliations = asArray(author.affiliations).map(asString).filter((value): value is string => value !== undefined)
  const worksCount = asNumber(author.paperCount)
  const citedByCount = asNumber(author.citationCount)
  const hIndex = asNumber(author.hIndex)
  const homepage = asString(author.homepage)
  return {
    name,
    affiliations,
    ...worksCount === undefined ? {} : { worksCount },
    ...citedByCount === undefined ? {} : { citedByCount },
    ...hIndex === undefined ? {} : { hIndex },
    ...homepage === undefined ? {} : { homepage },
    source: 'semantic-scholar',
  }
}

function dedupeWorks(works: readonly PaperRecord[]): PaperRecord[] {
  const seen = new Set<string>()
  const result: PaperRecord[] = []
  for (const work of works) {
    const key = work.doi?.toLowerCase() ?? work.title.toLowerCase().replace(/\s+/gu, ' ').trim()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(work)
  }
  return result
}

async function firstSuccessful<T>(
  attempts: readonly (() => Promise<T[]>)[],
  errors: string[],
): Promise<T[]> {
  for (const attempt of attempts) {
    try {
      const result = await attempt()
      if (result.length > 0) return result
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  return []
}

async function searchWorks(
  args: { query?: string | undefined; author?: string | undefined; doi?: string | undefined },
  limit: number,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  bases: typeof API_BASE,
  errors: string[],
): Promise<PaperRecord[]> {
  if (args.doi !== undefined) {
    return await firstSuccessful<PaperRecord>([
      async () => {
        const data = asRecord(await fetchJson(fetchImpl,
          `${bases.openalex}/works/doi:${encodeURIComponent(args.doi!)}`, timeoutMs))
        const work = openAlexWork(data)
        return work === undefined ? [] : [work]
      },
      async () => {
        const data = asRecord(await fetchJson(fetchImpl,
          `${bases.crossref}/works/${encodeURIComponent(args.doi!)}`, timeoutMs))
        const work = crossrefWork(data.message)
        return work === undefined ? [] : [work]
      },
      async () => {
        const data = await fetchJson(fetchImpl,
          `${bases.semanticScholar}/paper/DOI:${encodeURIComponent(args.doi!)}?fields=title,authors,year,venue,externalIds,citationCount,url`,
          timeoutMs)
        const work = semanticScholarWork(data)
        return work === undefined ? [] : [work]
      },
    ], errors)
  }

  const mailto = env.OPENALEX_MAILTO?.trim()
  const mailtoParam = mailto === undefined || mailto === '' ? '' : `&mailto=${encodeURIComponent(mailto)}`
  const s2Headers = env.SEMANTIC_SCHOLAR_API_KEY?.trim()
    ? { 'x-api-key': env.SEMANTIC_SCHOLAR_API_KEY.trim() }
    : {}
  const text = args.query ?? args.author ?? ''
  const works = await firstSuccessful<PaperRecord>([
    async () => {
      const url = args.query !== undefined
        ? `${bases.openalex}/works?search=${encodeURIComponent(text)}&per-page=${limit}${mailtoParam}`
        : `${bases.openalex}/works?search=${encodeURIComponent(text)}&per-page=${limit}${mailtoParam}`
      const data = asRecord(await fetchJson(fetchImpl, url, timeoutMs))
      return asArray(data.results).map(openAlexWork).filter((work): work is PaperRecord => work !== undefined)
    },
    async () => {
      const param = args.query !== undefined ? 'query' : 'query.author'
      const url = `${bases.crossref}/works?${param}=${encodeURIComponent(text)}&rows=${limit}`
      const data = asRecord(await fetchJson(fetchImpl, url, timeoutMs))
      return asArray(asRecord(data.message).items)
        .map(crossrefWork)
        .filter((work): work is PaperRecord => work !== undefined)
    },
    async () => {
      const url = `${bases.semanticScholar}/paper/search?query=${encodeURIComponent(text)}&limit=${limit}`
        + '&fields=title,authors,year,venue,externalIds,citationCount,url'
      const data = asRecord(await fetchJson(fetchImpl, url, timeoutMs, s2Headers))
      return asArray(data.data).map(semanticScholarWork).filter((work): work is PaperRecord => work !== undefined)
    },
  ], errors)
  return works.slice(0, limit)
}

async function searchAuthors(
  author: string,
  limit: number,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  bases: typeof API_BASE,
  errors: string[],
): Promise<AuthorRecord[]> {
  const mailto = env.OPENALEX_MAILTO?.trim()
  const mailtoParam = mailto === undefined || mailto === '' ? '' : `&mailto=${encodeURIComponent(mailto)}`
  const s2Headers = env.SEMANTIC_SCHOLAR_API_KEY?.trim()
    ? { 'x-api-key': env.SEMANTIC_SCHOLAR_API_KEY.trim() }
    : {}
  const authors = await firstSuccessful<AuthorRecord>([
    async () => {
      const data = asRecord(await fetchJson(fetchImpl,
        `${bases.openalex}/authors?search=${encodeURIComponent(author)}&per-page=${limit}${mailtoParam}`, timeoutMs))
      return asArray(data.results).map(openAlexAuthor).filter((entry): entry is AuthorRecord => entry !== undefined)
    },
    async () => {
      const data = asRecord(await fetchJson(fetchImpl,
        `${bases.semanticScholar}/author/search?query=${encodeURIComponent(author)}&limit=${limit}`
        + '&fields=name,affiliations,homepage,paperCount,citationCount,hIndex', timeoutMs, s2Headers))
      return asArray(data.data).map(semanticScholarAuthor)
        .filter((entry): entry is AuthorRecord => entry !== undefined)
    },
  ], errors)
  return authors.slice(0, limit)
}

export async function searchAcademic(rawArgs: WebPaperArgs, deps: WebPaperDeps = {}): Promise<WebPaperOutput> {
  const args = parsePaperArgs(rawArgs)
  const fetchImpl = deps.fetch ?? fetch
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const env = deps.env ?? process.env
  const bases = API_BASE
  const errors: string[] = []
  const works = await searchWorks(args, args.limit, fetchImpl, timeoutMs, env, bases, errors)
  const authors = args.author === undefined
    ? []
    : await searchAuthors(args.author, args.limit, fetchImpl, timeoutMs, env, bases, errors)
  if (works.length === 0 && authors.length === 0) {
    const detail = errors.length > 0 ? `：${errors.slice(0, 3).join('；')}` : ''
    throw new Error(`学术 API 未返回结果${detail}；请更换关键词、改用其他来源或如实告知用户，不要重复抓取同一 URL。`)
  }
  const notes: string[] = []
  if (args.author !== undefined) {
    notes.push('作者元数据与论文引用记录分列：论文条目不等于作者身份信息。')
  }
  return {
    ...args.query === undefined ? {} : { query: args.query },
    ...args.doi === undefined ? {} : { doi: args.doi },
    ...args.author === undefined ? {} : { author: args.author },
    works: dedupeWorks(works),
    authors,
    ...notes.length === 0 ? {} : { notes },
  }
}

export function formatPaperOutput(value: WebPaperOutput, maxChars = MAX_OUTPUT_CHARS): string {
  const header = [EXTERNAL_WEB_CONTENT_NOTICE, '# Academic metadata']
  if (value.query !== undefined) header.push(`Query: ${value.query}`)
  if (value.doi !== undefined) header.push(`DOI: ${value.doi}`)
  if (value.author !== undefined) header.push(`Author search: ${value.author}`)
  const parts: string[] = [header.join('\n')]
  if (value.works.length === 0) {
    parts.push('## 论文引用记录\n(no works returned)')
  } else {
    const lines = value.works.map((work) => {
      const details = [
        work.year === undefined ? undefined : String(work.year),
        work.authors.length === 0 ? undefined : work.authors.join(', '),
        work.venue,
        work.doi === undefined ? undefined : `DOI: ${work.doi}`,
        work.citedBy === undefined ? undefined : `cited by ${work.citedBy}`,
        `source: ${work.source}`,
      ].filter((entry): entry is string => entry !== undefined && entry !== '')
      return `- ${work.title} — ${details.join(' | ')}${work.url === undefined ? '' : ` — ${work.url}`}`
    })
    parts.push(`## 论文引用记录（仅论文条目，不等于作者身份信息）\n${lines.join('\n')}`)
  }
  if (value.authors.length > 0) {
    const lines = value.authors.map((author) => {
      const details = [
        author.affiliations.length === 0 ? undefined : author.affiliations.join(' / '),
        author.worksCount === undefined ? undefined : `works: ${author.worksCount}`,
        author.citedByCount === undefined ? undefined : `cited by: ${author.citedByCount}`,
        author.hIndex === undefined ? undefined : `h-index: ${author.hIndex}`,
        author.orcid === undefined ? undefined : `ORCID: ${author.orcid}`,
        author.homepage,
        `source: ${author.source}`,
      ].filter((entry): entry is string => entry !== undefined && entry !== '')
      return `- ${author.name} — ${details.join(' | ')}`
    })
    parts.push(`## 作者元数据（机构/作品数/被引）\n${lines.join('\n')}`)
  }
  if (value.notes !== undefined && value.notes.length > 0) parts.push(`说明：${value.notes.join(' ')}`)
  return truncateWithoutSplittingSurrogatePair(parts.join('\n\n'), maxChars)
}

export function presentPaperCall(args: WebPaperArgs): GenericCallView {
  return {
    card: 'generic',
    title: args.doi ?? args.query ?? args.author ?? 'academic',
    kind: 'search',
    rawInput: JSON.stringify(args),
  }
}

export function applyWebPaperTool(ctx: Context, timeoutMs: number, deps: WebPaperDeps = {}): void {
  ctx.systemPrompt.section({
    name: 'tool:web-paper',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_PAPER'),
    text: ({ scope, toolSet }) => ctx.tools.get('web-paper', scope, toolSet) === undefined
      ? ''
      : 'web-paper queries free scholarly APIs (OpenAlex, Crossref, Semantic Scholar) for DOI, paper, and author metadata. Prefer it over scraping ScienceDirect, ACM, ResearchGate, or CNKI pages, which are often login-walled; author profiles and citation records are returned separately, so do not present a paper list as proof of an author\'s identity fields.',
  })
  ctx.tools.register(defineTool({
    name: 'web-paper',
    description: 'Query OpenAlex/Crossref/Semantic Scholar for paper metadata by DOI, title/keywords, or author. Returns citation records and author profiles separately.',
    parameters: {
      query: { type: 'string', description: 'Title, topic, or keyword query.' },
      doi: { type: 'string', description: 'Exact DOI to resolve (preferred when known).' },
      author: { type: 'string', description: 'Author name to search; also returns matching author profile metadata.' },
      limit: { type: 'integer', description: `Maximum results per section (1-${MAX_LIMIT}); defaults to ${DEFAULT_LIMIT}.` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string' },
          doi: { type: 'string' },
          author: { type: 'string' },
          works: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true },
                authors: { type: 'array', required: true, items: { type: 'string' } },
                year: { type: 'integer' },
                venue: { type: 'string' },
                doi: { type: 'string' },
                url: { type: 'string' },
                citedBy: { type: 'integer' },
                type: { type: 'string' },
                source: { type: 'string', required: true },
              },
            },
          },
          authors: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                affiliations: { type: 'array', required: true, items: { type: 'string' } },
                worksCount: { type: 'integer' },
                citedByCount: { type: 'integer' },
                hIndex: { type: 'integer' },
                orcid: { type: 'string' },
                homepage: { type: 'string' },
                source: { type: 'string', required: true },
              },
            },
          },
          notes: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatPaperOutput(value as WebPaperOutput) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(rawArgs) {
      return await searchAcademic(rawArgs as WebPaperArgs, deps)
    },
    presentCall: presentPaperCall,
  }))
}
