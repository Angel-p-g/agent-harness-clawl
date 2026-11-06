# repair — 尾部工具恢复与闭合

为失败/中断的日志尾部补上缺失的工具结果与 turn/step 边界：`ToolCallRecovery` 追踪未答复的工具请求，`interruptedTurnClosers` 产出崩溃恢复用的合成闭合事件。

对应源码：[packages/core/session/src/repair.ts](../../packages/core/session/src/repair.ts)

## 使用示例

```ts
import { ToolCallRecovery, interruptedTurnClosers } from '@dsh-mini/session'

const recovery = new ToolCallRecovery()
for (const event of events) recovery.observe(event)
console.log(recovery.results().length)   // 未答复工具调用的数量

const closers = interruptedTurnClosers(events)   // 崩溃恢复：闭合开着的尾部 turn
console.log(closers.map(e => e.type))            // ['tool/result', 'step/end', 'turn/end']（视情况）
```

## 说明

- `ToolCallRecovery.observe` 消费提交事件，`results()` 按 assistant 顺序产出合成错误 `tool/result`，错误码为 `TOOL_NOT_STARTED` / `TOOL_OUTCOME_UNKNOWN`。
- 合成结果的措辞由 `OpenTurnCloseCause` 决定：`interrupted`（崩溃恢复）与 `forked`（分叉种子）给出不同的重试建议。
- `buildForkSeed`（见 fork 文档）用 `{ kind: 'forked' }` 复用同一套闭合逻辑。
