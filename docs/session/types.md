# types — 会话类型词汇

会话的品牌化 id、事件类型与事件日志词汇：`SessionId`/`SessionSeq`/`SessionLogOffset`（带运行时校验的品牌数字/字符串）、`SessionEventMap`、`SurfaceOp`/`SurfaceIntent`、`TurnEndReason` 等。

对应源码：[packages/core/session/src/types.ts](../../packages/core/session/src/types.ts)

## 使用示例

```ts
import { SessionId, SessionLogOffset, SessionSeq } from '@dsh-mini/session'

console.log(SessionId('session-1'))     // 'session-1'（带 SessionId 品牌）
console.log(SessionSeq(0))              // 0（带 SessionSeq 品牌）
console.log(SessionLogOffset(3))        // 3（带 SessionLogOffset 品牌）

SessionSeq(-1)  // TypeError: SessionSeq must be a non-negative safe integer, got -1
```

## 说明

- `SessionSeq` 是现有事件的序号（必须 ≥0 的安全整数），`SessionLogOffset` 是日志间隙/前缀长度/读取偏移，可等于事件总数。
- 三个品牌工厂同时是类型与函数：调用即校验并打品牌，非法值抛 `TypeError`。
- `SessionEventMap` 是模块可扩展的（`declare module`）事件联合；`SurfaceEventType` 是能产生消息、可携带 `SurfaceOp` 的五类事件。
