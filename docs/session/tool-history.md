# tool-history — 工具定义历史投影

状态化重建历史工具定义，供 LLM 请求投影使用；折叠 `request/header` 与 `developer/message` 的 tool-addition/removal，得到当前声明序列。

对应源码：[packages/core/session/src/tool-history.ts](../../packages/core/session/src/tool-history.ts)

## 使用示例

```ts
import { ToolHistoryProjection } from '@dsh-mini/session/src/tool-history'

const projection = new ToolHistoryProjection()
for (const event of events) projection.apply(event)
console.log(projection.snapshot().tools)   // 当前序列的声明与历史 addition
```

## 说明

- 内部模块：消费者通常经 `session.toolHistory()` 读取，而非直接构造。
- `apply` 与模型能力无关，独立重建工具定义；`snapshot()` 返回深冻结快照，后续事件不改变它。
