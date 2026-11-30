# types — 消息与流词汇

provider 中立的规范化消息/流词汇表：`ContentBlock`、`StreamChunk`、`GenerateOptions`、`FinishReason`、`TokenUsage` 等。adapter 负责把 provider 的 wire 消息翻译成这套词汇，agent-loop、session 与插件只消费这套类型，不接触 provider 私有格式。

对应源码：[packages/llm/llm/src/types.ts](../../packages/llm/llm/src/types.ts)

## 使用示例

```ts
import type { ContentBlock, GenerateOptions, StreamChunk } from '@dsh-mini/llm'

const request: GenerateOptions = {
  provider: 'deepseek',
  model: 'deepseek-chat',
  messages: [],                          // 真实请求填 RequestMessage[]（Message 或一次性用户输入）
}

const chunk: StreamChunk = { type: 'text-delta', index: 0, text: 'hi' }
if (chunk.type === 'text-delta') console.log(chunk.text)   // 'hi'

const block: ContentBlock = { type: 'text', text: 'hi' }
console.log(block.type)                  // 'text'
```

## 说明

- `StreamChunk` 是 adapter 吐出的原始流协议，包含 `block-start`、`text-delta`、`tool-call-delta`、`block-end`、`usage`、`finish` 六类；`finish.reason` 用 `FinishReason`（`stop`/`tool-calls`/`max-tokens`/`aborted`/`error`/`content-filter`）表达终止原因。`content-filter` 表示厂商安全策略在生成中途拦截：已流出的文本/推理块保留，未完成的 tool call 丢弃，`failure.message` 携带面向用户的友好提示（`llm-seed` 对 `content_filter` / `sensitive` 都映射到它）。
- `ContentBlockMap`、`FinishReasonMap`、`ModelModalityMap` 都是 merge-extensible 映射表——插件可 `declare module` 扩展，`ContentBlock` 等联合类型由它们派生。
- 本模块全是类型（含对 `@dsh-mini/cordis` 的 `llm/adapters-updated`、`llm/models-updated` 事件声明），无运行时导出。
