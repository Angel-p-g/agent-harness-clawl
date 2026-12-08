import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateSessions,
  analyzeSession,
  classifyError,
  extractUrls,
  formatAggregate,
  normalizeUrl,
  parseSessionText,
} from '../scripts/trace-report.ts'

let seq = 0

function event(type: string, data: Record<string, unknown>): string {
  seq += 1
  return JSON.stringify({ record: 'event', event: { type, seq, time: 0, data } })
}

function textResult(toolCallId: string, text: string, isError = false): string {
  return event('tool/result', {
    message: {
      role: 'tool',
      toolCallId,
      isError,
      content: [{ type: 'text', text }],
    },
  })
}

function log(): string {
  seq = 0
  return [
    JSON.stringify({ record: 'header', header: { id: 's1', cwd: '/tmp', createdAt: 1 } }),
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 0 }),
    event('tool/call', { callId: 'c1', name: 'web-search', arguments: JSON.stringify({ queries: ['q', 'q2', 'q'] }) }),
    textResult('c1', 'Sources: https://a.com/x#part https://b.com/y https://a.com/x'),
    event('assistant/message', { turn: 1, step: 0, usage: { inputTokens: 1000, outputTokens: 100 } }),
    event('step/start', { turn: 1, step: 1 }),
    event('tool/call', { callId: 'c2', name: 'web-fetch', arguments: JSON.stringify({ url: 'https://a.com/x' }) }),
    event('tool/call', { callId: 'c3', name: 'web-fetch', arguments: JSON.stringify({ url: 'https://a.com/x' }) }),
    textResult('c2', 'Fetched https://a.com/x (HTTP 200) External web content '.padEnd(500, 'x')),
    textResult('c3', 'Error: 该网页你已经抓取过，请勿重复抓取，请基于现有信息作答或放弃。', true),
    event('assistant/message', { turn: 1, step: 1, usage: { inputTokens: 3000, cacheReadTokens: 500, outputTokens: 200 } }),
  ].join('\n')
}

test('parses newline-delimited records and skips a torn line', () => {
  const records = parseSessionText(`${log()}\n{"record":"event","eve`)
  assert.equal(records.length, 12)
  assert.equal(records[0]?.record, 'header')
})

test('aggregates usage, tools, duplicates, and context growth', () => {
  const analysis = analyzeSession(parseSessionText(log()))

  assert.equal(analysis.id, 's1')
  assert.equal(analysis.turns, 1)
  assert.equal(analysis.steps, 2)
  assert.deepEqual(analysis.usage.map(entry => entry.promptTokens), [1000, 3500])
  assert.equal(analysis.tools.get('web-search')?.calls, 1)
  assert.equal(analysis.tools.get('web-fetch')?.calls, 2)
  assert.equal(analysis.tools.get('web-fetch')?.errors, 1)
  assert.equal(analysis.fetchedUrls.get('https://a.com/x'), 2)
  assert.equal(analysis.queries.get('q'), 2)
  assert.equal(analysis.resultUrls.get('https://a.com/x'), 2)
  assert.equal(analysis.errorCodes.get('DUPLICATE_FETCH'), 1)

  const aggregate = aggregateSessions([analysis], 5)
  assert.equal(aggregate.toolCalls, 3)
  assert.equal(aggregate.errors, 1)
  assert.equal(aggregate.promptTokens, 4500)
  assert.equal(aggregate.cacheReadTokens, 500)
  assert.equal(aggregate.outputTokens, 300)
  assert.equal(aggregate.duplicateFetchAttempts, 1)
  assert.equal(aggregate.duplicateResultUrls, 1)
  assert.equal(aggregate.duplicateQueries, 1)
  assert.equal(aggregate.contextGrowthSum, 2500)
  assert.equal(aggregate.contextGrowthMax, 2500)
  assert.equal(aggregate.topFetchedUrls[0]?.url, 'https://a.com/x')
  assert.equal(aggregate.topQueries[0]?.query, 'q')
  assert.equal(aggregate.topSessions[0]?.id, 's1')

  const rendered = formatAggregate(aggregate, 5)
  assert.match(rendered, /prompt=4,500/u)
  assert.match(rendered, /Cache: read=500/u)
  assert.match(rendered, /DUPLICATE_FETCH/u)
  assert.match(rendered, /Sessions by prompt tokens/u)
})

test('normalizes URLs and extracts unique links from text', () => {
  assert.equal(normalizeUrl('https://a.com/x#frag'), 'https://a.com/x')
  assert.equal(normalizeUrl('https://a.com/x.'), 'https://a.com/x')
  assert.deepEqual(extractUrls('see https://a.com/x, https://b.com/y and https://a.com/x#z'), ['https://a.com/x', 'https://b.com/y'])
})

test('classifies the failure messages models actually receive', () => {
  assert.equal(classifyError('Error: 该网页你已经抓取过，请勿重复抓取'), 'DUPLICATE_FETCH')
  assert.equal(classifyError('Error: 该网页已抓取失败 2 次，已停止重试'), 'RETRY_EXHAUSTED')
  assert.equal(classifyError('Error: unsupported content type "application/pdf"'), 'UNSUPPORTED_CONTENT_TYPE')
  assert.equal(classifyError('{"status":"error","message":"正文抓取失败，可能遇到反爬"}'), 'EXTRACTION_FAILED')
  assert.equal(classifyError('Error: web fetch failed: TypeError: fetch failed'), 'FETCH_FAILED')
  assert.equal(classifyError('cross-origin redirect to https://x'), 'REDIRECT')
  assert.equal(classifyError('Error: invalid URL: x'), 'INVALID_URL')
  assert.equal(classifyError('WEB_BROWSER_DENIED: policy'), 'WEB_BROWSER_DENIED')
  assert.equal(classifyError('something else'), 'OTHER')
})
