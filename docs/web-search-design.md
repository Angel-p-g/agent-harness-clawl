# 网页搜索设计：Tavily 默认 provider 与多提供方接入

| 项 | 内容 |
|---|---|
| 状态 | Phase 1–3 完成；Phase 4 的 provider 与工具链路已验证，TUI 展示待手工检查 |
| 日期 | 2026-11-26 |
| 默认接口 | [Tavily Search API](https://docs.tavily.com/documentation/api-reference/endpoint/search) |
| 关联文档 | [架构设计](architecture.md) · [工具契约](tool-catalog.md) · [实现路线图](roadmap.md) |

> 基础 bundle 的搜索 provider 已切换为 Tavily。已删除直连 DeepSeek Search API 的
> `web-search-deepseek-api`；`web-search-deepseek` 保留在 workspace，作为 legacy 服务端搜索实现。

## 1. 结论摘要

1. 新增包 `packages/web/web-search-tavily`，实现 `WebSearchProvider`，provider id 为 `tavily`。
2. 它直接调用 `POST https://api.tavily.com/search`，使用
   `Authorization: Bearer <TAVILY_API_KEY>`，不经过模型调用。
3. `web-search` 工具、schema、参数校验和结果格式不变；`WebSearchSource` 已能承接
   Tavily 的 `title` / `url` / `content` / `published_date`。
4. 基础 bundle 只加载 Tavily 一个搜索 provider，因此无需配置 `searchProvider` 即可自动选择。
5. CLI 启动时读取项目 `.env` 与 `~/.dsh/.env`，并兼容普通 `KEY=value` 和 JSON 风格的
   `"KEY": "value",` 行。`TAVILY_API_KEY` 由此进入启动环境，provider 不直接解析文件。
6. 搜索仍支持显式、有序的 `searchFallbacks`。Tavily 的超时、网络失败、429、5xx、
   重试耗尽或凭据缺失可降级到下一个已装配的 provider。
7. 每个直连搜索厂商一个包；`tool-web` 不知道任何厂商，选择、凭据和网络错误都留在
   provider 包内。
8. `web-fetch` 已按同一 provider 结构扩展：`web-fetch-tavily` 调用 Tavily Extract，
   基础 bundle 默认使用它；`web-fetch-http` 保留为 legacy 本地抓取实现。fetch 暂不
   提供多 provider 降级链。

## 2. 分层与目录

```text
tool-web                模型可见的 web-search / web-fetch
   │  schema、参数校验、结果裁剪、展示
   ▼
ctx.web                  provider 注册表、选择规则、就绪检查、maxResults 兜底
   │
   ├── web-search-tavily             ← 默认，直连 Tavily Search
   └── web-search-deepseek           ← legacy，Messages + web_search_20250305
```

```text
packages/web/
├── web/                          # seam、选择规则、类型
├── web-search-tavily/            # 默认
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts              # Cordis 插件：Config、注册、就绪检查
│       ├── credential.ts         # credentials / launch environment 读取
│       ├── provider.ts           # 请求构造、HTTP、重试、响应映射
│       └── types.ts              # Tavily 线格式
├── web-search-deepseek/          # legacy 服务端搜索
├── web-fetch-tavily/             # 默认 fetch provider
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts              # Cordis 插件：Config、注册、就绪检查
│       ├── credential.ts         # credentials / launch environment 读取
│       ├── provider.ts           # Extract 请求、HTTP、重试、响应映射
│       └── types.ts              # Tavily Extract 线格式
├── web-fetch-http/               # legacy fetch provider
└── tool-web/                     # 模型可见工具
tests/
├── web-search-tavily.spec.ts
├── web-fetch-tavily.spec.ts
├── web-runtime.spec.ts
├── web-tool-invocation.spec.ts
└── env.spec.ts
```

每个 provider 包职责很小：

- `types.ts` 只放 wire types，不依赖 Cordis。
- `provider.ts` 实现 `WebSearchProvider`，所有选项由构造函数注入，不读全局配置。
- `index.ts` 负责 Cordis 生命周期、配置解析和注册。
- `credential.ts` 只负责凭据解析，便于请求路径与就绪检查复用。

## 3. 选择与降级

`ctx.web` 在每次调用时解析 provider，不依赖注册顺序：

| 情况 | 结果 |
|---|---|
| 配置了 `searchProvider`，且已注册、`available()` 为 true | 使用该 provider |
| 配置了但未注册 | `WEB_PROVIDER_CONFIGURED_MISSING` |
| 配置了但不可用 | `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` |
| 未配置，恰好一个可用 provider | 自动选择 |
| 未配置，多个可用 provider | `WEB_PROVIDER_AMBIGUOUS` |
| 未配置，没有可用 provider | `WEB_PROVIDER_UNAVAILABLE` |

配置 `searchFallbacks` 后，主 provider 之后按声明顺序追加 fallback id；重复项和与主
provider 相同的 id 会被忽略。未注册或 `available()` 为 false 的 fallback 不会被调用，
但原因会保留在最终聚合错误中。基础 bundle 只装配 Tavily，所以默认没有歧义。

降级边界：

- 可降级：网络异常、超时、HTTP 408/429/5xx、Tavily 434、重试耗尽、凭据缺失。
- 不可降级：调用方取消（`WEB_ABORTED`）、HTTP 400/413/422，因为另一个后端大概率会
  拒绝同一个请求。
- 每次实际切换发出 `web/provider-fallback`，携带 `from`、`to` 和触发错误。
- 全部候选失败时，单个失败原样抛出；多个失败聚合为带 `AggregateError` 的
  `WEB_PROVIDER_ERROR`。

降级按 provider 粒度进行，不合并不同后端的搜索结果：一个 query 最终由第一个成功的
provider 回答。多个 query 仍由 `tool-web` 并发执行、轮转合并、按 URL 去重。

## 4. Tavily 适配

### 4.1 请求映射

接口：`POST {baseURL}/search`，默认 `baseURL = https://api.tavily.com`。

| seam 字段 | Tavily 字段 | 规则 |
|---|---|---|
| `request.query` | `query` | 原样传递，不改写搜索语法 |
| `request.maxResults` | `max_results` | 限制到 \(1 \le max\_results \le 20\)；未提供时用 10 |
| 无 | `search_depth` | 固定 `basic`：1 个 API credit，避免自动升到 `advanced` |
| 无 | `include_answer` | 固定 `false`：答案由模型组织，不额外生成 |
| 无 | `include_raw_content` | 固定 `false`：正文交给 `web-fetch` |
| 无 | `include_images` | 固定 `false`：seam 不消费图片 |
| 无 | `topic` | 不发送，使用 API 默认 `general` |
| 无 | `include_domains` / `time_range` | v1 不暴露；`WebSearchRequest` 没有对应字段 |

`max_results` 是成本/延迟优化，不是最终上限。`ctx.web.search()` 仍会按 `maxResults`
截断 `sources[]` 并设置 `truncated`。

### 4.2 响应映射

成功响应示例：

```json
{
  "query": "Tavily Search API",
  "answer": null,
  "results": [
    {
      "title": "Tavily Search",
      "url": "https://example.com/tavily-search",
      "content": "Tavily returns ranked search results for agents.",
      "score": 0.91,
      "raw_content": null,
      "published_date": "Tue, 11 Mar 2025 17:00:00 GMT"
    }
  ]
}
```

映射到 seam：

| Tavily 字段 | seam 字段 | 规则 |
|---|---|---|
| `results[].url` | `WebSearchSource.url` | 必填；缺失或空字符串的条目跳过 |
| `title` | `title` | 非空时保留 |
| `content` | `summary` | 非空时保留；`tool-web` 会压成单行并截到 800 字符 |
| `published_date` | `publishedAt` | 可解析时转成 ISO-8601；缺失或不可解析时省略 |
| `answer` | `WebSearchResult.content` | 仅当响应携带非空答案时保留 |
| `score` | 不映射 | 排序信号；当前没有消费者 |
| `raw_content` | 不映射 | 固定请求 `false`；正文走 `web-fetch` |
| `results: []` | `{ sources: [], truncated: false }` | 正常空结果 |

行为约定：

- 保留 API 返回顺序；同一响应内按 URL 去重，首次出现者优先。
- `truncated` 始终为 `false`；截断由 seam 负责。
- Tavily 的 `content` 是每个来源的摘录，语义上对应 seam 的 `summary`，不是结果级
  `content`。把多个来源的正文塞进 `WebSearchResult.content` 会失去归属，也会把大段
  文本带入上下文。
- v1 不请求 `include_published_date`，因为该字段仍标注 beta；如果响应里出现可用日期，
  provider 仍会规范化后保留。

### 4.3 一次典型请求

工具层一次调用可能包含多个 query。每个 query 独立调用一次 Tavily：

```json
{
  "query": "Tavily Search API",
  "max_results": 5,
  "search_depth": "basic",
  "include_answer": false,
  "include_raw_content": false,
  "include_images": false
}
```

多个 query 并发执行，每个 query 都是一次独立、可能计费的搜索请求。

## 5. 凭据与 `.env`

认证头：

```http
Authorization: Bearer <Tavily API Key>
Content-Type: application/json
```

配置：

```ts
interface Config {
  /** 字面量 key；优先使用 apiKeyEnv，避免密钥进入配置文件。 */
  apiKey?: string
  /** 凭据引用；默认 TAVILY_API_KEY。 */
  apiKeyEnv: string
  /** API 根地址；默认 https://api.tavily.com。 */
  baseURL: string
  /** 单次 search 的总预算，包含凭据解析和重试。 */
  timeoutMs: number
  /** 可重试失败的最大重试次数。 */
  maxRetries: number
}
```

`resolveTavilyApiKey(ctx, ref)` 的读取顺序：

1. 已安装 `ctx.credentials` 时以它为权威来源；store 中不存在就是未配置，不再回退。
2. 否则读取 `launchEnvironmentOf(ctx)`；CLI 启动时已把 `.env` 值写入环境。

CLI 的 `.env` 加载规则：

- 默认读取当前工作目录的 `.env`，再读取 `~/.dsh/.env`。
- 进程环境变量优先，其次项目 `.env`，最后 `~/.dsh/.env`。
- 支持 `KEY=value`、`export KEY=value`、`"KEY": "value",`、单双引号和空值。
- 不通过 shell `source`，因此不会执行文件内容；带冒号或引号的编辑器配置行也不会
  让启动失败。
- 解析失败的行会跳过，不打印键值，避免密钥进入日志。

就绪语义：

- `available()` 只做本地检查：key 来源存在、`baseURL` 可解析、超时和重试参数合法。
  不发网络请求。
- `ready()` 只检查凭据是否配置，不验证 key 是否正确，也不访问网络。读取 store 失败时
  返回 false。
- 没有 key 时 `web-search` 不会进入该步的工具集合；如果绕过就绪检查直接执行，会得到
  `WEB_PROVIDER_CREDENTIAL_MISSING`，错误信息指向 `TAVILY_API_KEY`、credentials
  store、`.env` 和 `apiKey` 配置。
- 端点独立于对话模型；不使用 DeepSeek 的 `DEEPSEEK_BASE_URL`。

## 6. 超时、取消与重试

- 每次 `search()` 建立一个总预算：调用方 signal 与 `timeoutMs` 合并；预算覆盖凭据
  解析和所有重试。
- 调用方取消 → `WEB_ABORTED`，保留 `signal.reason`。
- 预算耗尽 → `WEB_PROVIDER_ERROR`，消息写明超时时间和端点。
- 重试：HTTP 408、429、5xx、Tavily 434，以及网络层异常。
- 不重试：400、401、413、422、432、433，以及响应体无法解析。
- 默认 `maxRetries = 2`（最多 3 次尝试）；退避从 250 ms 开始指数增长，加入抖动，
  单次上限 2 s。
- 429 或 5xx 带 `Retry-After` 时按该值等待，上限 5 s。
- 搜索是只读请求，重试通常安全；极端情况下“服务端已成功、客户端未收到响应”可能
  重复计费，可用 `maxRetries: 0` 关闭重试。

错误映射：

| 条件 | 是否重试 | 错误信息要点 |
|---|---|---|
| 400 / 422 | 否 | 请求参数不合法；不可降级 |
| 401 | 否 | Tavily API Key 缺失或无效；提示 `TAVILY_API_KEY` |
| 413 | 否 | 请求体过大；不可降级 |
| 429 | 是 | 请求过多；重试耗尽后提示降低并发 |
| 432 | 否 | 套餐用量超限 |
| 433 | 否 | Pay-as-you-go 限额超限 |
| 434 | 是 | Flex tier 容量暂时不足 |
| 5xx | 是 | 服务端错误；重试耗尽后报错 |
| 网络异常 | 是 | 连接失败；重试耗尽后报错 |
| 调用方取消 | 否 | `WEB_ABORTED` |
| 总预算耗尽 | 否 | 超时；消息包含 `timeoutMs` |
| 响应不是合法 JSON 或 `results` 不是数组 | 否 | 响应无法解析；包含端点和状态码 |

错误消息不包含 API key。HTTP 状态、Tavily 的 `detail.error` 或 `detail[].msg`、端点
和可操作的下一步都会保留。

## 7. 装配

基础 bundle：

```yaml
- id: web-search-tavily
  name: '@dsh-mini/web-search-tavily'
  config:
    apiKeyEnv: TAVILY_API_KEY
```

需要同时安装多个 provider 时，在 profile 或用户 patch 中显式选择：

```yaml
- id: web
  name: '@dsh-mini/web'
  config:
    searchProvider: tavily
    searchFallbacks: [deepseek-official]
```

或者设置 `DSH_WEB_SEARCH_PROVIDER=tavily`。fallback 行必须在该 composition 中实际
加载；未注册的 fallback 不会被调用，只会在最终错误中说明。

## 8. 新增一个 provider

1. 新建 `packages/web/web-search-<vendor>`，实现 `types.ts`、`provider.ts`、
   `credential.ts`、`index.ts`。
2. 在 `tsconfig.base.json` 增加路径映射。
3. 在 `packages/bundle/base/package.json` 增加 workspace 依赖（如果基础 bundle 加载）。
4. 在 bundle patch 中增删 provider 行。
5. 添加映射、认证、错误、取消、超时和重试测试。
6. 更新 README、architecture、tool-catalog 和本文。

不需要改 `ctx.web`，也不需要改 `tool-web`。

## 9. 测试

`tests/web-search-tavily.spec.ts` 覆盖：

1. 完整响应映射：`title`、`url`、`content`、`published_date` 正确进入 seam。
2. 可选字段缺失或不可解析时不伪造。
3. 空结果成功返回。
4. `maxResults` 映射与 1–20 边界。
5. URL 去重与顺序保留。
6. Bearer 认证，key 不出现在错误消息中。
7. 400、401、413、422 的错误信息与 `fallbackable`。
8. 429 重试成功；5xx 重试耗尽。
9. 已取消 signal 不发起请求；请求中取消得到 `WEB_ABORTED`。
10. 超时、非法 JSON、`results` 非数组。
11. 缺少凭据不发起请求。
12. `available()`、`ready()`、插件注册身份。
13. 从 launch environment 读取 `TAVILY_API_KEY` 并用于真实请求头。

`tests/env.spec.ts` 覆盖 `.env` 解析与优先级。`tests/web-tool-invocation.spec.ts`
启动完整 headless composition，通过 `ctx.tools.execute()` 执行 `web-search`，并断言
Tavily 的 URL、Bearer 头和请求体。`tests/web-runtime.spec.ts` 覆盖 seam 的降级、
取消、聚合错误和就绪检查。

## 10. 验证状态

- 单元与集成测试：`tests/web-search-tavily.spec.ts` 22 项、`tests/env.spec.ts` 3 项，
  加上工具调用与 seam 测试，使用 stub `fetch`，不消耗真实 Tavily credit。
- 真实 provider：已用 `.env` 中的 `TAVILY_API_KEY` 直连 Tavily，返回 3 条来源，
  `content` 正确映射为 `summary`。
- 完整工具链路：已启动 headless composition，经 `ctx.tools.execute()` 执行
  `web-search`，Tavily 请求头和结果渲染均正常。
- 待手工检查：交互式 TUI 中的调用行、来源卡片和失败提示。
- 失败路径：无 key、错误 key、429、超时和网络错误由单元测试覆盖；真实账号级限流
  尚未验证。

## 11. 分阶段状态

### Phase 1：Tavily provider 与单元测试（已完成）

- 新建包、wire types、provider、凭据读取和测试。
- 请求固定使用 `basic`，不请求答案、正文或图片。

### Phase 2：装配与 `.env`（已完成）

- 基础 bundle 切换到 Tavily。
- 更新 `tsconfig.base.json`、bundle 依赖、README、architecture、tool-catalog、roadmap。
- CLI 增加容错 `.env` 加载；`scripts/tui.sh` 不再 `source` `.env`。

### Phase 3：多 provider 与降级（已完成）

- `ctx.web` 提供显式 `searchFallbacks`、`WebError.fallbackable` 和
  `web/provider-fallback` 事件。
- Tavily 与 DeepSeek provider 都实现同一套超时、重试、取消和错误语义。

### Phase 4：真实环境验证（核心链路已完成）

- 已使用真实 `TAVILY_API_KEY` 运行 provider 直连搜索。
- 已通过 `ctx.tools.execute()` 验证完整工具链路。
- TUI 交互展示待手工检查。

## 12. 与 legacy DeepSeek 服务端搜索的差异

| 项 | Tavily | `web-search-deepseek` |
|---|---|---|
| 调用方式 | 一次独立的 Search API 请求 | 一次完整的 Messages 模型调用，内嵌 `web_search_20250305` |
| 成本 | 按 API credit，`basic` 为 1 credit | 模型 token 与模型延迟 |
| 结果摘录 | `content` → `summary` | `citations[].cited_text` → `snippet` |
| 发布日期 | `published_date`，beta，默认不请求 | `page_age` |
| 生成答案 | `answer`，默认不请求，provider 不使用模型文本 | 有模型文本，但 provider 只取搜索结果块 |
| 认证 | `TAVILY_API_KEY` | `DEEPSEEK_API_KEY` 或账号 token |
| 默认装配 | 是 | 否，仅作 legacy 显式装配 |

直连 DeepSeek Search API 的 `web-search-deepseek-api` 已删除；如果仍需要 DeepSeek
搜索，使用上表中的 legacy provider。
