# llm 模块文档

`@dsh-mini/llm`（源码 [packages/llm/llm/src](../../packages/llm/llm/src)）各模块的使用案例。每个文档附带一个最简化的代码示例。

| 模块 | 职责 | 示例 |
|---|---|---|
| [index](index.md) | `LlmRuntime`/`LlmAdapter`：adapter 注册表与流式调用入口 | 注册一个 adapter 并 stream |
| [types](types.md) | provider 中立的消息/流词汇（`ContentBlock`/`StreamChunk`/`GenerateOptions`） | 类型化请求与 chunk 收窄 |
| [message](message.md) | 消息值类型与不可变构造（`create*` 系列） | 构造 system/user/assistant/tool 消息 |
| [assistant-stream](assistant-stream.md) | 一次流尝试的无损紧凑记录与读取器 | 累积 → 快照 → 还原/组装 |
| [content](content.md) | 内容块辅助与请求投影（文件/图片 → 文本句柄） | 判定是否含图、文件句柄 |
| [assembler](assembler.md) | `BlockAssembler`：chunk → 消息的规范组装 | 喂 chunk 读 blocks/message |
| [brand](brand.md) | 品牌化 id（`MessageId`/`ToolCallId` 等） | 给字符串打品牌 |
| [call-config](call-config.md) | 调用配置冻结与比较（`callConfigEquals`） | 比较两个配置 |
| [error](error.md) | `HarnessError`、稳定错误码与分类器 | 抛/捕带 code 的错误 |
| [retry-policy](retry-policy.md) | 请求重试策略配置与解析 | 解析 normal/always 策略 |
| [adapter-failure](adapter-failure.md) | adapter 失败归一化（`@internal`） | 归一化抛出的错误 |
| [api-key](api-key.md) | API key 规范（`normalizeApiKey`） | 校验并 trim key |
| [attribution](attribution.md) | `User-Agent` 产品身份 | 构造 attribution 头 |

模块间的依赖关系与对外依赖，见包内 [packages/llm/llm/README.md](../../packages/llm/llm/README.md)。
