# 设计文档：web-search 后端扩展（Serper）与质量自适应优先级

状态：已实现（`packages/web/web-search-serper`、`packages/web/web-search-quality`，seam 改动在 `packages/web/web`）。本文描述两件事：接入 Serper 搜索后端；让 `web-search` 能依据检索质量与工具调用过程的准确程度（如"短时间内检索命中"）动态调整后端优先级。

## 1. 目标与范围

- **新增 `@dsh-mini/web-search-serper` provider**：直连 Serper（Google 搜索结果），与 `web-search-tavily` 平级，注册到 `ctx.web` 的 search 注册表。
- **质量自适应排序**：当注册了多个搜索后端时，按运行时质量信号动态调整候选顺序，替代"配置固定顺序、只向后回退"的静态策略。
- **范围外**：fetch 链路不变（Firecrawl → Tavily → HTTP）；用户 yes/no 反馈已由 `task-memory` 承担，本文不重复建模，仅预留对接点；不引入任何隐藏优先级链——排序策略必须是显式配置。

## 2. Serper provider 规格

API 已实测确认（2026-12-07，`num: 3` 探针，HTTP 200）：

- 端点：`POST https://google.serper.dev/search`
- 认证：请求头 `X-API-KEY: ${SERPER_API_KEY}`（非 Bearer）
- 请求体：`{"q": "...", "num": 10}`（`num` 即结果数上限；`gl`/`hl` 本期不暴露）
- 响应：`organic[]`（`title`/`link`/`snippet`/`position`/`date?`）、可选 `answerBox`、`knowledgeGraph`、`peopleAlsoAsk`、`relatedSearches`、`credits`

映射到 seam 的 `WebSearchResult`：

| Serper 字段 | seam 字段 |
|---|---|
| `organic[].link` | `sources[].url`（按 `position` 排序、URL 去重） |
| `organic[].title` | `sources[].title` |
| `organic[].snippet` | `sources[].summary` |
| `organic[].date` | `sources[].publishedAt`（解析为 ISO-8601，失败则省略） |
| `answerBox.snippet`/`answerBox.answer`、`knowledgeGraph.description` | `content`（取第一个非空者；无则为空结果） |

错误与重试策略对齐 `web-search-tavily`：一个 deadline 覆盖凭据解析与全部重试；408/429/5xx 可重试；400/413/422 标记为不可回退（换个后端同样会拒绝）；401 提示检查 `SERPER_API_KEY`；取消/超时归一为 `WEB_ABORTED` / 带超时原因的 `WEB_PROVIDER_ERROR`。重定向一律失败（`redirect: 'error'`），不向第三方转发 API key。

成本提示写入 provider 的 picker description：每次搜索消耗 1 credit。

配置（与 tavily 同构，全部带默认值）：`apiKey`（secret）、`apiKeyEnv`（默认 `SERPER_API_KEY`）、`baseURL`（默认 `https://google.serper.dev`）、`timeoutMs`（默认 30s）、`maxRetries`（默认 2）。

## 3. 质量自适应优先级

### 3.1 信号

| 信号 | 来源 | 含义 |
|---|---|---|
| 搜索成功 + 结果非空 + 延迟低 | 新增 seam 事件 `web/search-result` | 该后端"快速命中"，加正分 |
| 搜索成功但结果为空或延迟高 | 同上 | 弱正分/低分 |
| 搜索失败触发回退 | 既有事件 `web/provider-fallback` | 记为失败，重负分 |
| **短时间检索命中** | `tools/result`（`web-fetch` 成功，且 URL 出现于某后端最近的搜索结果中，窗口 ~60s） | 模型采信了该后端的结果并成功读到正文，是该后端质量的最强正信号 |
| 检索踩空 | `tools/result`（`web-fetch` 失败，URL 来自某后端的结果） | 该后端给出了垃圾来源，负分 |

### 3.2 评分与排序

新插件 `@dsh-mini/web-search-quality`（service `ctx.searchQuality`）维护每个 search provider 的质量分：

