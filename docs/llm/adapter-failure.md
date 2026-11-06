# adapter-failure — adapter 失败归一化

把最终 adapter 边界抛出的任意值归一化为可序列化、provider 中立的 `LlmFailure`，供终止 `finish` chunk 携带。这是**内部模块（`@internal`）**：仅被 `LlmRuntime.adapterStream` 调用，不属公开 API。

对应源码：[packages/llm/llm/src/adapter-failure.ts](../../packages/llm/llm/src/adapter-failure.ts)

## 使用示例

```ts
import { normalizeLlmFailure } from '@dsh-mini/llm/src/adapter-failure'

const failure = normalizeLlmFailure(new Error('socket hang up'))
console.log(failure.code, failure.message)   // 'UNKNOWN' 'socket hang up'

const foreign = Object.assign(new Error('boom'), { failure: { message: 'boom', code: 'TRANSPORT' } })
console.log(normalizeLlmFailure(foreign).code)   // 'TRANSPORT'
```

## 说明

- 目标是「信任携带的事实」：只有 `Error` 自身的数据属性同时满足校验、且 `failure.code` 与其自有 `code` 一致时，才采纳携带的 `failure` 快照，否则回退为 `{ message, code: 'UNKNOWN' }`。
- 全程用 `Object.getOwnPropertyDescriptor` 读取自有数据属性，不调用可能被 SDK 劫持的访问器；被 hostile 抛出的非 `Error` 值也不会让归一化本身抛出。
- 归一化结果被 `adapterFailureChunk` 用 `signal?.aborted || failure.code === 'ABORTED'` 判定为 `aborted` 还是 `error` 终止原因。
