# 实现路线图

原则：每一期都能独立验证，不把“跑起来”拖到最后。骨架阶段（Phase 0）已经完成，`src/` 中只有契约注释。

产品层方向（深度爬取与事件归因）见 [产品需求](product-requirements.md)；本文只覆盖 dsh-mini 骨架的实现顺序。

## Phase 0 — 骨架（已完成）

- workspace、tsconfig、包清单
- profile / bundle / patch 分层
- 三个工具与所有 seam 的包边界、服务键、事件名
- 架构与工具文档

验收：目录与清单完整；`pnpm typecheck` 能在安装依赖后通过（当前源码全为空模块）。

## Phase 1 — Cordis kernel（已完成）

实现：

1. `core/scope`：scoped registration 原语。
2. `core/session`：内存 append-only log、`SessionEventMap`、`deriveMessages()`。
3. `core/tools`：`defineTool()`、注册表、参数与结果校验、执行流水线骨架。
4. `core/system-prompt`：section 注册、工具 schema 渲染。
5. `core/agent`：`Agent` 接口、注册表、`agent/*` 事件声明。
6. `core/agent-loop`：turn/step 状态机，使用假的 echo adapter 测试。

验收：

- 一个使用 echo adapter 的测试可以完成两轮 turn。
- 工具调用、结果回填、`tool/result` 顺序正确。
- 卸载插件后所有注册项消失。

## Phase 2 — CLI 与 composition（已完成）

实现：

- `apps/cli/src/boot.ts`：读取 profile、展开 bundle、按层应用 patch。
- `apps/cli`：`dsh-mini headless`、`--patch`、`--dump-config`、`--once`。
- `--dump-config` 输出最终 entry 列表，便于调试层叠。

验收：

- `dsh-mini --dump-config` 打印 base bundle 的全部行。
- `--patch` 可以覆盖某行的 config。
- 缺少 profile / bundle 时给出明确错误。

## Phase 3 — `read`（已完成）

实现：

- `fs/fs`：服务定义与 `fs/*` 事件。
- `fs/fs-local`：`readFile` / `stat` / `list`。
- `fs/tool-fs`：`read` 工具、行号渲染、offset/limit。
- 工作目录解析与路径展示。

验收：

- 读取大文件时遵守 limit 并标记 `truncated`。
- 不存在/目录/无权限返回结构化错误。
- 取消信号中断读取。

## Phase 4 — LLM adapters（已完成）

实现：

- `llm/llm`：消息、内容块、流事件、Adapter 接口。
- `llm/llm-deepseek`：Anthropic Messages 兼容适配、SSE 解析、工具调用增量拼接。
- `llm/llm-seed`：Ark 与智谱 GLM 共用的 OpenAI Chat Completions 兼容适配器（`seed` / `zhipu` 路由）。
- `llm/llm-openai-responses`：OpenAI Responses API 适配器（`openai-responses` 路由）；`llm-seed` 增加 `openai` Chat Completions 路由。
- 配置来自 env / bundle 行。
- `agent-loop` 接入真实 adapter。

验收：

- 单轮文本对话成功。
- 模型发起 `read` 调用并且 loop 能把结果送回模型。
- API 错误、超时、取消路径明确。

## Phase 5 — Web tools（已完成）

实现：

- `web/web`：provider 注册、就绪检查、显式 `searchFallbacks` 有序降级、`WebError.fallbackable`、`web/provider-fallback` 事件。
- `web/web-fetch-http`：重定向、大小上限、超时、HTML 抽取；基础 bundle 的兜底抓取 provider。
- `web/web-fetch-firecrawl`：Firecrawl v2 Scrape API 映射，基础 bundle 的首选抓取 provider。
- `web/web-fetch-tavily`：Tavily Extract API 映射，基础 bundle 的第二级抓取 provider。
- `web/web-search-tavily`：Tavily Search API 映射，基础 bundle 的默认搜索 provider。
- `web/tool-web`：`web-search` / `web-evidence` / `web-extract` / `web-fetch` schema、渲染、结构化错误。
- `web/*` 事件的默认策略（禁止私有地址等）。

验收：

- 无 key 时工具不进入 prompt，或执行时给出可读错误（二选一，需固定契约）。
- `web-fetch` 处理非 HTML 内容。
- 搜索结果与抓取结果都能回填到下一轮模型请求。

## Phase 6 — 打磨（已完成）

状态：统一错误格式与超时/取消测试已落地（各 provider 自带 deadline 预算，`tests/` 覆盖超时、取消、重试路径）；TUI REPL 与 `--once` 输出已实现；任务记忆已落地（`memory/task-memory`：`/feedback yes|no` 把带来源与更新时间的经验写回 `~/.dsh/memory`，带符号阈值与 30 天 TTL 防止错误经验被强化，`/memory list|clear` 管控）；跨会话 web 经验已落地（搜索后端的质量分持久化并按时间衰减恢复；`web-fetch-experience` 按域名记住抓取失败并在 30 天窗口内注入提示、跨过阈值时同轮纠偏；`web-browser-experience` 按 origin 记住登录态与打开失败）。主 Agent 任务计划已落地（`memory/plan`：`plan` 工具全量维护 1–20 步清单，`PLAN_POLICY` section 注入策略与当前进度，按会话持久化到 `~/.dsh/plans/<session>.json`；本轮更新过的计划若在结束前仍有未完成步骤，经 `agent/turn-stopping` 提醒一次，每轮最多一次）。端到端 smoke test 已覆盖 mock LLM 的三个层面：plan 的“规划—提醒—完成”链路（`tests/plan.spec.ts`）、子 Agent 派发与证据回传（`tests/subagent.spec.ts`），以及真实 CLI 进程的 `--once → 持久化 → --list-sessions → --continue` 链路（`tests/cli-e2e.spec.ts`）。文档补齐已完成：`docs/plugin-authoring.md` 提供面向本仓库的包骨架、插件契约、工具装配与测试流程，并以新增 `text-stats` 工具作为 cookbook（`docs/cordis-tutorial.md` 继续覆盖 Cordis 机制）。

## Phase 7 — 子 Agent 定向取证（已完成）

实现：

- `agent/subagent`：`subagent` 工具按需创建独立子 session（`parentSession`、`origin: subagent`、`delegationDepth`），继承父级 provider/model。
- 子 Agent 只保留已注册的 web 工具；scoped 的 `submit_evidence` 要求提交 `summary`、带 `source` 的 `findings` 与 `gaps`，调用即结束子 turn。
- 默认 8 个 step / 120 秒预算，超限取消；父工具取消同步取消子 Agent；达到委派深度上限后不能再派发。
- 主 Agent 只收到结构化证据；未提交时回退为子 Agent 最后一条回答并标记 `unsubmitted`。

验收：`tests/subagent.spec.ts` 中的 mock LLM 端到端覆盖“主 Agent 派发 → 子 Agent 搜索 → 提交证据 → 主 Agent 汇总”，并验证子 Agent 看不到 `plan` / `write`、未提交时回退文本。多层编排、agent team 与 workflow 仍明确不做。
