# preparation — 未发布会话的所有权

包装一个尚未发布的 `Session` 及其 provider 状态：`SessionPreparation` 是同步、幂等的 `Disposable`，发布或回滚后释放 provider 状态。

对应源码：[packages/core/session/src/preparation.ts](../../packages/core/session/src/preparation.ts)

## 使用示例

```ts
import { SessionPreparation } from '@dsh-mini/session'

const session = ctx.sessions.prepare()   // ctx：已 plugin(SessionStore) 的 Cordis 上下文；未发布、只读
{
  using prep = SessionPreparation.create(session, { release: () => cache.release(session) })
  // ... 发布前的 setup
}
// 离开作用域（含抛错回滚）时调用 release，幂等
```

## 说明

- `SessionPreparation.create(session, options?)` 是唯一构造入口；`options.release` 决定会话归还缓存还是丢弃。
- 发布可能先消费该状态，使 `release` 成为 no-op。
