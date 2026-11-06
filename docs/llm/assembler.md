# assembler — BlockAssembler

把 adapter 吐出的增量 chunk 组装成完整内容块与最终 assistant 消息的唯一规范算法。agent-loop 一边喂 chunk、一边记录原始流，流结束后读 `blocks()`/`message()`/`usage`/`finish`，中断时读 `interruptedBlocks()`。

对应源码：[packages/llm/llm/src/assembler.ts](../../packages/llm/llm/src/assembler.ts)

## 使用示例

```ts
import { BlockAssembler } from '@dsh-mini/llm'

const assembler = new BlockAssembler()
assembler.push({ type: 'text-delta', index: 0, text: 'hello' })
assembler.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } })
assembler.push({ type: 'finish', reason: { kind: 'stop' } })

console.log(assembler.blocks())                 // [{ type: 'text', text: 'hello' }]
console.log(assembler.finish.kind)              // 'stop'

const message = assembler.message({ provider: 'deepseek', model: 'deepseek-chat' })
console.log(message.role)                       // 'assistant'
```

## 说明

- 容忍 delta-only 协议：没有 `block-start`/`block-end` 也能从累积 delta 组装；`block-end` 之后到达的同 index delta 会被忽略，防止恶意/异常 adapter 改写已完成块。
- `block-end` 是权威值并冻结该 partial；`finish` 记录终止原因与回放元数据，`usage` 记录 token 用量。
- `message(source)` 产出一条冻结的 assistant 消息，其 `source` 只需 provider/model（`kind` 由函数固定为 `'model'`）。
- 这是 agent-loop 组装 assistant 消息的唯一规范入口，`assistant-stream` 也复用它。
