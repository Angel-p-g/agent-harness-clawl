/**
 * Request-time history compaction: a VIEW transform over the derived message
 * history, applied in `buildRequest` before the adapter projection.
 *
 * The durable log is never touched — stubbed tool results re-derive intact on
 * the next request, so the truncation decision can move forward freely. Only
 * `role: 'tool'` messages are stubbed: they carry the bulk of the payload
 * (6,000-char fetch/search results) while assistant messages (decisions and
 * tool-call blocks) and user messages (task input, runtime context) must stay
 * verbatim for tool-call pairing and answer-guard correctness. Error results
 * are short and load-bearing, so they are never stubbed.
 * @module @dsh-mini/agent-loop/compact-history
 */

import type { Message, TextBlock, ToolResultMessage } from '@dsh-mini/llm'

/** Characters kept from a stubbed tool result so the URL and title stay visible. */
const STUB_HEAD_CHARS = 120

/** Roughly how much of the budget the compacted view aims to free up before compacting again. */
const COMPACT_TARGET_RATIO = 0.7

function blockChars(block: Message['content'][number]): number {
  if (block.type === 'text') return block.text.length
  if (block.type === 'reasoning') return 0
  return 200
}

function messageChars(message: Message): number {
  return message.content.reduce((sum, block) => sum + blockChars(block), 0)
}

/** Whether a stub preserves the pairing and stays short without losing the location. */
function stubText(message: ToolResultMessage): TextBlock {
  const head = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ').trimStart()
  const kept = head.length > STUB_HEAD_CHARS ? `${head.slice(0, STUB_HEAD_CHARS)}…` : head
  const note = message.isError === true ? '早前失败结果已省略' : '早前工具结果已省略，需要原文请重新读取该来源'
  return { type: 'text', text: kept.length > 0 ? `[${note}] ${kept}` : `[${note}]` }
}

/**
 * Compact the request view of the derived history. Under budget the input
 * array is returned as-is (identity keeps the provider prefix cache intact);
 * over budget the oldest non-error tool results are stubbed oldest-first until
 * the view fits the target share of the budget.
 * @param messages - the frozen derived history, oldest first.
 * @param budgetChars - request-view character budget; `undefined` disables compaction.
 * @returns a fresh array when compacted, otherwise the input array.
 */
export function compactRequestMessages(messages: Message[], budgetChars: number | undefined): Message[] {
  if (budgetChars === undefined || budgetChars <= 0) return messages
  const total = messages.reduce((sum, message) => sum + messageChars(message), 0)
  if (total <= budgetChars) return messages
  const target = Math.floor(budgetChars * COMPACT_TARGET_RATIO)
  let remaining = total
  let changed = false
  const compacted: Message[] = messages.map((message) => {
    if (remaining <= target
      || message.role !== 'tool'
      || message.isError === true) return message
    remaining -= messageChars(message) - 150
    changed = true
    return { ...message, content: [stubText(message)] }
  })
  return changed ? compacted : messages
}
