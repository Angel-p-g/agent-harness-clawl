import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import {
  FETCH_WALL_MESSAGE,
  MAX_FETCH_WALL_NOTICES,
  MAX_PROGRESS_NUDGES,
  PROGRESS_ANGLE_MESSAGE,
  PROGRESS_NUDGE_AFTER_SEARCHES,
  PROGRESS_STOP_MESSAGE,
  SearchProgressMonitor,
  normalizeProgressQuery,
} from '../packages/web/tool-web/src/index.ts'

const success = { isError: false, value: {}, content: [] } as unknown as ToolExecutionResult

function pageResult(pageKind: string): ToolExecutionResult {
  return {
    isError: false,
    value: {},
    content: [],
    meta: { url: 'https://example.com/a', statusCode: 200, truncated: false, pageKind },
  } as unknown as ToolExecutionResult
}

function call(
  name: string,
  queries: string[] = [],
  sessionId = 'session-1',
): Pick<ToolExecution, 'name' | 'arguments' | 'agent'> {
  return {
    name,
    arguments: { queries },
    agent: { session: { id: sessionId } },
  } as unknown as Pick<ToolExecution, 'name' | 'arguments' | 'agent'>
}

function text(message: { content: readonly unknown[] } | undefined): string {
  if (message === undefined) return ''
  return message.content
    .map(block => (block as { type?: string; text?: string }).type === 'text' ? (block as { text: string }).text : '')
    .join('')
}

test('stop and wall notices name the failure class and next answer/action', () => {
  assert.match(PROGRESS_STOP_MESSAGE, /推断（置信度：中\/低）/u)
  assert.match(FETCH_WALL_MESSAGE, /被归类为登录墙、人机验证或错误\/访问受限页/u)
  assert.match(FETCH_WALL_MESSAGE, /不要重试该页面、同域名其他页面/u)
})

test('normalizes whitespace and case for repeat detection', () => {
  assert.equal(normalizeProgressQuery('  River   Town '), 'river town')
})

test('asks for a new angle after the configured number of research rounds', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  for (let round = 0; round < PROGRESS_NUDGE_AFTER_SEARCHES - 1; round++) {
    assert.equal(monitor.observe(call('web-search', [`query ${round}`]), success), undefined)
  }
  const notice = monitor.observe(call('web-search', ['query last']), success)
  assert.equal(text(notice), PROGRESS_ANGLE_MESSAGE)
  assert.equal(notice?.source.kind, 'web-search-progress')

  assert.equal(monitor.observe(call('web-fetch'), success), undefined, 'the angle notice fires once')
})

test('a repeated query interrupts before the round threshold', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  assert.equal(monitor.observe(call('web-search', ['Same Query']), success), undefined)
  const notice = monitor.observe(call('web-evidence', [' same   query ']), success)
  assert.equal(text(notice), PROGRESS_ANGLE_MESSAGE)
})

test('caps the notices and asks the agent to answer at the call threshold', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  monitor.observe(call('web-search', ['one']), success)
  monitor.observe(call('web-search', ['two']), success)
  monitor.observe(call('web-search', ['three']), success)

  let stop
  for (let index = 4; index <= 8; index++) {
    const notice = monitor.observe(call('web-fetch'), success)
    if (index === 8) stop = notice
  }
  assert.equal(text(stop), PROGRESS_STOP_MESSAGE)
  assert.equal(monitor.observe(call('web-fetch'), success), undefined, `at most ${MAX_PROGRESS_NUDGES} notices per turn`)
})

test('ignores non-web tools and calls without a session, and resets per turn', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  for (let round = 0; round < PROGRESS_NUDGE_AFTER_SEARCHES; round++) {
    assert.equal(monitor.observe(call('read'), success), undefined)
  }
  assert.equal(monitor.observe({ name: 'web-search', arguments: { queries: ['x'] } } as unknown as Pick<ToolExecution, 'name' | 'arguments' | 'agent'>, success), undefined)

  monitor.startTurn('session-1')
  for (let round = 0; round < PROGRESS_NUDGE_AFTER_SEARCHES - 1; round++) {
    assert.equal(monitor.observe(call('web-search', [`fresh ${round}`]), success), undefined)
  }
  assert.equal(text(monitor.observe(call('web-search', ['fresh last']), success)), PROGRESS_ANGLE_MESSAGE)
})

test('accepts tighter thresholds without changing the defaults', () => {
  const monitor = new SearchProgressMonitor(2, 4)
  monitor.startTurn('session-1')

  assert.equal(monitor.observe(call('web-search', ['one']), success), undefined)
  assert.equal(text(monitor.observe(call('web-search', ['two']), success)), PROGRESS_ANGLE_MESSAGE)
  assert.equal(monitor.observe(call('web-fetch'), success), undefined, 'third web call is below the stop threshold')
  assert.equal(text(monitor.observe(call('web-fetch'), success)), PROGRESS_STOP_MESSAGE, 'fourth web call')
})

test('defaults still keep the built-in thresholds', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  for (let round = 0; round < PROGRESS_NUDGE_AFTER_SEARCHES - 1; round++) {
    assert.equal(monitor.observe(call('web-search', [`q ${round}`]), success), undefined)
  }
  assert.equal(monitor.observe(call('web-fetch'), success), undefined, 'a fetch does not cross the research threshold')
  assert.equal(text(monitor.observe(call('web-search', ['q last']), success)), PROGRESS_ANGLE_MESSAGE)
})

test('a fetch that lands on a wall page asks the agent to switch sources once per turn', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  const notice = monitor.observe(call('web-fetch'), pageResult('login'))
  assert.equal(text(notice), FETCH_WALL_MESSAGE)
  assert.equal(notice?.source.kind, 'web-search-progress')
  assert.equal(monitor.observe(call('web-fetch'), pageResult('captcha')), undefined, `at most ${MAX_FETCH_WALL_NOTICES} wall notices per turn`)

  monitor.startTurn('session-1')
  assert.equal(text(monitor.observe(call('web-fetch'), pageResult('error'))), FETCH_WALL_MESSAGE, 'a fresh turn restores the budget')
})

test('article pages and tool failures do not trigger the wall notice', () => {
  const monitor = new SearchProgressMonitor()
  monitor.startTurn('session-1')

  assert.equal(monitor.observe(call('web-fetch'), pageResult('article')), undefined)
  assert.equal(monitor.observe(call('web-fetch'), pageResult('table')), undefined)
  const failure = { isError: true, error: { message: 'boom' }, content: [] } as unknown as ToolExecutionResult
  assert.equal(monitor.observe(call('web-fetch'), failure), undefined)
  assert.equal(text(monitor.observe(call('web-fetch'), pageResult('captcha'))), FETCH_WALL_MESSAGE, 'the budget survives non-wall results')
})
