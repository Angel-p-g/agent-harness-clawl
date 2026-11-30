import assert from 'node:assert/strict'
import test from 'node:test'
import { ReasoningPrefixFilter, ThinkTagFilter, formatToolCall, splitThink, stripReasoningFiller, stripToolPayloads, toolResultChars } from '../apps/cli/src/present.ts'

test('splitThink moves think tags out of the answer', () => {
  assert.deepEqual(splitThink('前言<think>推理</think>正文'), { text: '前言正文', reasoning: '推理' })
  assert.deepEqual(splitThink('<thinking>只有推理'), { text: '', reasoning: '只有推理' })
  assert.deepEqual(splitThink('没有标签'), { text: '没有标签', reasoning: '' })
})

test('think tags split across deltas are still intercepted', () => {
  const filter = new ThinkTagFilter()
  assert.deepEqual(filter.push('你好 <thi'), { text: '你好 ', reasoning: '' })
  assert.deepEqual(filter.push('nk>内部'), { text: '', reasoning: '内部' })
  assert.deepEqual(filter.push('思考</thi'), { text: '', reasoning: '思考' })
  assert.deepEqual(filter.push('nk> 答案'), { text: ' 答案', reasoning: '' })
  assert.deepEqual(filter.flush(), { text: '', reasoning: '' })
})

test('tool calls render as function-style labels without raw JSON', () => {
  assert.equal(formatToolCall('web-search', '{"queries":["北京天气"]}'), 'web-search(query="北京天气")')
  assert.equal(formatToolCall('web-search', '{"queries":["a","b","c","d"]}'), 'web-search(queries=["a", "b", "c", …])')
  assert.equal(formatToolCall('web-fetch', '{"url":"https://example.com"}'), 'web-fetch(url="https://example.com")')
  assert.equal(formatToolCall('read', '{"path":"/tmp/a.txt","offset":10}'), 'read(path="/tmp/a.txt")')
  assert.equal(formatToolCall('demo', '{"limit":3,"nested":{"a":1}}'), 'demo(limit=3, nested={…})')
  assert.equal(formatToolCall('demo', 'not json'), 'demo()')
})

test('toolResultChars counts visible text only', () => {
  assert.equal(toolResultChars([
    { type: 'text', text: 'abc' },
    { type: 'image' },
    { type: 'text', text: 'de' },
  ]), 5)
})

test('provider tool-call payloads never reach the transcript', () => {
  const payload = JSON.stringify({
    index: 0,
    finish_reason: 'tool_calls',
    delta: {
      role: 'assistant',
      tool_calls: [{
        id: 'call_1',
        index: 0,
        type: 'function',
        function: { name: 'web-search', arguments: '{"queries":["北京天气"]}' },
      }],
    },
  })
  assert.equal(stripToolPayloads(`前言\n${payload}\n结论`), '前言\n\n结论')
  assert.deepEqual(splitThink(`<think>思考</think>\n${payload}\n结论`), {
    text: '\n\n结论',
    reasoning: '思考',
  })
  assert.equal(
    stripToolPayloads(`{"id":"x","choices":[{"finish_reason":"tool_calls","delta":{"tool_calls":[]}}]}`),
    '',
  )
  assert.equal(stripToolPayloads('前言\n{"index":0,"finish_reason":"tool_calls"'), '前言\n')
  assert.equal(stripToolPayloads('前言\n{"index":0,"finish_reason":"tool_'), '前言\n')
  assert.equal(stripToolPayloads('前言\n{"index":0,"finish_reason":"tool_calls","delta":{"tool_calls":[]}}'), '前言\n')
  assert.equal(stripToolPayloads('示例：{"id": 1, "name": "x"}'), '示例：{"id": 1, "name": "x"}')
})

test('stripReasoningFiller removes the habitual opener but keeps real logic', () => {
  assert.equal(stripReasoningFiller('好的，用户想了解GTA6的广告投放。先搜索关键词。'), '先搜索关键词。')
  assert.equal(stripReasoningFiller('好的，我现在需要查一下网易的报道。'), '')
  assert.equal(stripReasoningFiller('好的，我需要确定URL是否有效\n然后调用工具'), '然后调用工具')
  assert.equal(stripReasoningFiller('好的。这句话没有点名用户，保留。'), '好的。这句话没有点名用户，保留。')
  assert.equal(stripReasoningFiller('上一步的结果显示链接有效，直接引用。'), '上一步的结果显示链接有效，直接引用。')
})

test('ReasoningPrefixFilter strips the opener split across deltas', () => {
  const filter = new ReasoningPrefixFilter()
  assert.equal(filter.push('好的，用'), '')
  assert.equal(filter.push('户想了解背景。先'), '先')
  assert.equal(filter.push('继续推理。'), '继续推理。')
  assert.equal(filter.flush(), '')
})

test('ReasoningPrefixFilter passes through when the first clause is not filler', () => {
  const filter = new ReasoningPrefixFilter()
  assert.equal(filter.push('上一步'), '')
  assert.equal(filter.push('的工具结果显示正文有效。后续直接作答。'), '上一步的工具结果显示正文有效。后续直接作答。')
  assert.equal(filter.flush(), '')
})

test('ReasoningPrefixFilter resets between reasoning blocks', () => {
  const filter = new ReasoningPrefixFilter()
  filter.push('好的，用户问了天气。')
  filter.flush()
  filter.reset()
  assert.equal(filter.push('好的，我需要再查一次。'), '')
  assert.equal(filter.push('已确认。'), '已确认。')
  assert.equal(filter.flush(), '')
})
