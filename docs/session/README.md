# session 模块文档

`@dsh-mini/session`（源码 [packages/core/session/src](../../packages/core/session/src)）各模块的使用案例。每个文档附带一个最简化的代码示例。

| 模块 | 职责 | 示例 |
|---|---|---|
| [index](index.md) | `Session`/`SessionStore`：事件日志、内存存储与派生消息 | 创建会话、追加消息、派生历史 |
| [types](types.md) | 品牌化 id 与事件词汇（`SessionId`/`SessionSeq`/`SessionEventMap`） | 品牌数字/字符串与运行时校验 |
| [surface](surface.md) | 模型可见表面折叠与消息投影 | `foldSurface` 重放日志 |
| [request-header](request-header.md) | 请求头折叠与逐字段比较 | `foldRequestHeader`/`headerEquals` |
| [repair](repair.md) | 尾部工具恢复与 turn/step 闭合 | `ToolCallRecovery`/`interruptedTurnClosers` |
| [fork](fork.md) | 分叉种子构建 | `buildForkSeed` |
| [preparation](preparation.md) | 未发布会话的所有权 | `SessionPreparation` |
| [tool-history](tool-history.md) | 工具定义历史投影（内部） | `ToolHistoryProjection` |
| [known-event-types](known-event-types.md) | 已知事件目录（生成） | `KNOWN_SESSION_EVENT_TYPES` |

模块间依赖与对外依赖见包内 [packages/core/session/package.json](../../packages/core/session/package.json)。
