# index — LlmRuntime / LlmAdapter

LLM 服务的聚合入口：`LlmRuntime`（`ctx.llm`）是 adapter 注册表与流式调用 API，`LlmAdapter` 是 provider 后端要实现的抽象缝，`LlmError` 是统一的 LLM 错误类型。agent-loop 通过 `ctx.llm` 发起模型调用，provider 插件通过 `registerAdapter` 挂载后端。

对应源码：[packages/llm/llm/src/index.ts](../../packages/llm/llm/src/index.ts)

## 使用示例

```ts
import { Context } from '@dsh-mini/cordis'
import { LlmAdapter, LlmRuntime } from '@dsh-mini/llm'
import type { GenerateOptions, StreamChunk } from '@dsh-mini/llm'

// provider 后端只需实现 stream：把一次调用吐成 chunk 序列。
class EchoAdapter extends LlmAdapter {
  async *stream(_options: GenerateOptions): AsyncGenerator<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const ctx = new Context()
await ctx.plugin(LlmRuntime)                        // 挂载 ctx.llm 服务
ctx.llm.registerAdapter(['echo'], new EchoAdapter())

for await (const chunk of ctx.llm.stream({ provider: 'echo', model: 'echo-1', messages: [] })) {
  console.log(chunk.type)                           // block-start → text-delta → block-end → finish
}
```

## 说明

- `LlmAdapter` 唯一必实现的方法是 `stream(options)`；`prepareCall`、`resolveModel`、`listModels` 等都有默认实现。
- `registerAdapter(providers, adapter)` 全有或全无：任一 provider 已被占用，整批拒绝，已有路由不动。
- 真实装配里 `LlmRuntime` 由基础 bundle 注入，插件里直接用 `ctx.llm.registerAdapter(...)`、`ctx.llm.stream(...)`，无需自行 bootstrap。
- `ctx.llm.stream()` 会经过 `llm/stream` 瀑布（waterfall），可被中间件拦截、改写或短路。
