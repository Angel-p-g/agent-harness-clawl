# core/agent

Agent 服务：活跃 Agent 注册表、工厂委托、进程内 initiator 作用域，以及 `agent/*` 事件词汇与持久化投影。具体 Agent 的创建与驱动由 `agent-loop` 负责。

对应本地包 `@dsh-mini/agent`（上游命名 `@deepseek-ai/dsh-agent`）。

## 模块结构

| 文件 | 职责 |
|---|---|
| [index.ts](index.ts) | `AgentRegistry` 服务（`ctx.agents`）：活跃 Agent 注册表、工厂委托（`create`/`resume`）、initiator 进程内因果上下文；聚合导出全部子模块 |
| [types.ts](types.ts) | 纯类型 + 声明合并（`SessionEventMap`、`SessionProjectionMap`、typert 注册表）；最小 `Agent` 句柄 |
| [runtime-types.ts](runtime-types.ts) | 公共运行时类型与事件：`AgentOptions`、`Model`/`Inbox` 接口、`agent/*` 事件词汇（module augmentation） |
| [model-selection.ts](model-selection.ts) | `modelSelection` 持久化投影、`AgentModel` 实现、模型切换通知 |
| [dispatch.ts](dispatch.ts) | Agent 作用域分派器（`agentEvents`/`agentCarrier`/`emitAgentEvent`）与装配上下文 `assembleContextFor` |
| [projection.ts](projection.ts) | `turnBoundary` 投影的纯 fold（turn/step 边界位置） |
| [archive-admission.ts](archive-admission.ts) | workspace 归档准入：运行中的 turn 阻止归档、归档时取消 turn |
| [consumed-work.ts](consumed-work.ts) | `foldConsumedWork` 纯函数：核算一段日志「消费掉的工作量」 |

## 内部依赖关系

箭头方向为「依赖 → 被依赖」。

```mermaid
flowchart LR
    idx["index.ts<br/>AgentRegistry 入口/聚合"]
    ty["types.ts<br/>纯类型 + 声明合并"]
    rt["runtime-types.ts<br/>AgentOptions · 事件"]
    ms["model-selection.ts<br/>模型选择折叠"]
    dp["dispatch.ts<br/>作用域分派"]
    pj["projection.ts<br/>turn/step 边界投影"]
    aa["archive-admission.ts<br/>归档准入"]
    cw["consumed-work.ts<br/>工作量核算"]

    idx --> ty
    idx --> rt
    idx --> ms
    idx --> dp
    idx --> pj
    idx --> aa
    idx --> cw

    rt --> ty
    ms --> ty
    ms --> rt
    dp --> ty
    pj --> ty
    aa --> ty
```

要点：

- `types.ts` 是最底层叶子，仅含类型与声明合并，被除 `consumed-work.ts` 外的所有模块引用。
- `index.ts` 是唯一聚合入口，import/re-export 其余 7 个模块。
- `runtime-types.ts` 依赖 `types.ts` 且通过 `declare module './types.ts'` 反向扩展 `Agent` 接口。
- `consumed-work.ts` 无内部依赖，是纯函数模块。

## 对外依赖

> 代码内为上游 `@deepseek-ai/*` 命名，本仓库对应本地 `@dsh-mini/*` 包（`tsconfig.base.json` paths 别名）。

### 同仓库兄弟包

| 上游包名（代码内） | 本地对应 | 使用方 |
|---|---|---|
| `@deepseek-ai/cordis` | `@dsh-mini/cordis`（vendor/cordis） | index · dispatch · archive-admission · runtime-types · model-selection |
| `@deepseek-ai/dsh-scope` | `@dsh-mini/scope`（packages/core/scope） | index · dispatch · runtime-types |
| `@deepseek-ai/dsh-session` (+`/types`) | `@dsh-mini/session`（packages/core/session） | 全部模块 |
| `@deepseek-ai/dsh-session-projection` (+`/types`) | `@dsh-mini/session-projection`（packages/session/session-projection） | index · projection · model-selection · types |
| `@deepseek-ai/dsh-llm` (+`/brand`、`/types`) | `@dsh-mini/llm`（packages/llm/llm） | model-selection · runtime-types · types |
| `@deepseek-ai/dsh-workspace` (+`/types`) | `@dsh-mini/workspace`（packages/workspace/workspace） | archive-admission · types |
| `@deepseek-ai/dsh-system-prompt` | `@dsh-mini/system-prompt`（packages/core/system-prompt） | dispatch · runtime-types |
| `@deepseek-ai/dsh-typert-protocol` | `@dsh-mini/typert-protocol`（packages/typert/protocol） | types |
| `@deepseek-ai/dsh-util-values` | `@dsh-mini/util-values`（packages/utils/values） | types |
| `@deepseek-ai/dsh-brand` | `@dsh-mini/brand`（packages/utils/brand） | projection |

### 第三方 / Node 运行时

| 外部包 | 使用方 | 用途 |
|---|---|---|
| `zod` | model-selection · projection | schema 校验与投影状态结构 |
| `node:async_hooks` | index | `AsyncLocalStorage`（initiator 上下文） |
| `node:util/types` | index | `isPromise`（initiator 生命周期收尾） |

`core/agent` 自身不引入任何运行时第三方库（仅 `zod`），其余依赖均为同仓库 `@dsh-mini/*` 兄弟包，与 `@dsh-mini/agent` 的 `peerDependencies`（llm / session / cordis）一致。
