/**
 * Read-only trace report over persisted session logs. Answers the questions
 * that decide whether research fan-out is worth its cost: how many input
 * tokens each step burns, how much tool text flows back, which URLs and
 * queries repeat, and which calls fail.
 *
 * Usage: node --import tsx scripts/trace-report.ts [--dir DIR] [--top N] [--json] [session-id...]
 */

import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** One persisted record: a session header, or an event. */
interface SessionRecord {
  readonly record?: string
  readonly header?: { readonly id?: string; readonly cwd?: string; readonly createdAt?: number }
  readonly event?: {
    readonly type?: string
    readonly data?: {
      readonly turn?: number
      readonly step?: number
      readonly usage?: Usage
      readonly name?: string
      readonly arguments?: string
      readonly callId?: string
      readonly message?: {
        readonly toolCallId?: string
        readonly isError?: boolean
        readonly content?: Array<{ readonly type?: string; readonly text?: string }>
      }
    }
  }
}

interface Usage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
}

interface ToolStat {
  calls: number
  errors: number
  resultChars: number
  maxChars: number
}

interface ResultInfo {
  readonly name: string
  readonly chars: number
  readonly isError: boolean
  readonly text: string
}

interface StepUsage {
  readonly turn: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly promptTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** Everything the report needs from one session. */
export interface SessionAnalysis {
  id: string
  cwd: string | undefined
  createdAt: number | undefined
  turns: number
  steps: number
  readonly usage: StepUsage[]
  readonly tools: Map<string, ToolStat>
  readonly results: ResultInfo[]
  readonly fetchedUrls: Map<string, number>
  readonly queries: Map<string, number>
  readonly resultUrls: Map<string, number>
  readonly errorCodes: Map<string, number>
  readonly repeatedCalls: Map<string, number>
}

/** Normalize a URL for duplicate detection: drop the fragment and trailing punctuation. */
export function normalizeUrl(raw: string): string {
  const trimmed = raw.replace(/[.,;:!?]+$/u, '')
  try {
    const url = new URL(trimmed)
    url.hash = ''
    return url.href
  } catch {
    return trimmed
  }
}

/** Extract unique URLs from arbitrary text. */
export function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s)\]"'<>]+/gu) ?? []
  return [...new Set(matches.map(normalizeUrl))]
}

/** Stable label for a failed tool result, grouped by the failure the model actually saw. */
export function classifyError(text: string): string {
  const code = text.match(/WEB_[A-Z_]+/u)?.[0]
  if (code !== undefined) return code
  if (/请勿重复抓取/u.test(text)) return 'DUPLICATE_FETCH'
  if (/已抓取失败 \d+ 次/u.test(text)) return 'RETRY_EXHAUSTED'
  if (/unsupported content type/u.test(text)) return 'UNSUPPORTED_CONTENT_TYPE'
  if (/正文抓取失败/u.test(text)) return 'EXTRACTION_FAILED'
  if (/invalid URL/u.test(text)) return 'INVALID_URL'
  if (/redirect/u.test(text)) return 'REDIRECT'
  if (/fetch failed|Failed to fetch|network/iu.test(text)) return 'FETCH_FAILED'
  return 'OTHER'
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: string }>)
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('\n')
}

function usageTotals(usage: Usage): { input: number; output: number; prompt: number; cacheRead: number; cacheWrite: number } {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  const input = usage.inputTokens ?? 0
  return { input, output: usage.outputTokens ?? 0, prompt: input + cacheRead + cacheWrite, cacheRead, cacheWrite }
}

