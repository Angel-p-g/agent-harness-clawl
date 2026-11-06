# fork — 分叉种子构建

复制源会话的包含边界事件前缀，标记继承切点，并用 `forked` 结果与 step/turn 结尾闭合其开着的尾部。

对应源码：[packages/core/session/src/fork.ts](../../packages/core/session/src/fork.ts)

## 使用示例

```ts
import { SessionSeq, buildForkSeed } from '@dsh-mini/session'

const seed = buildForkSeed(sourceEvents, SessionSeq(9))
// 继承 sourceEvents[0..9] + session/end-seed 标记 + 闭合事件
console.log(seed.length)
```

## 说明

- `boundary` 是子会话继承到的包含源事件 seq；调用方先校验它是存在的连续 seq。
- 闭着的 step/turn 原样保留，只有开着的尾部会补合成闭合；`inheritedEventCount` 只计复制的事件，不含这些闭合事件。
- 通常经由 `SessionStore.fork()` 调用，而非直接使用本函数。
