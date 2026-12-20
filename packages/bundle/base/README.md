# @dsh-mini/bundle-base

最小可用 agent 的共享基础层。`cordis.patch.yml` 是唯一的产品契约，本包不包含运行时逻辑。

## 插入的行

| 分组 | 行 |
|---|---|
| 时钟 | `timer` |
| 模型 | `llm`, `llm-deepseek`, `llm-seed`（seed 路由）, `llm-zhipu`（复用 `@dsh-mini/llm-seed`，智谱 GLM 路由） |
| 核心 | `session`, `session-projection`, `session-persistence`, `system-prompt`, `tools`, `tool-executor-native`, `tool-experience` |
| 文件系统 | `fs-local`, `sandbox-policy`, `working-directory`, `tool-fs` |
| Web | `web`, `web-fetch-http`, `web-fetch-tavily`, `web-search-tavily`, `tool-web` |
| Agent | `agent`, `agent-loop` |

## 覆盖方式

上层 patch 通过 `id` 定位并替换整行 `config`：

```yaml
- id: agent-loop
  config:
    maxParallelToolCalls: 12
```

不会做深合并。若要改一个字段，必须重述该行的完整配置。

`agent-loop` 内置回答拦截：当某一轮以“建议调用”“需要进一步验证”等推诿措辞结束时（“未能获取/无法获取”这类失败汇报仅在该轮从未执行过任何工具调用时才算推诿；已经调用过工具后的诚实失败结论会正常展示），该回答只记为 `assistant/attempt`（不进入会话正文），并向模型注入同一轮的纠偏消息，要求它立即执行工具。已经执行过工具的回答里，“需进一步验证”这类附注措辞同样放行——只拦截“我将调用/接下来调用”式从未兑现的空头承诺。每轮最多纠偏 2 次；仍然只说不做时，本轮以 `ANSWER_GUARD_EXHAUSTED` 失败，推诿内容不会展示给用户。

persona 要求终答先读答案契约：第一行直接给出题目要求的最小答案（覆盖必需字段、格式、单位与口径），题目明确要求“只返回”或固定格式时只输出该答案本身；证据不完整或口径不一致时先给最佳候选并标注“推断（置信度：中/低）”，说明未核实字段，不编造缺失字段；同时带失败归类路由（登录墙/验证码、反爬/访问受限、空壳页、超时、额度受限、页面缺字段、附件不可辨认分别对应换来源、换检索维度或基于已读内容作答，不重试失败页面或同域名其他页面，不绕过登录验证）。persona 还带“认输机制”：换过至少 2 组关键词、抓过至少 2 个不同网页仍找不到目标信息时，立即停止调用工具；有最佳候选先给出并标注推断置信度，完全没有候选才如实回答“抱歉，经过网络搜索，未能找到该信息的明确来源”，附上实际读过正文的参考链接（读不到正文的页面只点名说明正文不可用）；`web-fetch` 运行时还会拒绝同一会话内对已读 URL 的重复抓取，但正文被截断时可按页尾提示用 `start_char` 从缓存续读；`web-evidence` 已读取的页面可用 `web-fetch` 从缓存打开一次，带 `#fragment` 的同一页面共享缓存；抓取失败的 URL 最多再试一次，从物理上斩断死循环。网页图片、榜单图或图表等视觉事实在 `web-image` 可用时改用 `web-image` 读取；同一图片 URL 第二次更换 `prompt` 可复用已下载图片再问一次，避免被截断的分析无法继续。`web-fetch` 走显式降级链：Tavily Extract（`tavily`）优先代抓并返回正文章 Markdown，失败或凭据缺失时自动切换到本机匿名 HTTP（`http`）；两条链都失败时向模型明确报错“该网页彻底不可达”并附各 provider 的失败原因。TUI 渲染层还会剥掉推理开头的“好的，用户…”式客套话（只影响显示，不影响模型上下文）。persona 另要求每一步思考直接接续上一步的工具结果，不得用“好的，用户需要…”式复述重新开场，也不得假设未收到的结果。模型请求的瞬态失败（传输错误、限流、5xx、空闲超时）由 provider 声明的 `retryPolicy` 在 adapter 内重试（默认最多 5 次、指数退避），且只在尚未输出任何内容时重试，不再让一次网络抖动直接终止整轮。

## 不包含

持久化后端已启用：`session-persistence` 每个会话写入 `~/.dsh/sessions` 下的一个 JSONL 文件，支持 `--continue` / `--resume`。`tool-experience` 只在进程内保存结构化工具经验，不落盘，通过受限 prompt 提示和每轮最多 2 次同轮纠偏影响后续调用。UI、MCP、subagent、审批与系统级进程沙箱、上下文压缩、telemetry 不包含在本 bundle 中。这些能力通过新增插件行接入，而不是修改本 bundle。文件沙箱本身已经启用：`fs-local` 为 `workspace-write`，读取限制在启动目录，写入限制在会话工作区和系统临时目录。
