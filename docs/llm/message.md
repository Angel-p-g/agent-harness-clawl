# message — 消息值与不可变构造

会话消息的值类型（`system`/`developer`/`user`/`assistant`/`tool`）与构造辅助。`create*` 系列函数统一完成「生成稳定 id + 结构化克隆 + 深冻结」，保证每条消息跨 inbox、日志、请求边界都不可变且身份唯一。

对应源码：[packages/llm/llm/src/message.ts](../../packages/llm/llm/src/message.ts)

## 使用示例

```ts
import {
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@dsh-mini/llm'

const system = createSystemMessage('You are concise.')
const user = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
const assistant = createAssistantMessage({
  content: [{ type: 'text', text: 'hello' }],
  source: { provider: 'deepseek', model: 'deepseek-chat' },   // 不写 kind，由函数固定为 'model'
})
const result = createToolResultMessage({
  callId: ToolCallId('call-1'),
  content: [{ type: 'text', text: 'done' }],
  isError: false,
})

console.log(system.role, user.role, assistant.role, result.role)   // system user assistant tool
```

## 说明

- `createMessage` 是通用入口，`createUserMessage`/`createAssistantMessage`/`createSystemMessage`/`createToolResultMessage` 是带角色与 source 预设的便捷封装。
- 每个 `create*` 都返回深冻结副本并赋一个全新 `id`（`brandString(randomUUID())`），因此不能也不会原地复用已有身份；`freezeMessage` 则只冻结、保留原 id。
- `source` 是 merge-extensible 的 `MessageSourceMap`，`kind` 回答「谁产生的」，`form`（`ContextForm`）回答「内容是哪一类」；`boundContextSummary` 把 `notice` 摘要限到 120 字符。
