# index — Session 与 SessionStore

事件溯源会话服务：`Session` 是一份只追加的事件日志与派生出的 LLM 消息历史；`SessionStore` 是内存存储，负责会话的创建、进入、发布与分叉。持久化是插件职责（订阅 `session/event`、在 `session/flush` 落盘）。

对应源码：[packages/core/session/src/index.ts](../../packages/core/session/src/index.ts)

## 使用示例

```ts
import { Context } from '@dsh-mini/cordis'
import { SessionId, SessionStore } from '@dsh-mini/session'
import { createSystemMessage } from '@dsh-mini/llm'

const ctx = new Context()
ctx.plugin(SessionStore)

const session = ctx.sessions.create(SessionId('demo'))
session.append('system/message', createSystemMessage('You are concise.'), { surfaceOp: 'append' })
console.log(session.deriveMessages().length)   // 1
```

## 说明

- `ctx.sessions.create()` 返回一个已进入存储、已发布（`session/created`）的会话；省略 id 自动铸造 `session-<n>`。
- `append(type, data, opts)` 对消息产生事件强制要求 `surfaceOp`；`data` 必须可无损 JSON 序列化，否则在落盘前就地抛错。
- `deriveMessages()` 走 `surface` 的模型可见序列，返回共享的深冻结 `Message` 数组；压缩 `replace` 会从派生历史中删除被遮蔽节点。
