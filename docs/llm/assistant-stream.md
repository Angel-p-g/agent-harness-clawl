# assistant-stream — 无损流记录与读取

一次模型流式尝试的无损紧凑表示（`AssistantStreamRecord`）与记录级读取器。`AssistantStreamAccumulator` 把带时间戳的 chunk 增量压缩成可持久化的记录列表，`expandAssistantStream` 精确还原，`assembleAssistantStream` 免物化地喂给组装器，另有首 token 时间、可见内容判定等读取辅助。

对应源码：[packages/llm/llm/src/assistant-stream.ts](../../packages/llm/llm/src/assistant-stream.ts)

## 使用示例

```ts
import {
  AssistantStreamAccumulator,
  assembleAssistantStream,
  expandAssistantStream,
} from '@dsh-mini/llm'

const acc = new AssistantStreamAccumulator()
acc.push({ time: 0, chunk: { type: 'text-delta', index: 0, text: 'a' } })
acc.push({ time: 1, chunk: { type: 'text-delta', index: 0, text: 'b' } })
acc.push({ time: 2, chunk: { type: 'finish', reason: { kind: 'stop' } } })

const records = acc.snapshot()                 // 可持久化的紧凑记录列表
const chunks = expandAssistantStream(records)  // 精确还原为带时间戳的原始 chunk 序列
const assembler = assembleAssistantStream(records)  // 免物化喂给 BlockAssembler

console.log(assembler.blocks())                // [{ type: 'text', text: 'ab' }]
```

## 说明

- 连续的同类 delta（`text-delta`/`reasoning-delta`/`tool-call-delta`）会被打包成 run（`dt` + `texts`/`args`），`block-start`/`block-end`/`usage`/`finish` 则保留为原始 `chunk` 记录。
- `expandAssistantStream` 是「从持久化边界读入」的校验路径；`assembleAssistantStream` 信任记录（不校验），只在记录来自当前进程时直接使用。
- 读取辅助 `assistantStreamFirstTokenTime`、`assistantStreamHasVisibleContent`、`assistantStreamHasVisibleText`、`joinAssistantStreamText` 均不物化成员，用于延迟测量与转录展示。