/** Analyze one parsed session log. */
export function analyzeSession(records: Iterable<SessionRecord>): SessionAnalysis {
  let id = 'unknown'
  let cwd: string | undefined
  let createdAt: number | undefined
  const calls = new Map<string, { name: string; args: string }>()
  const analysis: SessionAnalysis = {
    id,
    cwd,
    createdAt,
    turns: 0,
    steps: 0,
    usage: [],
    tools: new Map(),
    results: [],
    fetchedUrls: new Map(),
    queries: new Map(),
    resultUrls: new Map(),
    errorCodes: new Map(),
    repeatedCalls: new Map(),
  }
  const callSignatures = new Map<string, number>()

  for (const record of records) {
    if (record.record === 'header') {
      id = record.header?.id ?? id
      cwd = record.header?.cwd
      createdAt = record.header?.createdAt
      continue
    }
    if (record.record !== 'event') continue
    const event = record.event
    const data = event?.data
    if (event?.type === 'turn/start') analysis.turns += 1
    if (event?.type === 'step/start') analysis.steps += 1
    if (event?.type === 'assistant/message' && data?.usage !== undefined) {
      const totals = usageTotals(data.usage)
      analysis.usage.push({
        turn: data.turn ?? 0,
        inputTokens: totals.input,
        outputTokens: totals.output,
        promptTokens: totals.prompt,
        cacheReadTokens: totals.cacheRead,
        cacheWriteTokens: totals.cacheWrite,
      })
    }
    if (event?.type === 'tool/call' && typeof data?.name === 'string') {
      const args = data.arguments ?? ''
      calls.set(data.callId ?? '', { name: data.name, args })
      const signature = `${data.name} ${args}`
      callSignatures.set(signature, (callSignatures.get(signature) ?? 0) + 1)
      const stat = analysis.tools.get(data.name) ?? { calls: 0, errors: 0, resultChars: 0, maxChars: 0 }
      stat.calls += 1
      analysis.tools.set(data.name, stat)

      const parsed = parseArguments(args)
      if (data.name === 'web-search' && Array.isArray(parsed?.queries)) {
        for (const query of parsed.queries) {
          if (typeof query === 'string') analysis.queries.set(query, (analysis.queries.get(query) ?? 0) + 1)
        }
      }
      if (data.name === 'web-fetch' && typeof parsed?.url === 'string') {
        const url = normalizeUrl(parsed.url)
        analysis.fetchedUrls.set(url, (analysis.fetchedUrls.get(url) ?? 0) + 1)
      }
      if (data.name === 'web-browser' && typeof parsed?.url === 'string'
        && (parsed.action === 'open' || parsed.action === 'login')) {
        const url = normalizeUrl(parsed.url)
        analysis.fetchedUrls.set(url, (analysis.fetchedUrls.get(url) ?? 0) + 1)
      }
    }
    if (event?.type === 'tool/result' && data?.message !== undefined) {
      const callId = data.message.toolCallId ?? ''
      const name = calls.get(callId)?.name ?? 'unknown'
      const text = contentText(data.message.content)
      const isError = data.message.isError === true
      const stat = analysis.tools.get(name) ?? { calls: 0, errors: 0, resultChars: 0, maxChars: 0 }
      stat.errors += isError ? 1 : 0
      stat.resultChars += text.length
      stat.maxChars = Math.max(stat.maxChars, text.length)
      analysis.tools.set(name, stat)
      analysis.results.push({ name, chars: text.length, isError, text })
      for (const url of extractUrls(text)) {
        analysis.resultUrls.set(url, (analysis.resultUrls.get(url) ?? 0) + 1)
      }
      if (isError) {
        const code = classifyError(text)
        analysis.errorCodes.set(code, (analysis.errorCodes.get(code) ?? 0) + 1)
      }
    }
  }

  analysis.id = id
  analysis.cwd = cwd
  analysis.createdAt = createdAt
  for (const [signature, count] of callSignatures) {
    if (count > 1) analysis.repeatedCalls.set(signature, count)
  }
  return analysis
}

/** Parse the newline-delimited JSON records of one session log. */
export function parseSessionText(text: string): SessionRecord[] {
  const records: SessionRecord[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      records.push(JSON.parse(line) as SessionRecord)
    } catch {
      // A torn trailing line is expected after a crash; skip it.
    }
  }
  return records
}

