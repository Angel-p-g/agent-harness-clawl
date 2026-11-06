# known-event-types — 已知事件目录（生成）

本仓库声明过的全部 `SessionEventMap` 成员集合。持久化读取路径拒绝解释包含集合外类型（且未带 `ignorable` 标记）的日志。

对应源码：[packages/core/session/src/known-event-types.ts](../../packages/core/session/src/known-event-types.ts)

## 使用示例

```ts
import { KNOWN_SESSION_EVENT_TYPES } from '@dsh-mini/session'

console.log(KNOWN_SESSION_EVENT_TYPES.has('user/message'))   // true
console.log(KNOWN_SESSION_EVENT_TYPES.has('unknown/type'))   // false
```

## 说明

- **生成文件**：由 `pnpm run gen-persistence-catalog` 生成，不要手改；`pnpm run verify-persistence-catalog` 校验其新鲜。
- 集合外的下游插件事件依赖 `SessionEvent.ignorable` 标记作为兼容机制（可被安全跳过）。
- `MESSAGE_PROJECTION_EVENT_TYPES`（当前仅 `image/offload`）是需要显式纯解释器的类型。
