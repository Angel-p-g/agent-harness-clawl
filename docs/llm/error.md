# error — HarnessError 与错误码

harness 的错误基类与稳定可路由错误码：`HarnessError` 携带独立于人类可读 `message` 的 `code`，工具结果与重放据此路由而非解析文案；另提供上下文溢出/配额耗尽分类器与 `errorChain` 渲染。

对应源码：[packages/llm/llm/src/error.ts](../../packages/llm/llm/src/error.ts)

## 使用示例

```ts
import { HarnessError, errorChain, isHarnessError } from '@dsh-mini/llm'

try {
  throw new HarnessError('no adapter', 'NO_ADAPTER', { cause: new Error('backend down') })
} catch (error) {
  if (isHarnessError(error)) console.log(error.code)   // 'NO_ADAPTER'
  console.log(errorChain(error))                        // 'no adapter: backend down'
}
```

## 说明

- `code` 是稳定、程序可路由的失败类别（如 `NO_ADAPTER`、`RATE_LIMIT`、`INVALID_CREDENTIAL`），永远不要靠解析 `message` 来路由。
- `LlmError` 继承 `HarnessError`，并额外携带可序列化的 `failure` 快照（HTTP status、`providerRetryAfterMs`、`requestId` 等）。
- `isContextWindowExceededError`/`isQuotaExceededError` 用正则识别 OpenAI 兼容 provider 的上下文溢出与配额耗尽文案，供 adapter 把 provider 错误归类为统一 code。
- `errorChain` 只用于诊断展示（日志/通知），展开 `cause` 链与 `AggregateError` 成员，绝不用于程序判断。
