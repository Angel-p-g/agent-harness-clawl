# surface — 会话表面折叠与消息投影

在事件日志之上的有序视图：维护「产生 LLM 消息的事件」的模型可见序列。append-only 日志仍是唯一事实来源；压缩 `replace` 会遮蔽被替换的区间。浏览器安全（无 `node:` 导入）。

对应源码：[packages/core/session/src/surface.ts](../../packages/core/session/src/surface.ts)

## 使用示例

```ts
import { foldSurface } from '@dsh-mini/session'

// events：seq 从 0 连续的已校验 SessionEvent 日志
const { nodes, replacements } = foldSurface(events)
console.log(nodes)          // 模型可见的事件序列（surface 顺序）
console.log(replacements)   // 替换操作历史（含 shadowedSeqs）
```

## 说明

- `foldSurface(events, projections?)` 是纯离线重放路径；实时增量维护用 `SurfaceManager`（`Session` 内部持有）。
- `deriveEventMessage` 把单个事件投影成消息；空内容的 system/developer/assistant 消息投影为 `null`。
- `isSurfaceEvent`/`isAppendSurfaceEvent`/`isReplacementSurfaceEvent` 收窄事件到携带 `surfaceOp` 标记的消息事件。
