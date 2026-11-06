# llm

LLM 服务：消息与流词汇、模型 Adapter seam，以及 adapter 注册表与可瀑布流拦截的流式调用 API。provider 后端实现 `LlmAdapter`，`agent-loop` 通过 `ctx.llm` 发起调用。

对应本地包 `@dsh-mini/llm`（上游命名 `@deepseek-ai/dsh-llm`）。

## 模块结构

| 文件 | 职责 |
|---|---|
| [index.ts](src/index.ts) | `LlmRuntime` 服务（`ctx.llm`）：adapter 注册表、流式调用 API；导出 `LlmAdapter` / `LlmError` / `BlockAssembler`；聚合导出全部子模块 |
| [types.ts](src/types.ts) | 规范化的 provider 中立消息/流词汇（`ContentBlock`、`StreamChunk`、`LlmFailure` 等），`llm/*` 事件词汇（module augmentation） |
| [message.ts](src/message.ts) | 消息值类型、身份与不可变构造辅助（`Message` / `UserMessage` / `AssistantMessage`） |
| [assistant-stream.ts](src/assistant-stream.ts) | 一次模型流式尝试的无损紧凑表示与记录级读取器 |
| [content.ts](src/content.ts) | 内容块结构辅助：附件/图片请求预算、工具 schema/历史、内容归并 |
| [assembler.ts](src/assembler.ts) | `BlockAssembler`：chunk → 消息的增量组装，唯一规范算法，保留原始 chunk 以便回放 |
| [brand.ts](src/brand.ts) | dsh-llm 自有的品牌化 id（`MessageId` / `ToolCallId` / `ProviderRequestId` / `ReasoningEffortId`） |
| [call-config.ts](src/call-config.ts) | 会话调用配置与冻结工具（`callConfigEquals`、agent-loop 请求标记） |
| [error.ts](src/error.ts) | `HarnessError` 基类：稳定可路由 code + cause 链 |
| [retry-policy.ts](src/retry-policy.ts) | 请求重试策略配置与解析（`resolveRetryPolicy`） |
| [adapter-failure.ts](src/adapter-failure.ts) | 把 adapter 边界抛出的值归一化为 `LlmFailure`（`normalizeLlmFailure`） |
| [api-key.ts](src/api-key.ts) | provider API key 的唯一规范定义（`normalizeApiKey`） |
| [attribution.ts](src/attribution.ts) | 集中维护 provider 请求的 `User-Agent` 产品身份 |

## 内部依赖关系

箭头方向为「依赖 → 被依赖」。

```mermaid
flowchart LR
    idx["index.ts<br/>LlmRuntime 入口/聚合"]
    ty["types.ts<br/>消息/流词汇"]
    msg["message.ts<br/>消息值类型"]
    as["assistant-stream.ts<br/>流尝试表示"]
    ct["content.ts<br/>内容块辅助"]
    asm["assembler.ts<br/>chunk 组装"]
    br["brand.ts<br/>品牌化 id"]
    cc["call-config.ts<br/>调用配置冻结"]
    er["error.ts<br/>HarnessError"]
    rp["retry-policy.ts<br/>重试策略"]
    af["adapter-failure.ts<br/>失败归一化"]
    ak["api-key.ts<br/>API key 规范"]
    at["attribution.ts<br/>User-Agent"]

    idx --> ty
    idx --> msg
    idx --> as
    idx --> ct
    idx --> asm
    idx --> br
    idx --> cc
    idx --> er
    idx --> rp
    idx --> af
    idx --> ak
    idx --> at

    ty --> br
    ty --> msg
    msg --> br
    msg --> ty
    as --> asm
    as --> br
    as --> ty
    ct --> ty
    ct --> msg
    ct --> br
    asm --> br
    asm --> msg
    asm --> ty
    cc --> ty
    cc --> br
    rp --> er
    af --> er
    af --> ty
```

要点：

- `error.ts`、`api-key.ts`、`attribution.ts`、`brand.ts` 是无内部依赖的叶子（`brand.ts` 仅依赖外部 `@dsh-mini/brand`）。
- `types.ts` 与 `message.ts` 存在 type-only 互引（`types` 用 `Message`，`message` 用 `ContentBlock`），无运行时循环。
- `index.ts` 是唯一聚合入口，import/re-export 其余 12 个模块。
- `assembler.ts`（`BlockAssembler`）是 agent-loop 组装 assistant 消息的唯一规范入口，`assistant-stream.ts` 复用它。

## 对外依赖

> 代码内为本地 `@dsh-mini/*` 命名（`tsconfig.base.json` paths 别名；文件头 `@module` 注释仍保留上游 `@deepseek-ai/*` 标记）。

### 同仓库兄弟包

| 包 | 使用方 | 用途 |
|---|---|---|
| `@dsh-mini/cordis` | index · types | `Context`、`llm/*` 事件、`ctx.llm` 服务键 |
| `@dsh-mini/typert-protocol` | index | `Remote` / `TypertRemoteService`（远端服务基类） |
| `@dsh-mini/util-values` | index · message · assistant-stream · assembler · content | `deepFreeze`、`assertNever`、`snapshotJsonValue` |
| `@dsh-mini/attachment` | index · types · content | 附件/图片引用与请求预算 |
| `@dsh-mini/brand` | brand · assembler · message · types | `brandString`、`Branded`（跨边界 id 品牌化） |
| `@dsh-mini/util-crypto` | message | `randomUUID`（消息/工具调用 id） |
| `@dsh-mini/package-manifest` | types | `LocalizedText` |
| `@dsh-mini/schemastery` | retry-policy | `z`（重试策略 schema） |
| `@dsh-mini/timeout` | retry-policy | `MAX_TIMER_DELAY_MS` |

### 第三方 / Node 运行时

| 外部包 | 使用方 | 用途 |
|---|---|---|
| `node:module` | attribution | `createRequire`（读取自身 package.json 版本号） |

`@dsh-mini/llm` 自身不引入任何运行时第三方库（schema 校验走 vendored 的 `@dsh-mini/schemastery`）。注意：`package.json` 的 `peerDependencies` 只声明了 `@dsh-mini/cordis`，但源码实际还 import 了上面 8 个兄弟包——在 workspace 下靠 paths 别名可编译，若要发布需补齐声明。
