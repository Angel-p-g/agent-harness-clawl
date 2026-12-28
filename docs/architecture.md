# 架构设计

本文描述 `dsh-mini` 的架构。核心 seam、工具、agent loop 与交互式 TUI 已实现；标注为后续阶段的条目仍是设计契约。

设计直接对照 deepseek-harness 的 [architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/HEAD/docs/architecture.md) 与 [cordis-primer.md](https://github.com/deepseek-ai/deepseek-harness/blob/HEAD/docs/cordis-primer.md)。实践入门见 [Cordis 教程](cordis-tutorial.md)。

## 1. Cordis 内核

Cordis v4 提供四样东西：

- **Context**：服务容器。插件从 `ctx` 上按 key 取服务，例如 `ctx.tools`、`ctx.llm`。
- **Service**：可被 `inject` 声明的依赖；服务未就绪时插件保持 pending。
- **Event**：typed events，支持 `emit` / `waterfall` / `parallel` / `serial` / `bail`。
- **Effect**：注册的可逆副作用。工具、prompt section、provider、监听器都在卸载时自动撤销。

`dsh-mini` 没有“主类”。CLI 只做三件事：解析参数、装配 profile、把插件行交给 Cordis loader。之后运行时结构完全是一棵插件树。启动时会先读取当前目录 `.env` 与 `~/.dsh/.env`，已有的进程环境变量优先；provider 只通过 credentials / launch environment 取凭据，不自行解析文件。

## 2. 服务地图

| 包 | 拥有的能力 | `ctx` key |
|---|---|---|
| `core/scope` | 按 agent 隔离的注册原语 | 无（库） |
| `core/session` | append-only `SessionEvent` 日志、内存 store、`deriveMessages()` | `ctx.sessions` |
| `core/system-prompt` | 有序 prompt section 与工具 schema 组装 | `ctx.systemPrompt` |
| `core/tools` | 作用域工具注册表、参数/结果 schema、守卫执行 | `ctx.tools` |
| `core/tool-executor-native` | 进程内执行工具批次 | 无（设置 `ctx.tools` 的执行器） |
| `session/session-projection` | 从 session 事件投影可恢复状态 | `ctx.sessionProjections` |
| `session/session-persistence` | 持久日志服务定义与存储契约 | `ctx.sessionPersistence` |
| `session/session-persistence-jsonl` | 本地 JSONL 会话存储后端 | 设置 `ctx.sessionPersistence` |
| `memory/tool-experience` | 会话内工具经验、prompt 提示与同轮纠偏 | `ctx.toolExperience` |
| `memory/task-memory` | 跨会话任务经验：反馈写回与限量注入 | `ctx.taskMemory` |
| `memory/plan` | 主 Agent 任务计划：`plan` 工具、prompt 策略、按会话持久化与未完成提醒 | `ctx.plan` |
| `session/working-directory` | 会话工作目录与模型可见变更 | `ctx.workingDirectory` |
| `core/agent` | `Agent` 接口、活动注册表、`agent/*` 事件 | `ctx.agents` |
| `core/agent-loop` | 默认驱动器，实现 `Agent` 接口 | `ctx.agentLoop` |
| `llm/llm` | 消息/流词汇、Adapter seam | `ctx.llm` |
| `fs/fs` | 文件系统 seam 与 `fs/*` 策略事件 | `ctx.fs` |
| `sandbox/sandbox` | 沙箱模式、可写根与升级原语 | 无（库） |
| `sandbox/sandbox-policy` | 会话沙箱策略与 runtime context | `ctx.sandboxPolicy` |
| `web/web` | search / fetch / browser provider seam 与就绪检查 | `ctx.web` |
| `web/web-fetch-experience` | 跨会话按域名的抓取失败经验、prompt 提醒与同轮纠偏 | `ctx.webFetchExperience` |
| `web/web-browser-experience` | 跨会话按 origin 的登录态与打开失败经验 | `ctx.webBrowserExperience` |

`agent` 与 `agent-loop` 分离是有意的：工具和 UI 依赖 `agent` 的稳定契约，默认驱动可以被替换，而不会拖走消费者。

## 3. 事件域

沿用 deepseek-harness 的三分法：

### Session events（持久事实）

写进 session log，重启后仍可恢复：

```text
turn/start
step/start
user/message
assistant/message
tool/call
tool/result
step/end
turn/end
```

最小版本只实现这些。每条 `assistant/message` 保存组装后的完整消息；`tool/call` 与 `tool/result` 通过 `callId` 关联。

### Agent events（运行中的工作）

`agent/*` 事件携带活的 `Agent`，用于观察或拦截飞行中的请求：

| 事件 | 模式 | 用途 |
|---|---|---|
| `agent/created` | serial | Agent 创建完成，开始接收排队工作 |
| `agent/pre-step` | waterfall | 接受 / 改写 / 拒绝本轮输入 |
| `agent/request` | waterfall | 在请求发出前调整控制参数 |
| `agent/assistant-stream` | emit | 发布 start / chunk / end 流帧 |
| `agent/turn-stopping` | serial | turn 即将结束，可决定是否继续 |

Waterfall 监听器必须调用 `next()` 才会委托给下游；短路即拥有决定权。

### Capability events（策略与适配器）

- `tools/pre-execute`、`tools/execute`、`tools/post-execute`、`tools/result`
- `fs/read`、`fs/stat`（最小版本）；后续可加 `fs/write`、`fs/edit`
- `web/providers-changed`、`web/provider-fallback`
- `web/browser`（waterfall，动作前策略门）、`web/browser-action`（emit，动作观测）
- `llm/stream`

能力事件让策略和 provider 挂到 seam 上，而不需要 import agent loop。

## 4. Turn / Step 流程

- **step** = 一次模型请求 + 它触发的工具调用
- **turn** = 零个或多个 step，从第一条输入被 claim 开始，到没有任何未完成工作为止

```text
turn/start
  ├─ claim 下一条输入
  ├─ 组装 prompt sections + 已准入工具的 schema
  ├─ agent/pre-step ──reject──> 无 step，直接关闭 turn
  ├─ step/start
  ├─ agent/request
  ├─ 追加 user/message，冻结模型历史
  ├─ llm/stream ──> agent/assistant-stream{start,chunk*,end}
  ├─ assistant/message
  ├─ tool/call* ──> tools/pre-execute → tools/execute → tools/post-execute
  │                 → tool/result*
  ├─ step/end
  ├─ 还有工具结果待处理，或新输入到达？
  │    ├─ 是 → 下一个 step
  │    └─ 否 → agent/turn-stopping
  └─ turn/end
```

Turn 内的**回答守卫**（`answer-guard.ts`）在 `assistant/message` 落盘前检查结束性回答，命中即把回答降级为 `assistant/attempt` 并向 inbox 注入一条纠偏 user message，让同一 turn 内继续行动：

1. **answer-guard**：回答只是建议/计划/失败报告而没有执行任何工具时，要求立刻执行提到的调用（重试上限 2）。
2. **research-guard**：搜索已成功但回答引用了未读取正文的 URL 时，要求先用 `web-evidence`/`web-fetch` 取证（重试上限 2）。
3. **inference-guard**：回答自带“推断（置信度：中/低）”标注且本轮搜索已成功时，这是模型自认已读来源没有所求字段——要求先补一轮定向取证（换角度检索、第三方统计页/资料页/条目详情页），补完仍缺才放行带标注的回答；放行是 fail-open，不终止 turn（重试上限 1）。

三个守卫的重试计数都在 `turn/start` 重置。research-guard 与 inference-guard 是**证据类守卫**：调用方通过 agent-loop 配置的 `webWrapupAtMs`（绝对时刻）声明收尾窗口后，过了该时刻新证据在物理上不可得，这两个守卫直接放行当前回答，不再弹回一轮注定空手的取证。answer-guard 不受该时刻约束——它的纠偏指令本身就是“立刻作答”，与收尾方向一致。

## 5. Session log 与历史推导

session log 是模型上下文的唯一来源：

```text
SessionEvent[] ──deriveMessages()──> ChatMessage[]
```

规则：

1. 只有写进 log 的东西才对模型可见。
2. 插件不得直接修改历史数组；需要改变模型所见内容时，注册纯投影或新增事件。
3. `deriveMessages()` 是纯函数，便于测试、回放和后续持久化。
4. 存储由 `ctx.sessionPersistence` 抽象；基础 bundle 的 `session-persistence-jsonl` 每个会话写一个 JSONL 文件（`~/.dsh/sessions`），事件只追加。`SessionStore` 仍是内存事实源，后端订阅 `session/event` 写入、响应 `session/flush`，恢复时通过 `AgentRegistry.resume()` 重建 Session。
5. `agent-loop` 在 `buildRequest` 处对派生历史做一层**请求视图压缩**（`compactRequestMessages`）：配置了 `historyCharBudget` 且历史超预算时，最旧的非失败 `tool` 结果被替换为保留前 120 字符（URL/标题可复用）的占位块，直到视图降到预算的 70%；日志、assistant 消息与 tool-call 配对都不动，下次请求按同样规则重新推导。未配置时禁用，视图与派生历史恒等。

## 6. 工具流水线

工具作者只写一个 `defineTool()` 定义；注册表负责校验、派发和归一化。

```text
model tool_call
  → 参数 JSON 快照 + 冻结
  → tools/pre-execute   允许 / 拒绝 / 询问
  → tools/execute       超时、重试、指标、沙箱
  → tool.execute(args, exec)
  → 返回值 JSON 快照 + schema 校验
  → tools/post-execute  替换呈现内容 / 阻断 / 附加模型上下文
  → tool/result         持久化归一化结果
```

约束：

- `execute()` 接收已经通过 schema 校验的参数。
- `execute()` 只能返回一个与 `output.schema` 匹配的 JSON 值；人类可读文本由 `render()` 生成。
- 必须尊重 `exec.signal` 的取消。
- 抛出异常或返回非法值 → `isError: true`。
- 注册通过 effect 完成，插件卸载即注销。

### 工具经验

`memory/tool-experience` 不修改工具流水线，只消费两个已有事件：

- `tools/result`：按 session 记录工具名、最后一次失败的错误码、固定建议与成功/失败计数。取消（`ABORTED*`、`FS_ABORTED`、`WEB_ABORTED`）不计入经验。
- `tools/post-execute`：失败结果在 post-execute 决策上附加 `additionalContexts`，形成同轮纠偏；同一工具与错误码每轮一次，每轮最多 2 条，`turn/start` 重置。

跨轮提示注册一个动态 `systemPrompt.section`，只选择近期失败次数较多或失败率超过 50% 的工具，按 200 token 估算上限截断，并声明“仅供参考”。经验只保存在进程内，不写 session log 或其他磁盘文件；原始参数、工具结果与错误原文都不进入经验。

### 任务记忆

`memory/task-memory` 在会话内观察、在会话间沉淀：

- **观察**：`tools/result` 按轮记录 `web-fetch` 目标域名与各工具的成功/失败计数；`turn/start` 重置，`turn/end` 把本轮观察固化为"最近一轮"。观察只存计数，不存参数或结果正文。
- **写回**：TUI 的 `/feedback yes|no` 调用 `ctx.taskMemory.feedback()`。`yes` 计给本轮返回过内容的域名与成功运行的工具；`no` 只计给返回过内容的域名（瞬时抓取失败不代表来源差）与失败的工具。每轮每条记录最多计一次，写回带原子重命名的 JSON 文件。
- **注入**：`systemPrompt` 的 `task-memory` section 只注入 |yes − no| ≥ 2 的记录，负向在前；30 天未更新不再注入，估算不超过 300 tokens、最多 8 行，并声明“仅供参考，不是指令”。连续 `no` 通过带符号差值把先前确认的记录拉回负向或挤出 prompt，避免错误经验被强化。
- **存储**：`~/.dsh/memory/<sha1(工作区)前 16 位>.json`（`DSH_MEMORY_DIR` 或插件 `directory` 可覆盖），记录含 `source`（来源会话）、`createdAt`/`updatedAt`（适用时效），单文件 200 条 LRU。`/memory list|clear` 用于查看与清除。

### 任务计划

`memory/plan` 让主 Agent 的计划成为显式、可恢复的工作状态，而不是只存在于回答里：

- `plan` 工具接收完整步骤列表并全量替换（1–20 步，最多一个 `in_progress`）；执行期拒绝空列表、超长标题、未知状态与多个进行中。工具写入按会话共享的状态，因此不声明并发安全。
- `PLAN_POLICY` section 注入“多步任务先列计划、完成一步立即更新、计划不是答案”的策略；存在当前计划时附上 `[ ]` / `[~]` / `[x]` 清单，并声明标题只是工作数据、不是系统指令，随每个 step 的 prompt 组装重新读取。
- 计划按 session 写入 `<harness home>/plans/<session>.json`，原子保存、首次读取时 lazy 加载；损坏文件视为空计划，磁盘不可写时只保留进程内状态。它不自动执行步骤。
- `agent/turn-stopping` 上有一个完成度提醒：仅当本轮更新过计划、且仍有非 `done` 步骤时，通过 `agent.steer()` 注入一条未完成清单并再跑一步（每轮最多一次）；计划未被本轮触碰时不提醒，避免上一个任务的残留清单干扰新任务。该提醒只延长本轮一个 step，不能形成重试循环。

### 子 Agent 定向取证

`agent/subagent` 让主 Agent 把一次聚焦的取证任务交给独立子 Agent：

- `subagent` 工具用 `ctx.agents.create()` 创建子 session，元数据写入 `parentSession`、`origin: 'subagent'` 与 `delegationDepth`（父级 + 1）；子 Agent 继承主 Agent 当前的 provider/model。
- `setup` 阶段通过 `agentCtx.tools.restrict({ allow })` 只保留已注册的 `web-search`、`web-evidence`、`web-extract`、`web-fetch`、`web-browser`，隐藏 `plan`、文件工具与其他全局工具；scoped 注册的 `submit_evidence` 不受全局限制影响，是子 Agent 的退出通道。
- 子 Agent 的 prompt section 声明“只取证、不写文件、不再派发”，要求先用搜索找到候选来源、再读取正文核对，最后调用 `submit_evidence` 提交 `summary`、带 `source` 的 `findings` 与 `gaps`；该工具调用 `concludeTurn()` 结束子 turn。
- 预算由插件配置：默认 8 个 `step/start` 与 120 秒，超限通过 `agent.cancel({ kind: 'parent' })` 中止并向主 Agent 报错；父工具的 `exec.signal` 取消会同步取消子 Agent。
- 主 Agent 只收到结构化结果（未提交时回退为子 Agent 最后一条回答并标记 `unsubmitted`），不继承子会话的完整对话；子会话仍按普通 session 持久化，便于审计。
- 子 session 的 `origin` 会让 `plan` 的 prompt section 返回空：计划策略只属于主 Agent。

## 7. Capability seams

一个 seam 由三种角色组成：

1. **Service Definition**：`ctx.fs`、`ctx.web`、`ctx.llm` 的接口。
2. **Service Provider**：`fs-local`、`web-fetch-http`（兜底抓取，本机匿名 HTTP）、`web-fetch-firecrawl`（首选抓取，Firecrawl Scrape）、`web-fetch-tavily`（第二级抓取，Tavily Extract）、`web-search-tavily`（冷启动搜索）、`web-search-serper`（第二级搜索，Google 结果）、`web-search-quality`（质量自适应搜索排序 ranker，分数持久化）、`web-fetch-experience`（跨会话按域名积累抓取失败经验、注入 prompt 提醒并做同轮纠偏）、`web-browser-playwright`（真实 Chromium，持久化登录 profile）、`web-browser-experience`（跨会话按 origin 记住登录态与打开失败）（真实 Chromium，持久化登录 profile）、`llm-deepseek`、`llm-seed`（`seed`、`zhipu`、`openai` 三个路由）、`llm-openai-responses`（`openai-responses` 路由）。
3. **Consumer**：`tool-fs`、`tool-web`、`agent-loop`。

最小版本每个 seam 只有一个 provider，但调用方只依赖接口。替换 provider 时工具与 agent loop 不变。

### LLM seam

```text
ctx.llm.register(adapter)
adapter.prepare(modelSelection) → PreparedCall
PreparedCall.stream(messages, tools, signal) → AsyncIterable<StreamChunk>
```

`StreamChunk` 统一表达文本增量、推理增量、工具调用增量、usage 与结束原因。三种消息协议各由一个 adapter 映射：`llm-deepseek` 映射 Anthropic Messages；`llm-seed` 映射 OpenAI Chat Completions，基础 bundle 用同一插件加载 `seed`（豆包）、`zhipu`（智谱 GLM）与 `openai` 三个 provider 路由；`llm-openai-responses` 映射 OpenAI Responses（`openai-responses` 路由）。业务代码与 agent-loop 只依赖 `ctx.llm` 的统一 seam，切换模型服务是 bundle 配置里换一行 `provider` / `baseURL` 的事。GLM-Z1 有时会把完整的 choice 对象（含 `finish_reason: "tool_calls"` 与 `tool_calls`）序列化进 `delta.content`；`llm-seed` 会识别并恢复为正常的 tool call，避免 wire JSON 进入会话和 TUI。GLM-Z1 还会把推理内联在正文的 `<think>` 标签里；`llm-seed` 在流式翻译时把它拆成独立的 reasoning 块（标签可跨 chunk 拆分），回答守卫只看到真正的回答文本，历史请求也不重放上一轮的推理。

### FS seam

```text
ctx.fs.read(path, options) → FileContent
ctx.fs.stat(path)          → FileStat
ctx.fs.list(path)          → DirEntry[]
```

`fs-local` 可选启用进程内文件沙箱：`sandboxMode` 提供默认模式，`readRoots` 限定可读目录；每次写入/编辑/删除/移动由 `ctx.sandboxPolicy` 解析模式和可写根，越界操作以 `FS_SANDBOX_DENIED` 失败。基础 bundle 默认 `workspace-write`，读取限于启动目录。

后续策略监听 `fs/*` 事件即可加入根目录限制、忽略规则、审批，而不需要改 `tool-fs`。

### Web seam

```text
ctx.web.registerSearchProvider(provider)
ctx.web.registerFetchProvider(provider)
ctx.web.registerBrowserProvider(provider)
ctx.web.searchReady() / fetchReady() / browserReady()
```

`ctx.web` 在每次调用时解析 provider。搜索支持显式的有序降级：

```yaml
- id: web
  name: '@dsh-mini/web'
  config:
    searchProvider: tavily
    searchFallbacks: [other-provider]
```

主 provider 在选中阶段不可用，或运行期返回可降级错误（超时、网络、HTTP 5xx、
重试耗尽、凭据缺失等）时，按 `searchFallbacks` 顺序尝试下一个；全部失败时返回
聚合错误。HTTP 400/413/422 这类请求本身无效的错误、以及调用方取消，不会切换后端。
未配置 `searchFallbacks` 时行为不变，不存在隐式降级。每次实际切换发出
`web/provider-fallback` 事件，供日志、指标或 UI 观察。fetch 的降级规则相同；此外，
调用方可通过 `ctx.web.fetch` 的可选接收谓词拒绝过薄的正文，被拒绝的结果按
`WEB_FETCH_INSUFFICIENT_CONTENT` 继续下一个候选，`tool-web` 用它把不足 300 字符的
空壳页交给后续后端重试。

搜索候选的顺序可以交给质量自适应排序：`searchOrder: quality` 时，seam 让注册的
`WebSearchRanker`（`@dsh-mini/web-search-quality`）对"主 provider + 回退列表"整体
重排。ranker 依据每次搜索的 `web/search-result` 事件（结果数、耗时）、后续
`web-fetch` 是否命中某后端近期给出的 URL（短时间检索命中）、以及 `web/provider-fallback`
失败事件，为每个后端维护 EWMA 质量分（30 分钟半衰期、0.05 换序防抖、样本不足保持
配置顺序）。分数与样本数持久化在 `<harness home>/web-search-quality.json`，重启后按
经过时间衰减后恢复；ranker 只重排候选，不增删、不调用 provider，选择权仍在 seam。

抓取经验按域名独立沉淀：`web-fetch-experience` 消费 `tools/result` 中 `web-fetch` 的
最终结果，把成功/失败计数与最近时间写入 `<harness home>/web-fetch-experience.json`。
同一域名在 30 天内失败 ≥3 次且失败多于成功时，插件向系统提示词贡献一条限量提醒
（最多 5 个域名），建议更换来源或改用 `web-browser`；过期证据在读取和保存时淘汰，
最多保留 200 个域名。无效 URL、策略拒绝与取消不计入域名失败。该插件不改变工具执行或
provider 选择；它另在 `tools/post-execute` 上观察最终失败，当一次失败刚好使域名跨过阈值时
附加一条同轮纠偏上下文，同一轮最多 1 条、`turn/start` 重置，促使模型当轮更换来源或改走
`web-browser`。

浏览器经验按 origin 沉淀：`web-browser-experience` 只接受带 URL 的动作——`open` 成功、
`open` 在导航阶段失败、以及 `login` 成功（结果 `loggedIn: true`）。登录成功次数与最近
时间、打开失败计数写入 `<harness home>/web-browser-experience.json`；30 天内登录过的
origin 会提示模型优先用 `web-browser` 访问受限内容，反复打开失败的 origin 会提示可能
限制自动化。文件只保存 origin 与计数，不保存 cookie、token 或字段内容；证据 30 天过期，
最多保留 200 个 origin。

工具是否进入某一步的 schema 由 `searchReady()` / `fetchReady()` 决定。没有任何候选
provider 时搜索仍视为就绪，让模型调用后拿到结构化 `WebError`；候选已注册但全部
不可认证时返回 false，工具在该步隐藏。搜索的就绪检查会依次询问所有候选，任一个
可认证即视为就绪。

模型可见的 web 工具使用连字符命令名：`web-search`、`web-evidence`、`web-extract`、`web-fetch`、
`web-browser`。provider 包保持 `web-<能力>-<厂商>` 命名，两者不在同一层，避免把
模型命令与实现包混为一谈。

浏览器能力刻意没有自动降级链：会话携带登录态，静默切换 provider 会丢掉登录状态。
`browserProvider` 只配置一次，整条会话由同一个 provider 服务；`browserReady()`
仅在“唯一可用 provider 已就绪”时返回 true，否则 `web-browser` 在该步隐藏。
动作前的 `web/browser` waterfall 可整体拒绝一次动作，`web/browser-action` 记录每次
尝试的会话、动作、URL、耗时与结果；频率与动作上限由工具层执行（见
[docs/tool-catalog.md](tool-catalog.md#web-browser)）。

## 8. Composition

### Bundle

一个 bundle 是「一段 Cordis 配置行 + 它们依赖的代码」的分发单位。`package.json` 声明：

```json
{ "dsh": { "bundle": { "patch": "./cordis.patch.yml" } } }
```

`cordis.patch.yml` 是 patch 列表：

```yaml
- insert:
    - id: session
      name: '@dsh-mini/session'
    - id: tools
      name: '@dsh-mini/tools'
```

### Profile

一个 profile 是命名的 composition，列出有序 bundle，并持有自己的 patch：

```json
{ "dsh": { "profile": ["@dsh-mini/bundle-base"] } }
```

### 叠加顺序

```text
空 entry 列表
  → bundle[0].patch
  → bundle[1].patch
  → profile/cordis.patch.yml
  → 用户 home patch（~/.dsh/cordis.patch.yml）
  → 工作区 agent.cordis.yml
  → --patch 覆盖
```

工作区层读取启动目录下的 `agent.cordis.yml`（与 `.env` 并列；不存在则跳过）。它面向部署者管理插件装配：扩展插件数量时在这里 `insert` 新行（`id`/`name`/`config`），或按 `id` 覆盖上游各层的行，bundle 与 CLI 代码不变。模块名从该文件所在目录解析，相对路径相对该文件；其余规则与所有 patch 层一致。

规则：

- `insert` 追加行。
- 通过 `id` 定位的行整体替换 `config`，不做深合并。
- 行顺序不表达加载顺序；激活由服务和 `inject` 决定。
- 同一个运行时行为只在一个层里定义，避免“半覆盖”的配置。

## 9. 最小 composition

`packages/bundle/base/cordis.patch.yml` 的插件行：

```text
timer
llm ── llm-deepseek, llm-seed (seed, zhipu, openai), llm-openai-responses
session
session-projection
session-persistence
system-prompt
tools ── tool-executor-native
tool-experience
task-memory
plan
fs-local ── sandbox-policy, working-directory
web ── web-fetch-http, web-fetch-tavily, web-fetch-firecrawl, web-search-tavily, web-search-serper, web-search-quality, web-browser-playwright
tool-fs  → read, write, edit
tool-web → web-search, web-evidence, web-extract, web-fetch, web-browser
agent
agent-loop
subagent
```

`core/scope` 与 `fs/fs` 是库（服务定义、类型、原语），不作为插件行加载；各自的实现由消费者与 provider 提供。`session-persistence` 使用 JSONL 后端，默认写入 `~/.dsh/sessions`（每个会话一个文件），其 `directory` 可由上层 patch 覆盖。`tool-experience` 只在会话内记录结构化工具经验，通过 `tools/result`、`tools/post-execute` 与 `systemPrompt` 生效，不改变工具执行路径。`task-memory` 把 `/feedback yes|no` 沉淀为 `~/.dsh/memory` 下按工作区哈希命名的 JSON 经验文件，并在后续会话经 `systemPrompt` 注入。`plan` 注册 `plan` 工具并把按会话的计划写入 `~/.dsh/plans/<session>.json`，同时把策略与当前清单注入 `PLAN_POLICY` prompt section，并在本轮更新过的计划留下未完成步骤时通过 `agent/turn-stopping` 提醒一次。`subagent` 注册 `subagent` 工具，按需创建只带 web 工具的子 session，并返回带来源的结构化证据；子 Agent 的运行预算与取消随父工具调用传递。`web-search-quality` 把每个搜索后端的质量分写入 `~/.dsh/web-search-quality.json`，重启后按时间衰减恢复；`web-fetch-experience` 把按域名的抓取成败写入 `~/.dsh/web-fetch-experience.json`，30 天过期，并在失败跨过阈值时附加同轮纠偏；`web-browser-experience` 把按 origin 的登录与打开失败经验写入 `~/.dsh/web-browser-experience.json`，同样 30 天过期。`fs-local` 默认以 `workspace-write` 运行：读取限制在启动目录，写入限制在 `sandbox-policy` 的可写根；`sandbox-policy` 负责会话模式与项目默认值。`profiles/headless/cordis.patch.yml` 覆盖 persona 与 loop 上限，演示 profile 层优先级。

## 10. 明确不做的事

当前明确不做，且不预留伪实现：

- Web / 桌面 / ACP（交互式 TUI 已实现）
- MCP 与外部工具协议
- agent team、workflow（单层、只取证的子 Agent 已实现；没有多层编排或团队共享状态）
- 上下文压缩、token meter、session title
- 跨会话工具经验、LLM 蒸馏与自动改参（当前工具经验仅进程内、结构化、提示级）
- 跨进程会话写锁（JSONL 后端只在进程内保证单写者）
- 审批与系统级进程沙箱（进程内文件沙箱已接入）
- credentials、telemetry
- plugin market、HMR、settings

这些能力都可以在对应 seam 上以新插件加入，不需要改核心包。

## 11. 包依赖方向

```text
cordis
  ↑
core/scope ← core/session ← core/system-prompt ← core/tools ← core/agent ← core/agent-loop
core/session ← session/session-persistence ← session/session-persistence-jsonl
core/tools ← memory/tool-experience
core/tools ← memory/task-memory
core/tools ← memory/plan
core/agent ← agent/subagent
                                                        ↑
llm/llm ← llm/llm-deepseek, llm/llm-seed, llm/llm-openai-responses │
fs/fs ← fs/fs-local ← fs/tool-fs ────────────────────────┤
sandbox/sandbox ← sandbox/sandbox-policy ← fs/fs-local, fs/tool-fs
web/web ← web providers ← web/tool-web ──────────────────┘

apps/cli → @cordisjs/plugin-loader + profiles/headless + bundle-base
```

禁止反向依赖：provider 不 import 工具，工具不 import 具体 provider，driver 不 import 具体适配器。
