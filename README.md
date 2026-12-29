# dsh-mini

一个按 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 架构风格组织、基于 [Cordis](https://github.com/cordiverse/cordis) v4 的最小 Agent Harness。

> 非官方项目，与 DeepSeek 无关。仓库目前可启动一个最小可用的交互式 TUI：本地文件工具、网页工具、DeepSeek / 豆包 Seed / 智谱 GLM 路由都由 Cordis 插件行装配；界面由 [pi-tui](https://github.com/earendil-works/pi) 渲染。

## 目标

做出一个最小但真实可用的 headless agent：

- 一个 agent loop（turn / step 生命周期）
- DeepSeek、豆包 Seed 与智谱 GLM 三个模型路由（后两者复用 OpenAI 兼容适配器）
- 模型可见工具：`read`、`write`、`edit`、`web-search`、`web-evidence`、`web-extract`、`web-fetch`、`web-browser`
- 会话内工具经验：结构化计数、限量 prompt 提示与同轮失败纠偏
- 所有能力都是 Cordis 插件，可由 YAML 替换或摘除
- profile + bundle 分层 composition，和 deepseek-harness 一样从空插件树开始装配

不做：Web UI、桌面端、MCP、subagent、完整权限审批与系统级进程沙箱、上下文压缩。

## 当前状态

| 部分 | 状态 |
|---|---|
| 目录 / workspace / tsconfig | ✅ 骨架完成 |
| 包清单与依赖关系 | ✅ 骨架完成 |
| Cordis composition（bundle / profile） | ✅ 骨架完成 |
| 设计文档与工具契约 | ✅ 骨架完成 |
| 项目本地 Node/pnpm 与依赖安装 | ✅ 已完成 |
| 与 deepseek-harness 的 Node/pnpm/TS 配置对齐 | ✅ 已完成（Cordis 有意偏离，见下文） |
| `pnpm typecheck` / `pnpm test` | ✅ 通过 |
| `src/**` 实现 | ✅ 核心 seam、工具与 agent loop 已实现 |
| 可运行 CLI / TUI | ✅ `pnpm tui` 启动交互界面；`--once` 单轮运行 |
| 会话持久化 | ✅ `~/.dsh/sessions` 下的 JSONL 日志；`--continue` / `--resume` 恢复 |
| 工具经验 | ✅ 会话内结构化计数；限量 prompt 提示与每轮最多 2 次同轮纠偏 |
| TUI 渲染 | ✅ pi-tui `TuiAltScreen` + `ScrollView` / `Editor` / `Markdown`；固定状态栏与轮次分隔线 |

## 设计原则

沿用 deepseek-harness 的五条核心约束：

1. **一切皆插件。** 模型适配器、工具注册表、session log、agent loop 都是可替换插件，没有需要打补丁的特权内核。
2. **服务通过 `ctx.<key>` 协作。** 插件依赖服务键而不是具体实现，加载顺序由 `inject` 声明驱动，而不是手工排序。
3. **事件是扩展点。** 会话事件持久、agent 事件描述运行中的工作、能力事件（`fs/*`、`tools/*`、`web/*`）挂载策略与适配器。
4. **注册即可逆副作用。** 工具、prompt section、provider、listener 都通过 `ctx.effect()` / `ctx.on()` 安装，插件卸载时自动回滚。
5. **模型可见即可重建。** 发给模型的每个输入都必须能从 session log 推导出来。

## 架构一览

```text
apps/cli
  └─ profile: headless            profiles/headless
       └─ bundle: base            packages/bundle/base
            ├─ kernel services    core/{session,system-prompt,tools,agent,agent-loop}
            │                     session/session-projection, session/working-directory
            │                     session/session-persistence-jsonl
            │                     memory/tool-experience
            │                     memory/plan
            ├─ model seam         llm/llm + llm/llm-deepseek + llm/llm-seed (seed, zhipu, openai) + llm/llm-openai-responses
            ├─ capability seams   fs/fs-local
            │                     web/web + web/web-fetch-http + web/web-fetch-jina + web/web-search-tavily + web/web-search-serper + web/web-search-quality + web/web-fetch-experience + web/web-browser-playwright + web/web-browser-experience
            └─ model-facing tools fs/tool-fs, web/tool-web, agent/subagent, core/tool-executor-native
```

Cordis 插件树是唯一的运行时结构。CLI 只负责选择 profile、按层叠加 patch、启动 loader；所有产品行为都在插件行里。

## 目录结构

```text
dsh-mini/
├── apps/cli/                    # 可执行入口：参数、profile/bundle/patch 装配、loader 启动、pi-tui 界面
├── profiles/headless/           # profile：列出 bundle，持有 profile 级 patch
├── packages/
│   ├── bundle/base/             # 共享基础层：全部核心插件行
│   ├── core/scope/              # 按 agent 隔离的 scoped registration（库，不是插件）
│   ├── core/session/            # append-only SessionEvent log（最小实现为内存）
│   ├── core/system-prompt/      # prompt section + tool schema 组装
│   ├── core/tools/              # 工具注册表与守卫执行流水线
│   ├── core/tool-executor-native/ # 进程内工具执行器
│   ├── core/agent/              # Agent 接口、注册表、agent/* 事件
│   ├── core/agent-loop/         # 默认驱动器：turn/step 状态机
│   ├── agent/subagent/          # 子 Agent 定向取证：subagent 工具、受限工具集与会话隔离
│   ├── session/session-projection/ # 从事件流投影会话状态
│   ├── session/session-persistence/ # 持久化服务定义（抽象 seam）
│   ├── session/session-persistence-jsonl/ # 本地 JSONL 会话存储后端
│   ├── session/working-directory/  # 会话工作目录与模型可见变更
│   ├── memory/tool-experience/  # 会话内工具经验、限量 prompt 提示与同轮纠偏
│   ├── memory/plan/             # 主 Agent 任务计划：plan 工具、prompt 策略与按会话持久化
│   ├── memory/task-memory/      # 跨会话任务经验：/feedback yes|no 写回、限量注入
│   ├── llm/llm/                 # 消息/流词汇与 Adapter seam
│   ├── llm/llm-deepseek/        # DeepSeek（Anthropic Messages 兼容路由）
│   ├── llm/llm-seed/            # 豆包 Seed / 智谱 GLM / OpenAI（OpenAI Chat Completions 兼容路由）
│   ├── llm/llm-openai-responses/ # OpenAI Responses API 路由
│   ├── fs/fs/                   # 文件系统服务定义与 fs/* 事件（库，不是插件）
│   ├── fs/fs-local/             # 本地文件系统 provider（可选读/写沙箱）
│   ├── fs/tool-fs/              # read / write / edit 工具
│   ├── sandbox/sandbox/         # 沙箱策略类型、可写根与升级原语（库，不是插件）
│   ├── sandbox/sandbox-policy/  # 会话沙箱策略服务（ctx.sandboxPolicy）
│   ├── web/web/                 # search/fetch provider seam
│   ├── web/web-fetch-http/      # 本机匿名 HTTP fetch provider（首选抓取，Runner 校验观察对象）
│   ├── web/web-fetch-jina/      # Jina Reader provider（抓取兜底，免 Key 可用，可选 JINA_API_KEY）
│   ├── web/web-fetch-firecrawl/ # Firecrawl v2 Scrape provider（需 API Key，可配置入链）
│   ├── web/web-fetch-tavily/    # Tavily Extract provider（需 API Key，可配置入链）
│   ├── web/web-search-tavily/   # Tavily Search API provider（需 API Key，可配置为搜索备选）
│   ├── web/web-search-serper/   # Serper（Google）Search API provider（冷启动默认）
│   ├── web/web-search-quality/  # 质量自适应搜索排序（EWMA + 检索命中归因）
│   ├── web/web-fetch-experience/ # 跨会话按域名的抓取失败经验与 prompt 提醒
│   ├── web/web-browser-playwright/ # 真实 Chromium provider（Playwright，持久化登录 profile）
│   ├── web/web-browser-experience/ # 跨会话按 origin 的登录态与打开失败经验
│   └── web/tool-web/            # web-search + web-evidence + web-extract + web-fetch + web-browser 工具
├── docs/architecture.md         # 详细架构与事件/数据流
├── docs/tool-catalog.md         # 模型可见工具契约
└── docs/roadmap.md              # 分期实现计划
```

## 最小 composition

`packages/bundle/base/cordis.patch.yml` 以 deepseek-harness 的方式向空插件列表插入一行行插件：

```text
timer
llm                  llm-deepseek, llm-seed (seed, zhipu, openai), llm-openai-responses
session
session-projection
session-persistence
system-prompt
tools                tool-executor-native
tool-experience
task-memory
plan
fs-local             sandbox-policy, working-directory
web                  web-fetch-http, web-fetch-jina, web-fetch-firecrawl, web-fetch-tavily, web-search-tavily, web-search-serper, web-search-quality, web-fetch-experience, web-browser-playwright, web-browser-experience
tool-fs              → read, write, edit
tool-web             → web-search, web-evidence, web-extract, web-fetch, web-browser
agent
agent-loop
```

profile 与 bundle 的叠加顺序：

```text
bundle patches → profile cordis.patch.yml → 用户 home patch → 工作区 agent.cordis.yml → --patch 覆盖
```

后写入的行按 `id` 覆盖前一层；`insert` 只能追加。行顺序本身不表达加载顺序，激活由服务可用性和 `inject` 驱动。

工作区根目录的 `agent.cordis.yml`（与 `.env` 并列，不存在则跳过）用于管理本工作区的插件装配：新增插件只需在这里 `insert` 一行（`id` + `name` + 可选 `config`），或按 `id` 覆盖已有行的整份 config——不改动 bundle 与 CLI 代码。语法与 patch 层完全一致，模块名从该文件所在目录解析。

## 文件系统沙箱

基础 bundle 默认启用进程内文件沙箱，无需额外安装系统组件：

- `fs-local.sandboxMode: workspace-write`：读取（`read`、`read_image`、目录列举等）只能落在 `readRoots`（默认启动目录）；写入、编辑、删除、移动只能落在 `sandbox-policy` 解析出的可写根（会话工作目录、`additionalWritableRoots` 与系统临时目录）。
- `sandbox-policy` 提供 `ctx.sandboxPolicy`，默认 `workspace-write`，并支持会话级 `sandbox/mode` 覆盖。`fs-local.sandboxMode` 应与之保持一致。
- 越界操作抛出 `FS_SANDBOX_DENIED`，工具层转换为统一的 `[sandbox: …]` 提示。`write`/`edit` 会附带升级参数，但只有挂载审批服务时才能实际提升模式。
- `read-only` 允许读、拒绝所有写入；`danger-full-access` 关闭文件限制。

该沙箱约束所有经由 `ctx.fs` 的文件操作（即模型可见的 fs 工具），不是操作系统级隔离；自定义插件直接调用 Node `fs` 或启动子进程不受它限制。

切换到只读模式时，同时覆盖两行（patch 按行整体替换，不做深合并）：

```yaml
- id: fs-local
  config:
    cwd: !!js process.cwd()
    sandboxMode: read-only
    readRoots:
      - !!js process.cwd()
- id: sandbox-policy
  config:
    mode: read-only
    workspaceRoot: !!js process.cwd()
```

## 会话持久化与恢复

基础 bundle 挂载 `@dsh-mini/session-persistence-jsonl`，每个会话一个 JSONL 文件：

```text
~/.dsh/sessions/<base64url(session-id)>.jsonl
```

第一行是 header（格式版本、id、cwd、lineage），之后每行一个 `SessionEvent`。事件只追加、不重写；同一会话在进程内只有一个写句柄。`append` 先进入页缓存，`flush` 或正常关闭时 `fsync`。读取会忽略末尾未换行的撕裂记录，写打开时先截断到最后一条完整记录，再继续追加。

```sh
pnpm dsh --continue              # 恢复当前目录最近一次会话
pnpm dsh --resume <session-id>   # 恢复指定会话
pnpm dsh --list-sessions         # 列出已存会话
```

`--continue` 只在 `cwd` 与当前目录一致的会话中选择最近创建的一条。恢复后 TUI 会先回放持久历史，再继续接收新消息；`--once` 也可以与 `--continue` / `--resume` 组合。

存储目录可通过 profile 或用户 patch 覆盖：

```yaml
- id: session-persistence
  config:
    directory: /absolute/path
```

也可以用 `DSH_SESSION_DIR` 环境变量覆盖默认的 `~/.dsh/sessions`。

限制：单写者互斥只在进程内生效，不支持两个 `dsh-mini` 进程同时写同一个会话。异常退出时，最后一条未写完的记录会在下次写打开时被丢弃，已完整的记录保留。

### Trace 分析

`scripts/trace-report.ts` 只读聚合会话日志，用于判断成本来自工具回灌还是上下文重复发送：

```sh
source ./scripts/env.sh
./.local/node/bin/node --import tsx scripts/trace-report.ts
./.local/node/bin/node --import tsx scripts/trace-report.ts --top 20 --json
./.local/node/bin/node --import tsx scripts/trace-report.ts dsh-xxxx   # 单个会话，也可传 .jsonl 路径
```

报告包含输入/输出 token、缓存命中与写入、每步平均输入、工具结果字符分位数与最大值、重复抓取的 URL/查询、错误分类、轮内上下文增长，以及按输入 token 排序的会话。`--dir` 可覆盖默认的 `~/.dsh/sessions`。分析过程不修改日志。

## 工具经验（会话内）

`@dsh-mini/tool-experience` 只在当前进程内按会话记录工具经验，不写入 `~/.dsh`。每条记录只包含工具名、最后一次失败的错误类型/码、固定模板生成的 ≤50 字建议，以及成功/失败计数；取消不计入经验，也不保存参数、工具结果或错误原文。

- **同轮纠偏**：监听 `tools/post-execute`，失败时给该次结果附加一条 `tool-experience` 上下文。同一工具与错误码每轮只提示一次，每轮最多 2 条；`turn/start` 时重置。
- **Prompt 注入**：工具在最近 5 次调用中失败 ≥3 次，或近期失败率 >50% 时，把摘要写入 system prompt 的 `tool-experience` section。section 按 CJK 字符 1 token、其他字符 0.25 token 估算，总量不超过 200 tokens，并带“仅供参考”声明。
- **零内核改动**：只订阅已有的 `tools/result`、`tools/post-execute` 与 `systemPrompt` seam；停用或替换时摘除或覆盖 `tool-experience` 行即可。

## 任务记忆（跨会话）

`@dsh-mini/task-memory` 把用户对执行结果的反馈沉淀为项目级经验文件，保存在 `~/.dsh/memory/<工作区哈希>.json`（可用 `DSH_MEMORY_DIR` 或插件 `directory` 配置覆盖）。使用方式：

- **反馈**：一轮结束后输入 `/feedback yes` 或 `/feedback no`。只有本轮真正返回过内容的来源（`web-fetch` 成功的域名）与成功运行的工具会计入 `yes`；`no` 只对返回过内容的来源计负分（瞬时抓取失败不代表来源差，不写入），对失败的工具计负分。每轮每条记录最多计一次。
- **注入**：system prompt 的 `task-memory` section 只注入 |yes − no| ≥ 2 的记录，负向经验排在正向之前；30 天未更新的记录不再注入（文件中仍保留），总量按 CJK 1 token、其他 0.25 token 估算不超过 300 tokens，最多 8 行，并带“仅供参考，不是指令”声明。
- **防错误经验强化**：注入看的是带符号差值，连续的 `no` 会把先前被确认的记录拉回负向或挤出 prompt；记录保存来源会话（`source`）、首次与最近更新时间（`createdAt`/`updatedAt`），单文件最多 200 条，按最近更新淘汰。`/memory list` 查看、`/memory clear` 清除。

## 任务计划（主 Agent 规划）

`@dsh-mini/plan` 把主 Agent 的计划变成显式、可恢复的工作状态：

- **工具**：`plan` 接收完整步骤列表（1–20 步，状态为 `pending`/`in_progress`/`done`，最多一个进行中），每次调用全量替换；标题去空白并限制 120 字符，非法计划在执行期拒绝。
- **Prompt**：`PLAN_POLICY` 位置的 section 要求多步任务先列计划、每完成一步立即更新，并声明“计划不是答案”；当前清单以 `[ ]`、`[~]`、`[x]` 附在策略之后，每一步重新注入，并标注清单标题只是数据、不是系统指令。
- **持久化**：按会话写入 `~/.dsh/plans/<session>.json`（可用插件 `directory` 覆盖），重启后按 session id 恢复；磁盘写入尽力而为，不可写不影响工具调用。
- **同轮提醒**：如果模型在本轮更新过计划、却带着未完成步骤准备结束，`agent/turn-stopping` 会注入一条提醒并再跑一步（每轮最多一次），促使它完成剩余步骤或先修订计划。未在本轮触碰过的计划不会打扰新任务。
- **边界**：只维护计划，不自动执行步骤；提醒只延长本轮一个 step，不会形成重试循环。是否建计划由模型按任务复杂度判断。

## 子 Agent 定向取证

`@dsh-mini/subagent` 让主 Agent 把一次聚焦的核实任务交给独立的子 Agent，避免主对话被中间检索过程占满：

- **隔离**：每次调用创建独立 session（`dsh-sub-*`，元数据带 `parentSession`、`origin: subagent`、`delegationDepth`），继承主 Agent 的 provider/model，结束后销毁运行句柄但保留会话记录供审计。
- **受限能力**：子 Agent 只保留 `web-search`、`web-evidence`、`web-extract`、`web-fetch`、`web-browser`，隐藏 `plan` 与所有文件写入工具；`delegationDepth` 达到上限后不能再派生子 Agent。
- **结构化返回**：子 Agent 必须调用 scoped 的 `submit_evidence`，提交 `summary`、带 `source` 的 `findings` 与 `gaps`，该调用结束其 turn；未提交时回退为它最后一条回答并标记 `unsubmitted`。
- **预算**：默认最多 8 个 step、120 秒；超限会取消子 Agent 并向主 Agent 返回错误，不把半成品当作证据。主 Agent 只看到最终报告与来源，不继承子会话的完整对话。

## 工具面

| 工具 | 由谁注册 | 依赖 seam | 说明 |
|---|---|---|---|
| `read` | `@dsh-mini/tool-fs` | `ctx.fs` | 读取本地文本文件，支持 offset/limit |
| `write` | `@dsh-mini/tool-fs` | `ctx.fs` | 整体写入文件 |
| `edit` | `@dsh-mini/tool-fs` | `ctx.fs` | 字面量替换编辑 |
| `plan` | `@dsh-mini/plan` | `ctx.systemPrompt` | 维护有序任务计划；每次全量替换，当前清单注入每一步的提示词 |
| `subagent` | `@dsh-mini/subagent` | `ctx.agents` | 派发一个受限的取证子 Agent，返回带来源的结构化证据 |
| `web-search` | `@dsh-mini/tool-web` | `ctx.web.search` | 返回标题、URL、摘要；Serper（Google）为主，Tavily 备选可配 + 质量自适应排序 |
| `web-evidence` | `@dsh-mini/tool-web` | `ctx.web.search` + `ctx.web.fetch` | 一次调用完成定向搜索与页面读取，只返回围绕查询词的有限摘录和引用 |
| `web-extract` | `@dsh-mini/tool-web` | `ctx.web.fetch` | 从 HTML 中通用抽取链接、表格和 JSON-LD；可按运行时过滤条件批量读取同源页面 |
| `web-fetch` | `@dsh-mini/tool-web` | `ctx.web.fetch` | 抓取 URL；本机 HTTP 优先、Jina Reader 兜底（免 Key 可用），返回 Markdown/纯文本 |
| `web-browser` | `@dsh-mini/tool-web` | `ctx.web.browser` | 真实浏览器打开动态页面；按元素编号点击/输入/滚动，登录由用户亲自完成并保存 session |

模型可见的 web 工具统一使用 `web-<动作>` 形式的命令名（连字符），provider 包仍使用
`web-<能力>-<厂商>` 形式；当前的 `web-search`、`web-evidence`、`web-extract`、`web-fetch`、`web-browser`
按同一规则管理。

搜索支持显式的有序后端降级。默认不启用；需要时在 profile 或用户 patch 中设置
`web.searchFallbacks`：

```yaml
- id: web
  name: '@dsh-mini/web'
  config:
    searchProvider: tavily
    searchFallbacks: [other-provider]   # 必须在同一 composition 中装配
```

主 provider 超时、网络失败、5xx、重试耗尽或凭据缺失时，按顺序尝试下一个；全部失败
返回聚合错误。HTTP 400/413/422 与调用取消不会切换后端。每次切换发出
`web/provider-fallback` 事件。fallback 包必须在该 composition 中实际加载。

`web-fetch` 与搜索一样支持显式的有序 provider 降级。基础 bundle 配置为
`fetchProvider: http` + `fetchFallbacks: [jina]`；bench 入口按当前可用凭据配置为
`fetchProvider: tavily` + `fetchFallbacks: [http]`：优先由
`@dsh-mini/web-fetch-tavily`（Tavily Extract，需 `TAVILY_API_KEY`）服务端代抓，
Runner 的 HTTPS 校验不会介入 provider API 调用；Tavily 配额耗尽、凭据缺失、目标被拒
或返回正文不足时，回退到 `@dsh-mini/web-fetch-http` 本机匿名抓取——不需要 API Key，
直接请求目标 URL，只跟随同源重定向，不执行 JavaScript，请求默认携带桌面 Chrome 的
`User-Agent` 与 `Accept-Language`。Firecrawl v2 Scrape provider 仍注册，可在有可用
额度的部署中通过配置加入降级链。单个 provider 返回 HTTP 200、但有效正文不足 300 字符，或只返回短小的
Cookie/同意横幅页时也视为该后端未取到内容，继续尝试下一个；整条链都取不到正文时，工具向模型明确报错
`正文抓取失败[空壳页/动态渲染]` 并提示改用其他公开来源，而不是伪装成功；其它失败按
`[超时]`、`[额度或频率受限]`、`[登录墙/反爬或访问受限]`、`[重复失败]`、`[路径不通]`
标注并给出下一步（不重试同 URL/同域名、不绕过登录验证、如实说明或基于已读正文作答）；
只有链上所有 provider 都报告额度/频率限制时才归为额度错误，混合失败会报“该网页彻底不可达”
并附各 provider 的失败原因，避免单个失效后端掩盖其他原因；`web-search` 会降级到后备
provider 的失败包含超时、网络、5xx、凭据缺失，以及 400 中明确的账户方案限制或额度/积分耗尽。
HTML 抓取会把相对图片与链接
地址按页面 URL 解析为绝对地址，保留图文页面的图片线索；会移除导航、页脚与链接密集菜单，
避免站点菜单占满模型可见正文；带分页控件的长列表页会把每页条数、
总数、当前/总页数及下一页/尾页绝对链接作为 `[页面导航]` 前置到模型可见正文开头，避免分页控件
落在输出上限之外。单次 fetch 默认只向模型
返回前 4,000 字符（`max_chars` 可在 500–5,000 间调整）；正文被截断时页尾会给出下一段的
`start_char=N` 偏移，模型用同一 URL 和 `start_char=N` 再次调用即可从会话缓存续读，不重新
请求 provider，也不再被“已抓取过”拦截。HTML→Markdown 转换最多处理 100,000 字符源码——真实文章页的
源码远大于输出上限，若按输出上限切片，正文会整体丢在 `<head>` 后面，模型只能看到
几百字的元数据壳。正文校验做双重检查
（原始去标记文本与渲染后文本都须 ≥300 字符）。工具还会对结果做粗粒度页面类型识别
（正文/表格/登录页/验证码/错误页）：登录墙、验证码墙和错误页会在模型可见文本中附一行
提示，类型本身写入结果 meta；分类仅供提示，不会因误判丢弃正文。抓取可在同一回合并行
抓取 1–3 个 URL；同一会话内对已成功读取的 URL 再次从开头抓取会被直接拒绝（页尾
`start_char` 续读除外），抓取失败的 URL
允许再试一次、2 次失败后才拒绝，错误提示模型基于现有信息作答或放弃，从物理上斩断重复
抓取的死循环；失败的 URL 仍可作为“正文不可用”的来源被提及。不同 URL
返回同一正文（镜像页、AMP 版、重定向到同一落地页，或某个 provider 返回相同模板壳）时，
会先拒绝该结果并尝试降级链的下一个 provider；所有 provider 都重复时才以正文指纹错误拦截，
避免模型把同一篇内容读两遍，也避免单个后端的模板壳误伤整站读取。

`web-evidence` 把“搜索 → 挑页 → 读正文 → 摘录”合成一次调用，面向只缺一段具体证据的
查询。它并发执行 1–3 条定向 query，按轮转顺序合并、按 URL 去重，取前 3 个来源并发
抓取；每页用确定性规则提取覆盖查询概念最多的有限窗口（默认 800 字符），不以
模型摘要替代原文。单页抓取失败时回退到搜索摘要/snippet，某个来源被墙不会丢掉其余
证据。输出带 URL 引用与“摘录是提取式、可能缺上下文”的提示。已被 `web-evidence`
读取的 URL 会缓存抓取结果；同一会话内 `web-fetch` 可从缓存读取正文一次（包括带
`#fragment` 的同一页面）而不重新请求 provider，之后再从开头抓取会被拒绝，仅允许用
`start_char` 续读后续片段。它要求搜索
与抓取 provider 同时就绪，否则在该步隐藏。实现见
[docs/tool-catalog.md](docs/tool-catalog.md#web-evidence)。

单个 query 无结果时，`web-search` 会自动去掉引号、emoji 与 `site:` 限制再宽松重试一次
（宽松重试失败仍保留原始空结果）。`web-search` 同样支持显式的有序 provider 降级。基础 bundle 配置为
`searchProvider: tavily` + `searchFallbacks: [serper]` + `searchOrder: quality`：
冷启动由 `@dsh-mini/web-search-tavily`（Tavily Search，需 `TAVILY_API_KEY`）承担，
失败时切换到 `@dsh-mini/web-search-serper`（Serper，Google 结果，需 `SERPER_API_KEY`）。
`@dsh-mini/web-search-quality` 观测每次搜索的结果数与耗时、以及后续 `web-fetch`
是否命中某后端给出的 URL（短时间检索命中），为每个后端维护 EWMA 质量分（30 分钟
半衰期时间衰减、0.05 换序防抖、样本不足时尊重配置顺序），并通过 seam 的 ranker
钩子动态调整候选顺序——快速命中、结果被模型采信的后端会被提前，反复失败或产出
垃圾来源的后端会被排后。质量分持久化在 `~/.dsh/web-search-quality.json`，重启后
沿用时间衰减恢复经验。排序只改变候选顺序，provider 的增删与调用始终由 seam 决定；
设计细节见 [docs/web-search-backends.md](docs/web-search-backends.md)。

`@dsh-mini/web-fetch-experience` 按域名记住 `web-fetch` 的最终成败，写入
`~/.dsh/web-fetch-experience.json`。当同一域名在 30 天内失败 ≥3 次且失败多于成功时，
系统提示词会追加一条简短提醒，建议归类失败并更换公开来源或检索维度、对动态页面改用
`web-browser`；刚好跨过阈值的失败还会在当前轮追加一次纠偏上下文，同一轮最多一次。
证据超过 30 天自动过期，最多保留 200 个域名。它只消费 `tools/result` 与
`tools/post-execute`，不改写工具行为或 provider 选择。

`@dsh-mini/web-browser-experience` 按 origin 记住浏览器结果：用户成功完成一次
`login`，或 `open` 在导航阶段反复失败，都会写入 `~/.dsh/web-browser-experience.json`。
30 天内登录过的 origin 会提示模型优先用 `web-browser` 访问受限内容；反复打开失败的
origin 会提示可能限制自动化。这里只保存 origin 与计数，不保存 cookie、token 或任何
字段内容；提示同时声明登录态可能已过期。

`web-browser` 面向抓取缓存可能过期的动态页面：由 `@dsh-mini/web-browser-playwright`
在真实 Chromium 中打开、点击、滚动，并返回带编号的可交互元素。登录、验证码与密码
由用户在可见窗口中亲自完成，登录态保存在 `~/.dsh/browser/` 的本地 profile；模型只
看到页面投影与“是否已登录”，不接触 Cookie。会话携带登录态，因此浏览器 provider 没有
自动降级链，`web.browserProvider` 只配置一次（基础 bundle 为 `playwright`）。工具层
限制同 origin 触页动作间隔（默认 3 秒）与单会话动作总数（默认 200），同一 origin
同时只允许一个会话；`web/browser` waterfall 可整体拒绝动作，`web/browser-action`
记录每次尝试的会话、动作、耗时与结果。首次使用需安装 Playwright 管理的 Chromium：
`pnpm exec playwright-core install chromium`（或用 `executablePath` 指向本机 Chrome；
未安装时该工具会在 schema 中隐藏）。合规边界与完整设计见
[docs/web-browser.md](docs/web-browser.md)。

模型请求的瞬态失败（传输错误、限流、5xx、空闲超时）由各 provider 声明的重试策略在
adapter 内执行：默认最多重试 5 次、指数退避（500ms 起步、10s 封顶、对称抖动），且只在
尚未向会话输出任何内容时重试，绝不重复推送已产生的流式内容；策略可用 `retryPolicy`
配置按 provider 覆盖。

基础 bundle 的 persona 要求单事实查询以一个权威来源为准，读完即答；不收集佐证性转载、
历史快照或趋势数据，也不追问问题未要求的次要细节（例如只问学历时不再追查具体专业）；
需要继续检索时先换关键词角度，并遵守题目运行时给出的预算或截止提醒。实时计数优先读
平台公开资料接口，人物学历优先读本人主页或访谈；旧回答里的作者卡只算快照，名校梗也不算
学历证据；`tool-web` 还在同一轮内统计检索进度：第 3 轮检索或重复 query 时注入一次
“换角度”提醒，第 8 次联网调用时注入一次“收口作答”提醒，每轮最多两条，不额外调用模型。
agent-loop 还会拦截只含“建议调用 / 需要进一步验证”等推诿措辞的最终回答：该回答只记为
`assistant/attempt`，不进入会话正文；系统向模型注入同一轮的纠偏消息，要求它立即执行工具。
“未能获取 / 无法获取”这类失败汇报只在整轮没有执行过任何工具调用时才拦截——已经调用过工具
后的诚实失败结论（例如所有 `web-fetch` 都不可达）会正常展示给用户；已经调用过工具的回答里
“需进一步验证”这类附注措辞同样放行，只拦截“我将调用/接下来调用”式从未兑现的空头承诺，
避免把带着链接的实质回答扔回去重新搜索。每轮最多纠偏 2 次，
仍然只说不做时本轮以 `ANSWER_GUARD_EXHAUSTED` 失败，不会把推诿内容展示给用户。
另有一道取证 guard：本轮 `web-search` 成功、最终回答引用了 `http(s)` URL，但该 URL 在当前
会话中没有对应的成功正文读取时，回答同样只记为 `assistant/attempt`，系统要求模型先读取
正文再引用。
“读取”要求 `web-fetch` 返回 2xx 且页面类型不是登录、验证码或错误页；`web-evidence` 的
摘要回退不计入。抓取失败的 URL 另记入失败集合：可以点名该来源并声明正文不可用，但不能
当作已读内容引用。每个被引用的 URL 都会单独核对，读过一页不能为其他未读链接背书。每轮
最多纠偏 1 次，仍坚持引用未读页面时以 `RESEARCH_GUARD_EXHAUSTED` 结束。persona
同时带“认输机制”（Escape Hatch）：换过至少 2 组关键词、抓过至少 2 个不同网页仍找不到
目标信息时，必须立即停止调用工具并如实回答“抱歉，经过网络搜索，未能找到该信息的明确来源”，
至多附一个实际读过正文的链接；读不到正文的页面点名说明正文不可用，绝不陷入无限重试。

详细 schema 见 [docs/tool-catalog.md](docs/tool-catalog.md)。

## 本地工具链（安装在项目内）

Node.js、npm、pnpm 全部安装在 `dsh-mini/.local/`，不会写入系统目录：

```text
.local/
├── node/          # Node.js v24.22.2
├── pnpm/          # pnpm 11.28.5
├── bin/           # node / npm / npx / corepack / pnpm / pnpx
├── corepack/      # COREPACK_HOME (project-local)
├── npm-cache/
├── pnpm-cache/
└── pnpm-store/    # content-addressable store
```

`.local/` 已加入 `.gitignore`。仓库另提供可复现的安装脚本：

```sh
./scripts/install-toolchain.sh
source ./scripts/env.sh
```

依赖安装：

```sh
source ./scripts/env.sh
pnpm install        # node_modules 位于项目根和每个 workspace 包内
pnpm typecheck
pnpm test
```

> 依赖安装使用 pnpm。workspace 内部依赖写的是 pnpm 的 `workspace:*` 协议，npm 不支持该协议（会报 `EUNSUPPORTEDPROTOCOL`）。npm 仅用于把 pnpm 安装到 `.local/`，以及日常的 registry 调试。

## 启动 TUI

一条命令启动（自动使用 `.local/` 工具链并加载 `.env`）：

```sh
./scripts/tui.sh
```

也可以手动加载环境后运行：

```sh
source ./scripts/env.sh
export ZHIPU_API_KEY=...         # 模型；默认使用 zhipu/glm-z1-flash
export TAVILY_API_KEY=...        # Tavily Search（web-search 冷启动后端）与 Tavily Extract（web-fetch 第二级）
export SERPER_API_KEY=...        # Serper（Google）Search（web-search 第二级）
export FIRECRAWL_API_KEY=...     # Firecrawl Scrape（可选 provider，当前 bench 链未启用）
export OPENAI_API_KEY=...        # OpenAI（openai / openai-responses 路由）
pnpm tui                         # 等价于 pnpm dsh / pnpm dev
```

也可以使用 `DEEPSEEK_API_KEY` 或 `ARK_API_KEY`，并通过 `--provider` 显式选择路由。

Prompt 缓存由 provider 自动处理，客户端不发送 `cache_control`：DeepSeek Messages 用 `cache_read_input_tokens` 报告命中，Chat Completions 路由用 `prompt_tokens_details.cached_tokens`。是否命中取决于模型和稳定前缀长度；当前配置的 `glm-z1-flash`/`glm-4-flash` 不返回缓存字段，因此 trace 中命中为 0。换用支持缓存的模型后，命中量会显示在 trace 报告的 `Cache` 行。

CLI 启动时会读取当前目录的 `.env` 和 `~/.dsh/.env`；已存在的进程环境变量优先。
项目 `.env` 同时兼容 `KEY=value` 与 `"KEY": "value",` 两种写法，不通过 shell
`source`，因此不会执行文件内容。

界面为全屏交互：输入问题回车发送，`/help` 查看快捷键，`/exit` 或 Ctrl+C
退出。转录区由 pi-tui 的 `ScrollView` 管理，可用鼠标滚轮或 PgUp/PgDn 滚动；
输入框以圆角边框固定在屏幕底部，支持多行编辑，`Shift+Enter` 换行；转录区独立
滚动，不会推动输入框。用户输入为青色，助手回答为绿色并按 Markdown 渲染
（标题、列表、代码块语法高亮）；Markdown 链接会同时显示完整 URL（标签含行内代码
的链接同样适用），点击链接或
使用 `/open <序号>` 可用系统默认浏览器打开，`/open` 不带参数时列出本轮引用的
全部链接；`/copy <序号>` 或 `/copy last` 把对应链接写入系统剪贴板（原生剪贴板
命令优先，失败回退 OSC 52），成功后提示 `✅ 已复制到剪贴板，可直接去浏览器粘贴。`；
鼠标拖选文本会自动复制到系统剪贴板（原生剪贴板命令优先，失败回退
OSC 52）；刚复制过的文本再被粘贴回输入框时会被丢弃，避免终端的“复制即粘贴”
行为（如 VSCode 右键）把链接塞进问答框。模型返回的 `<think>` 或 `reasoning_content`
会收进暗灰推理区（开头的“好的，用户…”式客套话只从显示中剥掉）；推理区只展示前
320 字预览，超出部分标注“已省略 N 字”，避免单步思考刷屏。适配器会把内联
`<think>` 拆成推理块，回答守卫不会扫描推理文本，历史请求也不再重放上一轮推理。
工具调用显示为 `├─ ⚙ [Step N] 调用 name(args)` 和
`└─ ✅ 返回 N 字`，不打印原始 JSON 或结果正文。等待模型或搜索时状态栏显示
盲文 spinner，完成后留下静态 `✓`。厂商安全策略拦截（如智谱返回的
`sensitive`）按友好提示处理：保留已生成的半截回答并显示
`[提示] 当前模型的安全策略拦截了本次回答（可能涉及敏感词），请修改问题或切换模型。`，
不作为红色报错。一轮结束后可用 `/feedback yes` 或 `/feedback no` 对结果反馈并写入
任务记忆（见「任务记忆（跨会话）」一节），`/memory list`、`/memory clear` 查看
与清除。底部固定单行状态栏实时显示
`模型 / 耗时 / 工具调用次数 / 运行状态 / 待处理队列 / 会话 ID`；每轮用户消息前
有一条浅色分隔线。非交互场景可单轮运行（TTY 下同样渲染 Markdown 并显示
`✔ 完成`（安全拦截时为 `⚠ 已拦截` 并追加提示行），管道输出保持纯文本，同样剔除 think 标签）：

```sh
pnpm dsh --once "用一句话介绍这个仓库"
pnpm dsh --continue --once "接着上一轮继续"
pnpm dsh --resume <session-id>
pnpm dsh --list-sessions
pnpm dsh --provider zhipu --model glm-z1-flash --once "你好"
pnpm dsh --provider seed --model doubao-seed-1-6-250615 --once "你好"
pnpm dsh --provider openai-responses --model gpt-5.1 --once "你好"
pnpm dsh --provider openai --model gpt-4.1 --once "你好"   # Chat Completions 协议
pnpm dsh --dump-config           # 只打印装配后的插件行
```

模型选择也可写成 `--model zhipu/glm-z1-flash`。未指定时：存在 `ZHIPU_API_KEY`
就选 `zhipu` + `glm-z1-flash`；否则存在 `ARK_API_KEY` 且没有 `DEEPSEEK_API_KEY`
就选 `seed`；否则存在 `OPENAI_API_KEY` 就选 `openai-responses` + `gpt-5.1`；
否则选 `deepseek`。

## harness-bench 接入

仓库根的 `./dsh` 是给 harness-bench Runner 的可执行入口。Runner 在本题自己的临时
目录中启动它，固定传入：

```sh
/path/to/dsh-mini/dsh \
    --baseurl "<模型服务地址>" \
    --key     "<临时凭据>" \
    prompt    "<完整提示词>"
```

`dsh` 会：

- 把 `--baseurl` 指向 `openai`（Chat Completions）路由，`--key` 只经进程环境传给
  `llm-seed`，不写入轨迹、输出或日志；`DSH_BENCH_MODEL` 可覆盖线路上的 model 名
  （默认 `default`，实际模型由平台决定）。
- 本轮工具所需的 `TAVILY_API_KEY` 等仍从仓库 `.env` 读取。
- 提示词里的图片附件先用本地 OCR（`tesseract.js`，中英文）转成文字再交给模型，
  模型主循环只收到转写后的文本。OCR 结果按图片内容哈希缓存在
  `~/.cache/dsh-mini/ocr/<sha256>.txt`，命中时跳过 OCR 引擎加载与识别；未命中时
  才动态加载 `tesseract.js`（语言数据缓存在 `~/.cache/dsh-mini/tesseract/`，首次
  使用需要下载约 67 MB）。带图片附件的题目恒注册 `attachment-vision` 工具：OCR
  可见字符不足时，OCR 完成后立即在后台启动视觉读取、不等待运行时启动，题面注明
  必须调用该工具；OCR 足够时工具懒启动，模型判断需要核对图中视觉细节（颜色、
  位置、物体外观）或怀疑 OCR 是噪声时自行调用。单次视觉请求 25 秒本地软超时
  （不中止在途 TLS 请求），上游错误或空转写重试一轮，超时后不再重试；禁止网页
  工具再读取同一附件 URL（拒绝消息指向 `attachment-vision`），立即改用网页检索
  兜底。成功的视觉转写按图片内容、模型与提示词哈希缓存在
  `~/.cache/dsh-mini/vision/<sha256>.txt`，重复使用同一图片时跳过视觉请求。输出
  结果后会刷新 stdout 并退出，避免仍在途的视觉请求拖住进程。
- 入口按调用方式懒加载模块：`--baseurl`/`--key`/`prompt` 的 bench 路径不加载 TUI、
  Markdown 渲染等普通 CLI 依赖，缩短预检启动；附件下载/OCR 与工作目录快照、环境
  加载、运行时启动并行。
- 评测模式与基础系统提示词允许在题干给出标准号、文档编号或官网名称且规范 URL 可由
  通用规则推导时，在同一轮与 `web-search` 并行发出 `web-fetch` 核实；仍禁止编造
  与题目无关的路径。
- 非交互跑完一轮后，在标准输出打印唯一一组 `<hb_result>…</hb_result>`，内含
  `answer`、`outputs`（本轮新建或改写的文件及文字简介）与 `trace` 的绝对路径；
  其余日志只写 stderr。轨迹逐行记录 user / assistant / tool，格式见
  [harness-bench](https://bench.ainami.tech) 的接入文档。
- 失败时以非零状态码退出，凭证同样会被替换为 `***`。
- Runner 对单题约 180 秒超时；入口在 95 秒时注入一次“停止工具调用、立即作答”的
  提醒，并从此拒绝新的联网工具调用。收尾只阻塞新调用，绝不取消在途的代理 LLM 请求，
  避免中止 TLS 流触发 Runner 的 HTTPS 校验错误。联网单次调用预算为 16 次，已抓取页面的
  `start_char` 续读只从会话缓存切片、不消耗网络预算；评测搜索以 Serper 为主、Tavily
  兜底（各 8 秒软超时），抓取链为 Tavily（10 秒）→ 本机 HTTP（10 秒），使收尾前刚启动的
  完整降级链（搜索 16 秒 + 抓取链 20 秒）仍能在 Runner 硬超时前结束并留出最终作答时间。
- 所有网络工具对在途代理 TLS 请求只设本地软超时，不中止底层请求；非成功响应、
  重定向、超限响应体均读完/排空（不调用 `body.cancel()` 或 `reader.cancel()`），
  避免 Runner 因连接被中途取消而报“无法验证 HTTPS 连接”。代理环境下 `web-image`
  会把明文 HTTP 图片 URL 及重定向目标升级为 HTTPS，避免 Node 全局 fetch 对明文
  HTTP 也走 CONNECT 隧道而被 Runner 的 TLS 校验代理终止；同一图片的不同尺寸路径
  （如 `/middle/`、`/large/`、`/original/`）共享会话去重状态；低分辨率路径首次读取时会自动
  尝试同图的 `original`/`large` 变体并逐级回退，页面候选也会合并尺寸变体保留最高分辨率 URL；
  图片请求携带通用 `User-Agent` 与同源 `Referer`，避免 CDN 因缺少来源头拒绝下载，
  从而避免复用小图造成识别错误。

入口显式传入 `--tsconfig`，因为 `tsx` 默认从当前目录查找 `tsconfig.json`；
Runner 的临时目录里没有该文件，`@dsh-mini/*` 源码路径映射会丢失，导致 agent
插件静默加载失败。接入前先在 Runner 侧完成登录（`harness-bench login`，以教师
发放的方式为准），然后运行：

```sh
harness-bench run --data-id websearch-bench@v1 -- /home/ubuntu/dsh-mini/dsh
```

## Source-first 开发

所有 workspace 包的 `main` / `types` 都指向 `src/index.ts`，由 `tsx` 直接加载 TypeScript，因此 **Phase 1 写跨包 import 不需要先构建**。生产构建（输出 `lib/` 并让 `bin` 可用）留到 Phase 6；`apps/cli` 的 `bin` 字段仍指向未来的 `lib/bin.js`。

## 运行时要求

- `ZHIPU_API_KEY`：智谱 GLM 模型（默认 `zhipu/glm-z1-flash`，推理过程见 `reasoning_content`；该模型偶发把 tool-call 对象写进正文，适配器会自动恢复为工具调用）
- `FIRECRAWL_API_KEY`：Firecrawl Scrape provider 凭据（可选，当前 bench 降级链未启用）
- `TAVILY_API_KEY`：Tavily Search（`web-search` 冷启动后端）与 Tavily Extract（`web-fetch` 第二级 provider）凭据；缺失时 `web-search` 自动落到下一候选，`web-fetch` 自动降级
- `SERPER_API_KEY`：Serper（Google 结果，`web-search` 第二级 provider）凭据
- `DEEPSEEK_API_KEY`：DeepSeek 模型
- `ARK_API_KEY`：豆包 Seed（火山方舟）模型
- `OPENAI_API_KEY`：OpenAI 模型（`openai-responses` 走 Responses API，`openai` 走 Chat Completions，可用 `OPENAI_BASE_URL` 指向兼容网关）

这些变量按需提供；也可以只设置其中一个。参考 [.env.example](.env.example)。

## 与 deepseek-harness 的版本对齐

工具链与编译器选项按 harness 的 `package.json`、`tsconfig.base.json` 和 `docs/development.md` 对齐：

| 项目 | deepseek-harness | dsh-mini | 状态 |
|---|---|---|---|
| Node.js | `>=24.9.0`（CI 覆盖 24.9 / 最新 24 / 26） | 24.22.2（`.local`） | ✅ 兼容 |
| pnpm | `11.28.5`（`packageManager` + devDependency） | 11.28.5（`.local` + `packageManager` + devDependency） | ✅ 一致 |
| TypeScript | `^6.0.3` | `^6.0.3` | ✅ 一致 |
| tsx | `^4.23.13` | `^4.23.13` | ✅ 一致 |
| @types/node | `^22.20.1` | `^22.20.1` | ✅ 一致 |
| tsconfig 语义选项 | `es2024` / `esnext` / `bundler` / `composite` / `incremental` / `allowImportingTsExtensions` / `rewriteRelativeImportExtensions` / `verbatimModuleSyntax: false` / `noUnused*` / `noFallthroughCasesInSwitch` / 所有 workspace 包 `paths` | 同左 | ✅ 一致 |
| pnpm 构建脚本白名单 | `allowBuilds`（默认拒绝） | `allowBuilds: { esbuild: true }` | ✅ 同形 |
| node_modules 布局 | pnpm 隔离式（`.pnpm/<pkg>/node_modules` 嵌套） | `nodeLinker: hoisted` 扁平布局 | ⚠️ 有意简化 |
| TypeScript peer 范围 | `>=5 <7` | `>=5 <7` | ✅ 一致 |
| Corepack | 文档要求 Corepack 启用的 pnpm | 本地 Node 自带 Corepack 0.36.0，但直接使用 `.local/bin/pnpm` | ⚠️ 等价 |
| Git | `>=2.26`（lefthook / hooks 需要） | 当前环境未安装 | ⚠️ 骨架不需要 |
| Cordis | vendored `@deepseek-ai/cordis@4.0.0-rc.11` + loader rc.5 + include 1.0.4 | 公共 `cordis@4.0.0-rc.12` + loader rc.9 + include 1.2.0 | ⚠️ 有意偏离 |

说明：

- **Node / pnpm 已对齐。** 24.22.2 落在 harness 支持的 Node 24 线上；pnpm 版本逐字一致，依赖安装、frozen lockfile 和构建脚本白名单行为相同。
- **编译器语义已对齐。** `tsconfig.base.json` 现在使用 harness 的 `target`、`module`、`moduleResolution`、严格性开关和 `@dsh-mini/*` 源路径映射。相对导入按 harness 习惯写显式 `.ts` 后缀，由 `rewriteRelativeImportExtensions` 在构建时改写为 `.js`。根 `tsconfig.json` 仍是 `noEmit` 的单程序检查；harness 的 solution + project references 构建拓扑属于后续生产构建阶段，不影响当前源码开发。
- **node_modules 使用扁平布局。** `pnpm-workspace.yaml` 设置 `nodeLinker: hoisted`，依赖直接出现在根 `node_modules/`，不再有 `.pnpm/<pkg>/node_modules` 的逐层嵌套；workspace 包自己的 `node_modules/` 只保留指向兄弟包的符号链接。代价是不再严格隔离 peer 依赖。
- **TUI 使用 pi-tui。** `@earendil-works/pi-tui@1.6.1` 是纯 ESM、无安装脚本，要求 Node ≥22.19（当前 `.local` 的 24.22.2 满足）。界面使用 `TuiAltScreen` 承担备用屏、差分渲染、滚动与鼠标选择；视觉 token 仍集中在 `apps/cli/src/theme.ts`，`docs/tui-style.md` 继续作为设计规范。
- **Corepack 未启用。** `.local` 里已经有固定版本的 pnpm 可执行文件，`packageManager` 字段也固定为 11.28.5，因此行为等价；如果希望完全走 harness 的 Corepack 流程，执行 `corepack enable` 即可。
- **Git 暂未安装。** 当前没有 `postinstall` / lefthook / git-backed 功能，骨架不依赖 Git；接入 hooks 或 workspace diff 能力前需要补装 Git 2.26+。
- **Cordis 版本是有意偏离。** harness 使用自己 vendor 并打过本地补丁的 `@deepseek-ai/cordis@4.0.0-rc.11`，不是公共 npm 上的 `cordis`；dsh-mini 使用公共 `cordis@4.0.0-rc.12`。两者同属 4.0.0-rc 代际，骨架用到的 Context / Service / 事件 / effect API 在公共 rc.12 中都存在。`loader` 与 `include` 跟随公共 Cordis 的 peer 版本（rc.9 / 1.2.0），不能单独降到 harness 的 rc.5 / 1.0.4。Phase 1 的业务代码只依赖 `ctx` 和事件契约，不依赖 fork 私有补丁；如果后续需要 harness 的 loader 补丁，再单独评估 vendor。

验证命令：

```sh
source ./scripts/env.sh
CI=true pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
node --import tsx/esm --input-type=module -e "await import('@dsh-mini/llm')"
```

## 与 deepseek-harness 的取舍

为了保持“最小”，骨架主动丢掉了很多东西，但保留了它们的 seam 形状：

- session 默认使用 JSONL 持久化（`~/.dsh/sessions`），可通过替换 `session-persistence` 行切换到其他后端
- 每个 seam 只提供一个默认 provider（智谱 GLM / DeepSeek、local fs、本机 HTTP fetch、Tavily Search）
- 没有 HMR、plugin market、settings UI
- 没有 MCP、subagent、agent team、workflow、compaction
- 已有基础文件沙箱（`fs-local` + `sandbox-policy`），但没有审批服务、凭证层和系统级进程沙箱
- boot 逻辑简化为「数组 patch + 按 id 覆盖」

这些省略不影响后续按 harness 的方式把能力逐个插回来。

## 文档

- [架构设计](docs/architecture.md)
- [插件作者指南：新增一个工具](docs/plugin-authoring.md)
- [Cordis 教程：持续并发爬取 Agent](docs/cordis-tutorial.md)
- [产品需求：深度信息爬取与事件归因](docs/product-requirements.md)
- [工具契约](docs/tool-catalog.md)
- [网页搜索设计：多提供方接入与 Tavily 默认 provider](docs/web-search-design.md)
- [web-search 后端扩展：Serper 与质量自适应排序](docs/web-search-backends.md)
- [web-browser 设计：面向 Agent 的浏览器自动化](docs/web-browser.md)
- [TUI 视觉规范](docs/tui-style.md)
- [实现路线图](docs/roadmap.md)
