# 网页搜索设计：DeepSeek Search API 与多提供方接入

| 项 | 内容 |
|---|---|
| 状态 | Phase 1–2 已完成（provider、单元测试、bundle 切换、显式搜索降级与文档）；Phase 3 待真实验证 |
| 日期 | 2026-11-26 |
| 目标接口 | [DeepSeek 网页搜索与抓取](https://api-docs.deepseek.com/zh-cn/guides/search) |
| 关联文档 | [架构设计](architecture.md) · [工具契约](tool-catalog.md) · [实现路线图](roadmap.md) |

> 本文记录设计与实施状态。Phase 1 的 provider 包和单元测试、Phase 2 的 bundle 切换、
> 显式 `searchFallbacks` 降级与文档收尾均已落地；真实 API 验证留到 Phase 3。

## 1. 结论摘要

1. 新增包 `packages/web/web-search-deepseek-api`，实现 `WebSearchProvider`，provider id 为 `deepseek-search-api`。
2. 它直接调用 `POST https://api.deepseek.com/v1/tools/search`，使用 `Authorization: Bearer <DEEPSEEK_API_KEY>`，不经过模型调用。
3. `tool-web` 的 `web-search` 工具不需要改 schema、参数校验和结果格式；现有 `WebSearchSource` 的 `title` / `url` / `snippet` / `summary` / `publishedAt` 已经能完整承接该 API 的结果。
4. 基础 bundle 把搜索 provider 行从 `web-search-deepseek` 换成 `web-search-deepseek-api`。旧包仍留在 workspace，需要服务端搜索的用户可以显式插回。
5. 未来接入 Tavily、Brave、博查等“直连搜索 API”时，每个厂商一个包，实现同一个 `WebSearchProvider` 接口；通过 `web.searchProvider` 选择，不改工具层。
6. 搜索支持显式的有序后端降级：配置 `web.searchFallbacks: [tavily, brave]` 后，主 provider 的超时、网络失败、5xx、重试耗尽或凭据缺失会按顺序尝试下一个；全部失败时返回聚合错误并发出 `web/provider-fallback` 事件。
7. `web-fetch` 继续使用本地 HTTP provider。DeepSeek Fetch API 作为后续可选的第二个 fetch provider，不纳入本次搜索实现。

## 2. 现状

### 2.1 现有 seam 已经支持多提供方

[`packages/web/web/src/index.ts`](../packages/web/web/src/index.ts) 已经提供：

```ts
ctx.web.registerSearchProvider(provider)
ctx.web.search(request, signal)
ctx.web.searchReady(llmProvider?)
```

选择规则在每次执行时解析，不依赖注册顺序：

| 情况 | 结果 |
|---|---|
| 配置了 `searchProvider`，且 provider 已注册、`available()` 为 true | 使用该 provider |
| 配置了，但未注册 | `WEB_PROVIDER_CONFIGURED_MISSING` |
| 配置了，但不可用 | `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` |
| 未配置，恰好一个可用 provider | 自动选择 |
| 未配置，多个可用 provider | `WEB_PROVIDER_AMBIGUOUS` |
| 未配置，没有可用 provider | `WEB_PROVIDER_UNAVAILABLE` |

配置入口是 `ctx.web` 的 `searchProvider`，环境变量 `DSH_WEB_SEARCH_PROVIDER` 写入同一个字段，不存在隐藏优先级。

以上规则选出主 provider。配置 `searchFallbacks` 后，seam 会在此基础上构造有序候选
列表：主 provider 之后依次追加 fallback id，去重并跳过与主 provider 相同的 id；
未注册或 `available()` 为 false 的 fallback 不会被调用，但其原因会保留到最终聚合错误。
`searchProvider` 未配置且出现多个可用 provider 时，显式的 `searchFallbacks` 也可以
直接给出确定顺序，而不再报 `WEB_PROVIDER_AMBIGUOUS`。

### 2.2 现有 DeepSeek provider 不是目标接口

[`packages/web/web-search-deepseek/src/provider.ts`](../packages/web/web-search-deepseek/src/provider.ts) 当前做的是：

```text
POST https://api.deepseek.com/anthropic/v1/messages
  tools: [{ type: 'web_search_20250305', name: 'web_search' }]
```

它通过一次完整的 Messages 模型调用来触发服务端搜索，再从 `web_search_tool_result` 块和 citations 中提取来源。代价是每次搜索都有模型延迟和 token 消耗，结果结构也依赖 Anthropic 兼容层。

目标接口是独立的原始 JSON API：

```text
POST https://api.deepseek.com/v1/tools/search
Authorization: Bearer <DeepSeek API Key>
Content-Type: application/json
```

两者协议、返回结构、计费方式都不同，不能只改 `baseURL` 复用现有实现。

### 2.3 seam 其实已经为这个 API 留好了位置

两处注释可以直接证明：

- [`packages/web/web/src/types.ts`](../packages/web/web/src/types.ts) 的 `WebSearchRequest.maxResults` 明确写了：支持结果数控制的 provider 应把 `maxResults` 映射到 DeepSeek Search API 的 `count`。
- [`packages/web/tool-web/src/search.ts`](../packages/web/tool-web/src/search.ts) 的 `WEB_SEARCH_SUMMARY_MAX_CHARS = 800` 明确引用了 DeepSeek Search 指南给出的 600–800 字摘要区间。

因此这次工作的主体是“补一个 provider 适配器”，不是改 seam 或工具契约。

## 3. 目标与非目标

### 3.1 目标

- 使用 DeepSeek Search API 获得低延迟、无模型 token 成本的搜索结果。
- 把结果规范化到现有 `WebSearchResult` / `WebSearchSource`。
- 正确实现认证、取消、超时、重试、错误提示和就绪检查。
- 让后续厂商可以按同一模式接入，不需要修改 `tool-web`。
- 让基础 bundle 默认使用新接口，同时保留旧实现作为可选 legacy。

### 3.2 非目标

- 不做跨厂商的查询语法翻译。`query` 原样传给目标 API，包括 `site:`、`lang:`、`after:` 等 DeepSeek 支持的语法。
- 不把网页正文塞进搜索结果。`need_content` 固定为 `false`，需要正文时由 `web-fetch` 完成。
- 不做隐式 fallback。自动降级只发生在显式配置 `searchFallbacks` 时；未配置时多个 provider 同时可用仍报歧义错误。
- 不做结果缓存、配额面板、调用统计和并发限流器。这些可以以后作为独立插件加在 provider 外层。
- 不在本次实现 DeepSeek Fetch API。

## 4. 总体结构

### 4.1 分层

```text
tool-web                模型可见的 web-search / web-fetch
   │  schema、参数校验、结果裁剪、展示
   ▼
ctx.web                  provider 注册表、选择规则、就绪检查、maxResults 兜底
   │
   ├── web-search-deepseek-api     ← 本次新增，直连 Search API
   ├── web-search-deepseek         ← 保留，Messages + web_search_20250305（legacy）
   └── web-search-<vendor>         ← 未来：同一接口的其他直连搜索 API
```

`tool-web` 仍然不知道任何具体厂商。provider 的选择、凭据和网络错误都留在 provider 包内。

### 4.2 目录结构

```text
packages/web/
├── web/                          # 不变：seam、选择规则、类型
├── web-search-deepseek/          # 保留：legacy 服务端搜索
├── web-search-deepseek-api/      # 新增
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts              # Cordis 插件：Config、认证就绪、注册 provider
│       ├── provider.ts           # 请求构造、HTTP、重试、响应映射、错误转换
│       └── types.ts              # Search API 的线格式（请求/响应/错误）
├── web-fetch-http/               # 不变
└── tool-web/                     # 不变
tests/
└── web-search-deepseek-api.spec.ts
```

每个文件职责很小：

- `types.ts` 只放 wire types，不依赖 Cordis。
- `provider.ts` 实现 `WebSearchProvider`，不读全局配置，所有选项由构造函数注入。
- `index.ts` 负责 Cordis 生命周期、配置解析、凭据读取和注册，不实现协议细节。

### 4.3 为什么不做一个通用搜索 SDK

直连搜索 API 的请求体看起来相似，但认证方式、结果字段、错误码和分页语义差异很大。做一个字段映射 DSL 或通用 `SearchClient`，会把三件简单的事变成一层需要长期维护的抽象。

因此 v1 采用“一厂商一包、每包三个文件”的方式。等第二个直连 provider 出现、并且重试/取消/JSON 解析代码确实重复时，再把这些无厂商语义的 HTTP 辅助函数提取成共享包。这符合项目“实现量小、清晰、可维护”的约束。

## 5. DeepSeek Search API 适配

### 5.1 请求映射

接口：`POST {baseURL}/v1/tools/search`，默认 `baseURL = https://api.deepseek.com`。

| seam 字段 | API 字段 | 规则 |
|---|---|---|
| `request.query` | `query` | 原样传递；不解析、不改写搜索语法 |
| `request.maxResults` | `count` | 限制到 \(1 \le count \le 50\)；未提供时用 API 默认值 10 |
| 无 | `need_content` | 固定 `false`；正文交给 `web-fetch` |
| 无 | `ori_question` | v1 不发送；见 §11 的讨论项 |
| 无 | `localization` | 不发送；不把用户 IP 传给第三方 |
| 无 | 未知字段 | 不发送；API 本身也会忽略未知字段 |

`count` 是成本/延迟优化，不是结果上限的唯一保证。`ctx.web.search()` 仍会按 `maxResults` 对 `sources[]` 做最终截断并设置 `truncated`。

### 5.2 响应映射

成功响应：

```json
{
  "results": [
    {
      "rerank_score": 2.4,
      "title": "DeepSeek V4 模型发布",
      "url": "https://example.com/deepseek-v4",
      "snippet": "短摘要，通常 100–200 字符。",
      "summary": "长摘要，通常 600–800 字符，适合给模型阅读。",
      "content": "",
      "site_name": "Example News",
      "site_icon": "https://example.com/favicon.ico",
      "date": "2026-06-01T00:00:00+00:00",
      "authority": 3
    }
  ]
}
```

映射到 seam：

| API 字段 | seam 字段 | 规则 |
|---|---|---|
| `results[].url` | `WebSearchSource.url` | 必填；空字符串或缺失的条目跳过 |
| `title` | `title` | 非空时保留；空值不伪造 |
| `snippet` | `snippet` | 非空时保留 |
| `summary` | `summary` | 非空时保留；`tool-web` 会压成单行并截到 800 字符 |
| `date` | `publishedAt` | 非空时保留；API 已保证 RFC 3339 UTC |
| `rerank_score` | 不映射 | 排序信号；没有消费者，v1 丢弃 |
| `content` | 不映射 | `need_content=false` 时恒为空；正文走 `web-fetch` |
| `site_name` | 不映射 | 当前 UI 不展示；以后有展示需求再加可选字段 |
| `site_icon` | 不映射 | TUI 不显示图标 |
| `authority` | 不映射 | 当前不做过滤或排序 |
| `results: []` | `{ sources: [], truncated: false }` | 正常空结果，不是错误 |

行为约定：

- 保留 API 返回顺序；同一响应内按 `url` 去重，首次出现者优先。
- `truncated` 始终为 `false`；截断由 seam 负责。
- `content` 不设置，因为该 API 不生成答案文本。模型看到的“答案”来自每个来源的 `summary`，由模型自己组织并引用 URL。

### 5.3 为什么不映射 `content`

`WebSearchResult.content` 是一段 provider 生成的答案，不是“每个来源的正文”。DeepSeek Search 的 `content` 字段是每个结果各自的网页正文，两者语义不同。如果把它硬塞进 `content`，多来源时无法归属，也容易把大段网页文本带进上下文。

正确做法：

- 搜索只取 `snippet` / `summary`；
- 需要全文时，模型调用 `web-fetch`；
- 未来若要让单个来源携带正文，应给 `WebSearchSource` 增加可选 `content` 字段，而不是复用结果级 `content`。

### 5.4 一次典型请求

工具层一次调用可能包含多个 query。每个 query 独立调用一次 Search API：

```json
{
  "query": "DeepSeek V4 模型 发布",
  "count": 5,
  "need_content": false
}
```

`tool-web` 会并发执行，并按轮转方式合并结果、去重，最后截到 `searchMaxResults`。每个 query 都是一次独立、可能计费的搜索请求。

## 6. 执行语义

### 6.1 认证与就绪

认证头：

```http
Authorization: Bearer <DeepSeek API Key>
Content-Type: application/json
```

配置与凭据：

```ts
interface Config {
  /** 字面量 key；优先使用 apiKeyEnv，避免密钥进入配置文件。 */
  apiKey?: string
  /** 凭据引用；默认 DEEPSEEK_API_KEY。 */
  apiKeyEnv: string
  /** API 根地址；默认 https://api.deepseek.com。 */
  baseURL: string
  /** 单次 search 的总预算。 */
  timeoutMs: number
  /** 可重试失败的最大重试次数。 */
  maxRetries: number
}
```

- `apiKey` 存在时优先使用；否则通过 `resolveDeepSeekApiKey(ctx, apiKeyEnv)` 读取 credentials 服务或启动环境。
- `available()` 只做本地检查：`baseURL` 可解析、`timeoutMs` 为正、凭据解析器已接好。不发网络请求。
- `ready()` 只检查凭据是否配置，不验证 key 是否正确，也不访问网络。读取凭据失败时返回 `false`，因为搜索会在同一次读取上失败。
- v1 只支持 API Key，不复用 DeepSeek 账号登录 token。账号 token 的 header 约定与 Search API 的 `Authorization: Bearer` 不同；如果以后账号服务明确允许该端点，再单独设计。
- 缺失 key 时抛出 `WEB_PROVIDER_CREDENTIAL_MISSING`，错误信息说明可以设置 `DEEPSEEK_API_KEY`、通过 credentials 服务保存，或在配置里写 `apiKey`。
- 端点配置独立于对话模型：不要复用 `DEEPSEEK_BASE_URL`。如果需要环境变量覆盖，使用新名字 `DEEPSEEK_SEARCH_API_BASE_URL`，不要复用 legacy provider 的 `DEEPSEEK_SEARCH_BASE_URL`。

### 6.2 超时、取消与重试

- 每次 `search()` 建立一个总预算：`AbortSignal.any([调用方 signal, AbortSignal.timeout(timeoutMs)])`。
- 调用方取消 → `WEB_ABORTED`，保留 `signal.reason`。
- 预算耗尽 → `WEB_PROVIDER_ERROR`，消息写明超时时间和端点。
- 重试只针对可恢复失败：HTTP 408、429、5xx，以及网络层异常。
- 不重试：400、401、402、403、404、413，以及响应体无法解析。
- 默认 `maxRetries = 2`（最多 3 次尝试）；退避从 250 ms 开始指数增长，加入少量抖动，单次等待上限 2 s。
- 429 如果带 `Retry-After`，按该值等待，但上限 5 s，避免拖死整个工具调用。
- 搜索是只读请求，重试通常是安全的；极少数“服务端已成功、客户端未收到响应”的情况可能造成重复计费，可用 `maxRetries: 0` 关闭重试。

### 6.3 错误映射

v1 统一使用 `WEB_PROVIDER_ERROR` 承载 provider 失败，错误消息包含 HTTP 状态、API 返回的 `error.message`、端点，以及可操作的下一步。这样不需要为了尚未出现的 UI 路由提前扩充共享错误码。

| 条件 | 是否重试 | 错误信息要点 |
|---|---|---|
| 400 `invalid_request_error` | 否 | 请求参数不合法；提示检查 query 长度（1–128）或 count 范围 |
| 401 | 否 | API Key 缺失或无效；提示重新配置 `DEEPSEEK_API_KEY` |
| 402 | 否 | 账户余额不足；提示充值后重试 |
| 403 | 否 | 请求被拒绝；Search 接口通常不返回该状态，照实展示 |
| 404 | 否 | 端点或资源不可用；提示检查 `baseURL` |
| 408 | 是 | 下游超时；重试耗尽后报错 |
| 413 | 否 | 请求体过大；提示缩短 query |
| 429 | 是 | 账号级 QPS 限制；重试耗尽后提示降低并发或稍后再试 |
| 500 / 504 | 是 | 服务端错误；重试耗尽后报错 |
| 网络异常（`fetch` reject） | 是 | 连接失败；重试耗尽后报错 |
| 调用方取消 | 否 | `WEB_ABORTED` |
| 总预算耗尽 | 否 | 超时；消息包含 `timeoutMs` |
| 响应不是合法 JSON 或 `results` 不是数组 | 否 | 响应无法解析；消息包含端点和状态码 |

不要吞掉 HTTP 状态。错误消息必须让用户能判断是“key 错了”“余额不足”“被限速”还是“端点配错了”。

### 6.4 计费与并发

根据官方文档：

- Search API 按成功请求次数计费，每 1,000 次 5 元；`count` 不影响价格。
- 只有 HTTP 200 且 `results` 非空才计费；失败、无结果、超时不计费。
- 每个账号 Search QPS 限制为 100，与 API Key 数量无关。

对本项目的影响：

- `web-search` 默认允许一次最多 10 个 query，即最多 10 次并发 Search 请求。单 agent 远低于 QPS 100。
- 每个 query 单独计费；用户可以通过 `tool-web.searchMaxQueries` 降低上限。
- 不在 provider 内做缓存或令牌桶。QPS 超限由 429 重试和错误信息处理；如果需要账号级限流，后续做独立装饰插件。

## 7. 多提供方接入

### 7.1 provider 约定

每个直连搜索 provider 包都应满足：

1. `inject = ['web']`，在 `apply()` 中调用 `ctx.web.registerSearchProvider()`。
2. `id` 稳定、唯一、带厂商前缀，例如 `deepseek-search-api`、`tavily`、`brave`。
3. 提供 `title` 和本地化的 `description`，说明适用场景、计费方式和限制，供 provider picker 展示。
4. `available()` 只做本地配置检查，不发网络请求。
5. `ready(llmProvider?)` 只检查凭据是否存在，不发网络请求。
6. `search(request, signal)` 必须响应 `signal`，返回规范化结果，不伪造缺失字段。
7. 只把有消费者的字段放进 seam；厂商独有字段留在 provider 内部。

### 7.2 选择与装配

基础 bundle 只加载一个搜索 provider，避免默认歧义：

```yaml
- id: web-search-deepseek-api
  name: '@dsh-mini/web-search-deepseek-api'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
```

需要同时安装多个 provider 的部署，在 profile 或用户 patch 中显式选择：

```yaml
- id: web
  name: '@dsh-mini/web'
  config:
    searchProvider: deepseek-search-api
    searchFallbacks: [tavily, brave]
```

或者设置 `DSH_WEB_SEARCH_PROVIDER=deepseek-search-api`。没有配置时，多个可用 provider 会按 seam 的规则报 `WEB_PROVIDER_AMBIGUOUS`，这是有意的：不能让注册顺序决定成本和结果质量。

### 7.3 有序降级

降级策略位于 `ctx.web` seam，而不是工具层或某个 provider 内：

- 每次 `search()` 重新解析候选列表，顺序为 `searchProvider` 之后按声明顺序追加
  `searchFallbacks`，去重并忽略与主 provider 相同的 id。
- 主 provider 在选中阶段缺失或不可用，或者在执行期抛出 `fallbackable: true` 的
  `WebError` 时，尝试下一个候选。默认除 `WEB_ABORTED` 外都可降级；DeepSeek provider
  对 HTTP 400/413 显式标记 `fallbackable: false`，因为换后端也大概率会拒绝同一个请求。
- 调用方取消立即停止，不再尝试后续 provider。每次真正切换发出
  `web/provider-fallback` 事件，携带 `from`、`to` 和触发的错误。
- 全部候选失败时，若只有一个失败则原样抛出；否则抛出 `WEB_PROVIDER_ERROR` 聚合错误，
  `message` 按 provider 列出每个失败原因，`cause` 为 `AggregateError`。
- `searchReady()` 依次询问候选的 `ready()`，任一个可认证即返回 true；只有全部候选
  都明确不可认证时返回 false，从而把 `web-search` 从该步的工具集合中移除。

降级只按 provider 粒度进行，不合并不同后端的搜索结果：一个 query 最终由第一个成功的
provider 回答，避免同一 query 重复计费和结果质量混杂。多个 query 仍由 `tool-web`
并发执行，各自独立降级。

### 7.4 新增一个 provider 的步骤

以 Tavily 为例：

```text
packages/web/web-search-tavily/
├── package.json
├── tsconfig.json
└── src/
    ├── index.ts      # Config + apply + registerSearchProvider
    ├── provider.ts   # Tavily HTTP 协议与结果映射
    └── types.ts      # Tavily wire types
```

然后：

1. 在 `tsconfig.base.json` 加路径映射。
2. 在 `packages/bundle/base/package.json` 加 workspace 依赖（如果基础 bundle 要加载）。
3. 在 bundle patch 中增删 provider 行。
4. 如果有多个搜索 provider，设置 `web.searchProvider`；需要故障降级时再按顺序配置 `web.searchFallbacks`。
5. 添加该 provider 的映射、错误和取消测试。
6. 更新 README 和 provider 选择文档。

不需要改 `ctx.web`，也不需要改 `tool-web`。

## 8. 工具层需要做的调整

### 8.1 必须改

以下改动已在 Phase 2 完成：

- `packages/bundle/base/cordis.patch.yml`：把 `web-search-deepseek` 行替换为 `web-search-deepseek-api`。
- `packages/web/web/src/index.ts`：增加 `searchFallbacks` 配置、有序候选解析、降级执行和聚合错误。
- `packages/web/web/src/types.ts`：`WebError.fallbackable` 与 `web/provider-fallback` 事件。
- `packages/web/web-search-deepseek-api/src/provider.ts`：HTTP 400/413 标记为不可降级。
- `packages/bundle/base/package.json`：依赖从旧包换成新包。
- `tsconfig.base.json`：增加 `@dsh-mini/web-search-deepseek-api` 路径。
- `pnpm-lock.yaml`：安装新 workspace 包后更新。
- `README.md`、`docs/architecture.md`、`docs/tool-catalog.md`：更新 provider 名称、目录树和工具契约。
- `docs/architecture.md` 中仍写着 `ctx.web.registerSearch(provider)`，应同步改为现行的 `registerSearchProvider(provider)`。

### 8.2 建议改

`tool-web` 的 `web-search` 描述已经改为与 provider 无关的表述：

```text
Search the web for current information. Returns source URLs with titles and summaries.
```

`schema`、参数校验、输出结构、`presentCall` / `presentResult` 都不需要改。

### 8.3 文档漂移

[`docs/tool-catalog.md`](tool-catalog.md) 里的 `web-search` 参数原先写成 `query` + `count`，与实现的 `queries: string[]` 和部署级 `searchMaxResults` 不一致；Phase 2 已按实际 schema 重写该文档。

### 8.4 命令命名

模型可见的 web 工具统一使用连字符命令名：`web-search`、`web-fetch`，后续浏览器工具使用
`web-browser`。provider 包仍使用 `web-<能力>-<厂商>`，例如 `web-search-deepseek-api`、
`web-fetch-http`。这样模型侧看到的是稳定的“命令”，实现侧仍可按能力与厂商自由扩展。

## 9. 测试

新增 `tests/web-search-deepseek-api.spec.ts`，使用 `node:test`，通过替换 `globalThis.fetch` 模拟网络，不需要真实 API Key。

至少覆盖：

1. **完整映射**：`title`、`url`、`snippet`、`summary`、`date` 正确进入 `WebSearchSource`，顺序保留。
2. **可选字段缺失**：没有 `title` / `summary` / `date` 时不生成空字符串字段。
3. **空结果**：HTTP 200 + `results: []` 返回空 `sources`，不抛错。
4. **结果数**：`maxResults` 映射为 `count`；小于 1 或大于 50 时被限制到合法范围。
5. **去重**：同一 URL 只保留首次出现。
6. **认证**：请求带 `Authorization: Bearer ...` 和 `Content-Type: application/json`；key 不出现在 URL 或错误消息中。
7. **错误映射**：401、402、429、500 分别给出正确的可读错误；429/5xx 会重试，401/402 不会。
8. **重试**：第一次 429、第二次 200 时最终成功；达到 `maxRetries` 后抛错。
9. **取消**：已取消的 signal 不发起请求；请求中取消得到 `WEB_ABORTED`。
10. **超时**：短 `timeoutMs` 下得到包含超时信息的 `WEB_PROVIDER_ERROR`。
11. **异常响应**：非 JSON、`results` 不是数组时得到 `WEB_PROVIDER_ERROR`。
12. **插件集成**：`apply()` 注册的 provider id、`title`、`available()`、`ready()` 行为正确；缺少 key 时 `ready()` 为 false。
13. **降级成功**：主 provider 不可用、超时或网络错误时，按顺序尝试 fallback 并返回第一个成功结果。
14. **不降级**：调用方取消、HTTP 400/413 等 `fallbackable: false` 失败只调用主 provider。
15. **顺序与去重**：重复的 fallback 只调用一次，调用顺序严格按配置。
16. **聚合失败**：全部候选失败时，错误消息包含每个 provider 的失败原因，`cause` 为 `AggregateError`。
17. **就绪检查**：任一个候选 ready 即为 true，全部不 ready 才为 false；选择失败仍返回 true。

对应测试为 `tests/web-runtime.spec.ts`。

`tests/web-tool-invocation.spec.ts` 进一步启动完整 headless composition：解析 `web-search`
这一模型可见工具，通过 `ctx.tools.execute()` 执行一次调用，并断言 provider 收到正确
的 query、`count=5` 和 Bearer 认证头。网络由 stub `fetch` 替代，不需要真实 API Key。

重试测试不应真的等待秒级退避。provider 构造函数接受一个仅供测试覆盖的 `sleep` 函数，或测试使用可注入的 `retryBaseDelayMs`；这个钩子不暴露为产品配置。

可选的 live 测试单独放置并用环境变量显式开启，例如 `DEEPSEEK_API_KEY=... TEST_LIVE_SEARCH=1`，不进入默认测试命令。

## 10. 分阶段实施

### Phase 1：provider 包与单元测试（已完成）

- 新建 `web-search-deepseek-api` 包、wire types、provider 实现。
- 完成映射、认证、超时、取消、重试和错误信息。
- 添加 `tests/web-search-deepseek-api.spec.ts`，当前 19 个用例通过。
- 不改 bundle，先用测试验证 provider。

### Phase 2：装配与文档（已完成）

- 基础 bundle 切换到新 provider。
- 更新 `tsconfig.base.json`、`package.json`、README、architecture、tool-catalog。
- 保留旧包，不删除；文档标注 legacy 与直连接口的区别。
- 模型可见 web 命令统一为 `web-search` / `web-fetch`（连字符）。
- `ctx.web` 增加显式 `searchFallbacks` 降级、`WebError.fallbackable` 与
  `web/provider-fallback` 事件；`tests/web-runtime.spec.ts` 覆盖成功、顺序、取消、
  不可降级错误、聚合失败和就绪检查；`tests/web-tool-invocation.spec.ts` 覆盖从
  `ctx.tools.execute()` 到 provider 请求的完整工具调用链路。

### Phase 3：真实环境验证

- 由用户提供 `DEEPSEEK_API_KEY`，运行一次真实搜索。
- 在 TUI 中验证 `web-search` 的调用行、结果行、来源卡片和失败提示。
- 验证无 key、错误 key、余额不足、429 时的模型可见错误。

### Phase 4（可选）：DeepSeek Fetch API

- 新增 `web-fetch-deepseek-api`，调用 `POST /v1/tools/fetch`。
- 需要 seam 扩展：`WebFetchResult` 增加可选 `title`，`WebFetchBody` 增加 `markdown` 类型，或把 Markdown 当作 `text` 并单独携带 `title`。
- 与本地 `web-fetch-http` 并存，通过 `web.fetchProvider` 选择。

## 11. 需要讨论的决策

以下是会影响实现的几个选择，括号内是我的建议。

1. **旧 provider 怎么处理？**
   建议保留 `web-search-deepseek` 包，但从基础 bundle 移除，默认只加载新 provider。这样旧行为可回退，又不会默认出现两个可用 provider 的歧义。

2. **provider id 叫什么？**
   建议 `deepseek-search-api`，包名 `web-search-deepseek-api`。它明确区别于旧的“服务端搜索”，也直接对应官方文档里的 Search API。

3. **是否支持 DeepSeek 账号登录？**
   建议 v1 只支持 API Key。现有 legacy provider 的账号 token 使用 `x-dsh-auth-token`，与 Search API 文档要求的 `Authorization: Bearer` 不同；在确认账号服务允许该端点前，不做猜测性实现。

4. **是否现在实现 Fetch API？**
   建议暂不。搜索先用 `summary`，需要全文时继续用现有的本地 `web-fetch`。Fetch API 会引入 `title` / Markdown body 的 seam 扩展，适合单独一轮设计。

5. **是否暴露 `need_content`？**
   建议不暴露。搜索结果里的 `content` 没有合适的规范化位置，且会把大段正文带进上下文。需要正文就调用 `web-fetch`。

6. **是否增加新的共享错误码？**
   建议 v1 不增加，统一用 `WEB_PROVIDER_ERROR`，靠消息区分 401/402/429/超时。等 UI 或重试策略确实需要按码路由时，再在 `@dsh-mini/web` 中增加 `WEB_SEARCH_*` 或通用 `WEB_PROVIDER_*` 码。

7. **`baseURL` 是否支持环境变量？**
   建议 v1 只暴露配置项。若确实需要环境变量，使用 `DEEPSEEK_SEARCH_API_BASE_URL`，不要复用 legacy 的 `DEEPSEEK_SEARCH_BASE_URL`，否则两个 provider 的端点会互相污染。

8. **是否发送 `ori_question`？**
   建议 v1 不发送。它需要工具层把用户的原始问题传下来，而当前 `WebSearchRequest` 只有 `query`。如果后续发现搜索意图理解不足，再给 `WebSearchRequest` 增加可选 `originalQuestion`，由 `tool-web` 从会话上下文填充。

9. **基础 bundle 是否显式设置 `web.searchProvider`？**
   建议不设置。基础 bundle 只加载一个搜索 provider，自动选择即可；显式配置留给同时安装多个 provider 的部署。

## 12. 附：接口字段速查

请求：

| 字段 | 类型 | 必填 | 默认 | 本项目用法 |
|---|---|---|---|---|
| `query` | string | 是 | — | 原样传递，1–128 字符 |
| `count` | integer | 否 | 10 | 映射自 `maxResults`，限制 1–50 |
| `ori_question` | string | 否 | — | v1 不发送 |
| `localization` | string | 否 | `""` | 不发送，避免传用户 IP |
| `need_content` | boolean | 否 | false | 固定 false |

响应结果字段：

| 字段 | 类型 | 本项目用法 |
|---|---|---|
| `url` | string | → `url` |
| `title` | string | → `title` |
| `snippet` | string | → `snippet` |
| `summary` | string | → `summary` |
| `date` | string / null | → `publishedAt` |
| `rerank_score` | number | 丢弃 |
| `content` | string | 丢弃 |
| `site_name` | string / null | 丢弃 |
| `site_icon` | string / null | 丢弃 |
| `authority` | integer | 丢弃 |

错误状态码：

| 状态 | 含义 | 重试 |
|---|---|---|
| 400 | 请求头或请求体不合法 | 否 |
| 401 | API Key 缺失或无效 | 否 |
| 402 | 余额不足 | 否 |
| 403 | 请求被安全策略拒绝 | 否 |
| 404 | 资源不可用 | 否 |
| 408 | 读取请求体超时 | 是 |
| 413 | 请求体过大 | 否 |
| 429 | 超过 QPS 限制 | 是 |
| 500 | 服务器内部错误 | 是 |
| 504 | 下游请求超时 | 是 |
