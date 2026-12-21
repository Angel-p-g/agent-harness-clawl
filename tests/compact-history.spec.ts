import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@dsh-mini/llm'
import type { Message } from '@dsh-mini/llm'
import { compactRequestMessages } from '../packages/core/agent-loop/src/compact-history.ts'

function toolResult(text: string, callId: string, isError = false) {
  return createToolResultMessage({ callId: ToolCallId(callId), content: [{ type: 'text', text }], isError })
}

function fixture(): Message[] {
  return [
    createSystemMessage('系统提示词'),
    createUserMessage({ content: [{ type: 'text', text: '题目：求 19 与 23 的和。' }], source: { kind: 'user' } }),
    createAssistantMessage({ source: { model: 'default', provider: 'openai' }, content: [{ type: 'tool-call', id: ToolCallId('call-1'), name: 'web-search', arguments: '{}' }] }),
    toolResult('a'.repeat(5000), 'call-1'),
    createAssistantMessage({ source: { model: 'default', provider: 'openai' }, content: [{ type: 'tool-call', id: ToolCallId('call-2'), name: 'web-fetch', arguments: '{}' }] }),
    toolResult('b'.repeat(5000), 'call-2'),
    toolResult('失败：HTTP 403', 'call-3', true),
    createAssistantMessage({ source: { model: 'default', provider: 'openai' }, content: [{ type: 'text', text: '答案是 42。' }] }),
  ]
}

test('under-budget history passes through by identity', () => {
  const messages = fixture()
  assert.equal(compactRequestMessages(messages, 100_000), messages)
})

test('an omitted budget disables compaction', () => {
  const messages = fixture()
  assert.equal(compactRequestMessages(messages, undefined), messages)
})

test('over-budget history stubs the oldest tool results first and keeps newest intact', () => {
  const compacted = compactRequestMessages(fixture(), 8_000)
  assert.notEqual(compacted, undefined)
  const texts = compacted.map(message => message.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
  assert.ok(texts.some(text => text.includes('早前工具结果已省略') && text.startsWith('[')), 'an old result is stubbed')
  assert.ok(texts.some(text => text.length > 4_000), 'the newest large result stays intact')
  assert.ok(texts.some(text => text.includes('失败：HTTP 403')), 'error results are never stubbed')
})

test('stubbed tool messages keep their role, call id, and identity-free pairing', () => {
  const messages = fixture()
  const compacted = compactRequestMessages(messages, 8_000)
  const toolMessages = compacted.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 3, 'stubbing never drops a message')
  assert.ok(toolMessages.every(message => message.toolCallId !== undefined), 'pairing ids survive')
  assert.ok(toolMessages.every(message => message.content.length > 0), 'stubs stay nonempty')
})

test('the stub head keeps the leading URL or title for re-reads', () => {
  const compacted = compactRequestMessages([
    createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
    createAssistantMessage({ source: { model: 'default', provider: 'openai' }, content: [{ type: 'tool-call', id: ToolCallId('c'), name: 'web-fetch', arguments: '{}' }] }),
    toolResult(`https://example.com/article 标题\n${'x'.repeat(3000)}`, 'c'),
  ], 1_000)
  const tool = compacted.find(message => message.role === 'tool')
  const text = tool?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') ?? ''
  assert.ok(text.includes('https://example.com/article'), 'the URL survives the stub')
  assert.ok(text.length < 300, 'the stub stays short')
})

test('compaction stops once the target share of the budget is reached', () => {
  const messages: Message[] = [
    createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
    toolResult('a'.repeat(4_000), 'c1'),
    toolResult('b'.repeat(4_000), 'c2'),
    toolResult('d'.repeat(100), 'c3'),
  ]
  const compacted = compactRequestMessages(messages, 6_000)
  const sizes = compacted.map(message => message.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('').length)
  assert.ok(sizes[1]! < 200 && sizes[2]! < 200, 'results until the target are stubbed')
  assert.equal(sizes[3]!, 100, 'results after the target stay intact')
})
