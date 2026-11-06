# brand — 品牌化 id

dsh-llm 自有的品牌化（nominal）id：`MessageId`、`ToolCallId`、`ProviderRequestId`、`LlmAttemptId`、`ReasoningEffortId`。它们运行时仍是字符串，但类型上彼此不可互换，防止把消息 id 误当工具调用 id 之类的错误跨包传播。

对应源码：[packages/llm/llm/src/brand.ts](../../packages/llm/llm/src/brand.ts)

## 使用示例

```ts
import { LlmAttemptId, MessageId, ProviderRequestId, ReasoningEffortId, ToolCallId } from '@dsh-mini/llm'

const messageId = MessageId('m-1')
const callId = ToolCallId('call-1')
const requestId = ProviderRequestId('req-1')
const attemptId = LlmAttemptId('1')
const effort = ReasoningEffortId('high')

console.log(messageId, callId, requestId, attemptId, effort)
// m-1 call-1 req-1 1 high  —— 运行时就是普通字符串，品牌只存在于类型层
```

## 说明

- `Branded<B>` 基元与无状态构造器 `brandString` 位于 `@dsh-mini/brand`，这里只是声明 dsh-llm 拥有哪些品牌。
- 品牌是纯类型层面的 nominal 标记，不引入运行时开销，也**不做任何校验**——`ReasoningEffortId('high')` 与 `ReasoningEffortId('whatever')` 在运行时等价。
- 用品牌类型给函数签名加约束，编译器即可拦住「拿 `MessageId` 当 `ToolCallId`」这类误传，无需运行时断言。
