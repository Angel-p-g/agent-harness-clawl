# call-config — 调用配置与冻结

会话调用的配置冻结与比较工具。`LlmCallConfig` 是会影响缓存复用的请求头状态（provider/model/推理力度/采样标量），`callConfigEquals` 判断一次提议是否是「真变化」，`markAgentLoopRequest`/`isAgentLoopRequest` 标记由 agent-loop 组装的请求对象。

对应源码：[packages/llm/llm/src/call-config.ts](../../packages/llm/llm/src/call-config.ts)

## 使用示例

```ts
import { callConfigEquals, isAgentLoopRequest, markAgentLoopRequest } from '@dsh-mini/llm'
import type { LlmCallConfig } from '@dsh-mini/llm'

const held: LlmCallConfig = { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 100 }
const proposed: LlmCallConfig = { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 100 }

console.log(callConfigEquals(held, proposed))                 // true（同一配置重申）
console.log(callConfigEquals(held, { ...held, maxTokens: 200 })) // false（真实变化）

const request = markAgentLoopRequest({ provider: 'deepseek', model: 'deepseek-chat', messages: [] })
console.log(isAgentLoopRequest(request))                      // true
```

## 说明

- `callConfigEquals` 逐字段比较，含 `stop` 列表逐元素比较；相等即「未变化」，loop 不必再记一份 header 快照。
- `markAgentLoopRequest` 用 `WeakSet` 做进程内标记，`llm/stream` 监听器可据此区分「loop 构建、深冻结」的请求与手写请求。
- `ConfigureCall` 是 `prepareCall` 的同步纯回调，在默认值与校验之前基于冻结的 `LlmCallControls` + `LlmResolvedModelInfo` 选定具体控制值。