- 每次结果对分数做 EWMA 更新（α=0.3，从中性值 0.5 起步）：快速命中（≤2s 且非空）记满分 1.0，普通成功记 0.7，空结果记 0.2，回退失败记 0；`web-fetch` 命中某后端近期给出的 URL 按满分记入一次，踩空按零分记入一次。
- 时间衰减：分数向中性值 0.5 回落（半衰期约 30 分钟），避免一次偶发事故长期封杀一个后端。
- 持久化：每个后端的分数、样本数与最后更新时间写入 harness home 下的 `web-search-quality.json`（默认 `~/.dsh`，随 `$DSH_HOME` 变化，可由插件配置 `statePath` 覆盖）。重启后恢复证据并沿用时间衰减，因此"上次刚验证过的后端"仍会被优先，久未使用的证据则自然淡出。文件写入是 best-effort：文件损坏或目录不可写时从冷启动开始，不影响搜索本身。
- 防抖：只有当候选首位的分数领先当前首位 ≥0.05 时才交换顺序，避免来回抖动；样本 <3 次时保持配置顺序（冷启动尊重显式配置）。
- `web-search-quality` 不直接调用 provider，也不改写 `web` 的配置——它只产出顺序，由 seam 执行选择，所有权不变。

### 3.3 seam 改动（`@dsh-mini/web`）

- 新增事件 `web/search-result`：每次搜索成功后发出 `{ capability: 'search', providerId, durationMs, sourceCount, urls }`（`urls` 为本次结果的 URL 列表，供命中归因）。
- 新增 `registerSearchRanker(ranker)`：`ranker.order(ids: readonly string[]): readonly string[]`。`WebRuntimeConfig` 增加显式配置 `searchOrder: 'configured' | 'quality'`（默认 `'configured'`）。仅当值为 `'quality'` 且已注册 ranker 时，`planProviders` 用 ranker 对"主 provider + 回退列表"的整体候选排序；`'configured'` 时行为与现状完全一致。
- 排序改变会通过既有的 `web/provider-fallback` 无关；每次实际换序发出一条 debug 日志，便于排查"为什么这次先用 B 后端"。

### 3.4 组合配置（bundle base 预期形态）

```yaml
- id: web
  config:
    fetchProvider: firecrawl
    fetchFallbacks: [tavily, http]
    searchProvider: tavily        # 冷启动主后端
    searchFallbacks: [serper]
    searchOrder: quality          # 之后由质量分动态调整顺序

- id: web-search-tavily
- id: web-search-serper
- id: web-search-quality
```

## 4. 测试计划

- `tests/web-search-serper.spec.ts`：镜像 `web-search-tavily.spec.ts`——mock fetch、请求断言（头 `X-API-KEY`、`q`/`num`）、映射测试（organic/answerBox/date/去重）、错误分类（400 不可回退、401/429 可回退、重试与 deadline）。
- `tests/web-search-quality.spec.ts`：EWMA 更新、时间衰减、防抖阈值、样本数冷启动；短时间 web-fetch 命中/踩空归因（URL 出现在最近搜索结果）；状态序列化/恢复（含跨重启的时间衰减）、损坏文件的容错；`planProviders` 在 `searchOrder: quality` 下按 ranker 输出排序、`configured` 下不排序；候选全失败时聚合错误不变。
- 既有 `tests/web-runtime.spec.ts` 扩展：`web/search-result` 事件、`registerSearchRanker` 注册/注销。

## 5. 明确不做的事

- 不做按 query 内容的路由（如"技术问题用 A、新闻用 B"）——那属于 task-memory 的"适用范围"概念，本期只做全局质量排序。
- 不把用户 `/feedback` 直接接入排序（信号经过任务记忆再进入排序容易双重计权；预留 `ctx.searchQuality` 的对接点，后续由 task-memory 或人工策略驱动）。
- 不在 provider 内部自评分自选路，选择权始终在 seam。