function parseArguments(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Sum usage and per-tool stats across sessions. */
export interface Aggregate {
  sessions: number
  turns: number
  steps: number
  toolCalls: number
  errors: number
  promptTokens: number
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  resultChars: number
  resultCharsP50: number
  resultCharsP90: number
  resultCharsP99: number
  duplicateFetchAttempts: number
  duplicateResultUrls: number
  duplicateQueries: number
  contextGrowthSum: number
  contextGrowthTurns: number
  contextGrowthMax: number
  readonly tools: Map<string, ToolStat>
  readonly topResults: Array<{ session: string; name: string; chars: number; preview: string }>
  readonly topFetchedUrls: Array<{ url: string; attempts: number }>
  readonly topResultUrls: Array<{ url: string; occurrences: number }>
  readonly topQueries: Array<{ query: string; count: number }>
  readonly topSessions: Array<{ id: string; turns: number; steps: number; promptTokens: number; outputTokens: number; resultChars: number; toolCalls: number; errors: number }>
  readonly errorCodes: Map<string, number>
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0
}

/** Aggregate a set of analyzed sessions. `top` bounds each leaderboard. */
export function aggregateSessions(sessions: readonly SessionAnalysis[], top = 10): Aggregate {
  const tools = new Map<string, ToolStat>()
  const errorCodes = new Map<string, number>()
  const fetched = new Map<string, number>()
  const resultUrls = new Map<string, number>()
  const queries = new Map<string, number>()
  const allChars: number[] = []
  let turns = 0
  let steps = 0
  let toolCalls = 0
  let errors = 0
  let promptTokens = 0
  let uncachedInputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let resultChars = 0
  let duplicateFetchAttempts = 0
  let duplicateResultUrls = 0
  let duplicateQueries = 0
  let contextGrowthSum = 0
  let contextGrowthTurns = 0
  let contextGrowthMax = 0
  const topResults: Aggregate['topResults'] = []
  const topSessions: Aggregate['topSessions'] = []

  for (const session of sessions) {
    turns += session.turns
    steps += session.steps
    for (const entry of session.usage) {
      promptTokens += entry.promptTokens
      uncachedInputTokens += entry.inputTokens
      cacheReadTokens += entry.cacheReadTokens
      cacheWriteTokens += entry.cacheWriteTokens
      outputTokens += entry.outputTokens
    }
    const byTurn = new Map<number, StepUsage[]>()
    for (const entry of session.usage) {
      const list = byTurn.get(entry.turn) ?? []
      list.push(entry)
      byTurn.set(entry.turn, list)
    }
    for (const list of byTurn.values()) {
      const first = list[0]
      const last = list.at(-1)
      if (first === undefined || last === undefined || list.length < 2) continue
      const growth = last.promptTokens - first.promptTokens
      contextGrowthSum += growth
      contextGrowthTurns += 1
      contextGrowthMax = Math.max(contextGrowthMax, growth)
    }

    for (const [name, stat] of session.tools) {
      const total = tools.get(name) ?? { calls: 0, errors: 0, resultChars: 0, maxChars: 0 }
      total.calls += stat.calls
      total.errors += stat.errors
      total.resultChars += stat.resultChars
      total.maxChars = Math.max(total.maxChars, stat.maxChars)
      tools.set(name, total)
      toolCalls += stat.calls
      errors += stat.errors
    }
    for (const [code, count] of session.errorCodes) errorCodes.set(code, (errorCodes.get(code) ?? 0) + count)
    for (const [url, count] of session.fetchedUrls) {
      fetched.set(url, (fetched.get(url) ?? 0) + count)
      if (count > 1) duplicateFetchAttempts += count - 1
    }
    for (const [url, count] of session.resultUrls) {
      resultUrls.set(url, (resultUrls.get(url) ?? 0) + count)
      if (count > 1) duplicateResultUrls += count - 1
    }
    for (const [query, count] of session.queries) {
      queries.set(query, (queries.get(query) ?? 0) + count)
      if (count > 1) duplicateQueries += count - 1
    }
    for (const result of session.results) {
      resultChars += result.chars
      allChars.push(result.chars)
      topResults.push({
        session: session.id,
        name: result.name,
        chars: result.chars,
        preview: result.text.replace(/\s+/gu, ' ').slice(0, 120),
      })
    }
    topSessions.push({
      id: session.id,
      turns: session.turns,
      steps: session.steps,
      promptTokens: session.usage.reduce((sum, entry) => sum + entry.promptTokens, 0),
      outputTokens: session.usage.reduce((sum, entry) => sum + entry.outputTokens, 0),
      resultChars: session.results.reduce((sum, result) => sum + result.chars, 0),
      toolCalls: [...session.tools.values()].reduce((sum, stat) => sum + stat.calls, 0),
      errors: [...session.tools.values()].reduce((sum, stat) => sum + stat.errors, 0),
    })
  }

  allChars.sort((left, right) => left - right)
  return {
    sessions: sessions.length,
    turns,
    steps,
    toolCalls,
    errors,
    promptTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    resultChars,
    resultCharsP50: percentile(allChars, 0.5),
    resultCharsP90: percentile(allChars, 0.9),
    resultCharsP99: percentile(allChars, 0.99),
    duplicateFetchAttempts,
    duplicateResultUrls,
    duplicateQueries,
    contextGrowthSum,
    contextGrowthTurns,
    contextGrowthMax,
    tools,
    topResults: topResults.sort((left, right) => right.chars - left.chars).slice(0, top),
    topFetchedUrls: [...fetched.entries()]
      .map(([url, attempts]) => ({ url, attempts }))
      .filter(entry => entry.attempts > 1)
      .sort((left, right) => right.attempts - left.attempts)
      .slice(0, top),
    topResultUrls: [...resultUrls.entries()]
      .map(([url, occurrences]) => ({ url, occurrences }))
      .filter(entry => entry.occurrences > 1)
      .sort((left, right) => right.occurrences - left.occurrences)
      .slice(0, top),
    topQueries: [...queries.entries()]
      .map(([query, count]) => ({ query, count }))
      .filter(entry => entry.count > 1)
      .sort((left, right) => right.count - left.count)
      .slice(0, top),
    topSessions: topSessions.sort((left, right) => right.promptTokens - left.promptTokens).slice(0, top),
    errorCodes,
  }
}

/** Render the aggregate report as text. */
export function formatAggregate(aggregate: Aggregate, top: number): string {
  const lines: string[] = []
  const rate = aggregate.toolCalls === 0 ? 0 : aggregate.errors / aggregate.toolCalls
  lines.push(`Sessions: ${aggregate.sessions}  turns: ${aggregate.turns}  steps: ${aggregate.steps}  tool calls: ${aggregate.toolCalls}  errors: ${aggregate.errors} (${(rate * 100).toFixed(1)}%)`)
  lines.push(`Tokens: prompt=${fmt(aggregate.promptTokens)} (uncached ${fmt(aggregate.uncachedInputTokens)})  output=${fmt(aggregate.outputTokens)}  per step=${fmt(aggregate.steps === 0 ? 0 : Math.round(aggregate.promptTokens / aggregate.steps))}`)
  const cacheShare = aggregate.promptTokens === 0 ? 0 : aggregate.cacheReadTokens / aggregate.promptTokens
  lines.push(`Cache: read=${fmt(aggregate.cacheReadTokens)} write=${fmt(aggregate.cacheWriteTokens)} (${(cacheShare * 100).toFixed(1)}% of prompt)`)
  lines.push(`Tool result text: total=${fmt(aggregate.resultChars)} chars  p50=${fmt(aggregate.resultCharsP50)}  p90=${fmt(aggregate.resultCharsP90)}  p99=${fmt(aggregate.resultCharsP99)}`)
  if (aggregate.contextGrowthTurns > 0) {
    const average = Math.round(aggregate.contextGrowthSum / aggregate.contextGrowthTurns)
    lines.push(`Context growth within turns: avg +${fmt(average)} prompt tokens, max +${fmt(aggregate.contextGrowthMax)} over ${aggregate.contextGrowthTurns} turns`)
  }
  lines.push(`Duplicates: web-fetch attempts ${aggregate.duplicateFetchAttempts}, repeated result URLs ${aggregate.duplicateResultUrls}, repeated queries ${aggregate.duplicateQueries}`)

  if (aggregate.tools.size > 0) {
    lines.push('', 'Tools (calls / errors / result chars):')
    for (const [name, stat] of [...aggregate.tools.entries()].sort((left, right) => right[1].resultChars - left[1].resultChars)) {
      lines.push(`  ${name.padEnd(16)} ${String(stat.calls).padStart(4)} / ${String(stat.errors).padStart(3)} / ${fmt(stat.resultChars)} (max ${fmt(stat.maxChars)})`)
    }
  }
  if (aggregate.errorCodes.size > 0) {
    lines.push('', 'Error codes:')
    for (const [code, count] of [...aggregate.errorCodes.entries()].sort((left, right) => right[1] - left[1])) {
      lines.push(`  ${code.padEnd(32)} ${count}`)
    }
  }
  if (aggregate.topResults.length > 0) {
    lines.push('', `Largest tool results (top ${top}):`)
    for (const result of aggregate.topResults) {
      lines.push(`  ${fmt(result.chars).padStart(8)}  ${result.name.padEnd(12)} ${result.session.slice(0, 20)}  ${result.preview}`)
    }
  }
  if (aggregate.topFetchedUrls.length > 0) {
    lines.push('', 'Repeated fetch targets:')
    for (const entry of aggregate.topFetchedUrls) lines.push(`  ${String(entry.attempts).padStart(3)}x ${entry.url}`)
  }
  if (aggregate.topResultUrls.length > 0) {
    lines.push('', 'URLs appearing in multiple results:')
    for (const entry of aggregate.topResultUrls) lines.push(`  ${String(entry.occurrences).padStart(3)}x ${entry.url}`)
  }
  if (aggregate.topQueries.length > 0) {
    lines.push('', 'Repeated queries:')
    for (const entry of aggregate.topQueries) lines.push(`  ${String(entry.count).padStart(3)}x ${entry.query}`)
  }
  if (aggregate.topSessions.length > 0) {
    lines.push('', `Sessions by prompt tokens (top ${top}):`)
    lines.push('  id                            turns steps   prompt    output  tool chars  calls errors')
    for (const entry of aggregate.topSessions) {
      lines.push(`  ${entry.id.slice(0, 28).padEnd(28)} ${String(entry.turns).padStart(5)} ${String(entry.steps).padStart(5)} ${fmt(entry.promptTokens).padStart(8)} ${fmt(entry.outputTokens).padStart(9)} ${fmt(entry.resultChars).padStart(11)} ${String(entry.toolCalls).padStart(6)} ${String(entry.errors).padStart(6)}`)
    }
  }
  return lines.join('\n')
}

function fmt(value: number): string {
  return value.toLocaleString('en-US')
}

function loadSessions(directory: string, ids: readonly string[]): SessionAnalysis[] {
  const selected = ids.length === 0
    ? readdirSync(directory).filter(file => file.endsWith('.jsonl')).map(file => path.join(directory, file))
    : ids.map((id) => {
      const direct = path.resolve(id)
      return direct.endsWith('.jsonl') ? direct : path.join(directory, `${Buffer.from(id).toString('base64url')}.jsonl`)
    })
  return selected.map(file => analyzeSession(parseSessionText(readFileSync(file, 'utf8'))))
}

interface CliOptions {
  readonly directory: string
  readonly top: number
  readonly json: boolean
  readonly ids: string[]
}

function parseCli(argv: readonly string[]): CliOptions {
  let directory = path.join(homedir(), '.dsh', 'sessions')
  let top = 10
  let json = false
  const ids: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string
    if (arg === '--dir') directory = argv[++index] as string
    else if (arg === '--top') top = Number(argv[++index])
    else if (arg === '--json') json = true
    else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`)
    else ids.push(arg)
  }
  if (!Number.isInteger(top) || top < 1) throw new Error('--top must be a positive integer')
  return { directory, top, json, ids }
}

function mapEntries<V>(map: Map<string, V>): Array<[string, V]> {
  return [...map.entries()]
}

function toJson(sessions: readonly SessionAnalysis[], aggregate: Aggregate): unknown {
  const toolEntries = mapEntries
  return {
    aggregate: { ...aggregate, tools: toolEntries(aggregate.tools), errorCodes: toolEntries(aggregate.errorCodes) },
    sessions: sessions.map(session => ({
      id: session.id,
      cwd: session.cwd,
      turns: session.turns,
      steps: session.steps,
      usage: session.usage,
      tools: toolEntries(session.tools),
      results: session.results.map(({ text: _text, ...rest }) => rest),
      fetchedUrls: toolEntries(session.fetchedUrls),
      queries: toolEntries(session.queries),
      resultUrls: toolEntries(session.resultUrls),
      errorCodes: toolEntries(session.errorCodes),
      repeatedCalls: toolEntries(session.repeatedCalls),
    })),
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseCli(process.argv.slice(2))
  const sessions = loadSessions(options.directory, options.ids)
  const aggregate = aggregateSessions(sessions, options.top)
  process.stdout.write(`${options.json
    ? JSON.stringify(toJson(sessions, aggregate), null, 2)
    : formatAggregate(aggregate, options.top)}\n`)
}
