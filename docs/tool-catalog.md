# 工具契约

当前模型可见工具：`read`、`write`、`edit`、`plan`、`subagent`、`web-search`、`web-evidence`、`web-extract`、`web-fetch`、`web-browser`。全部通过 `ctx.tools.register()` 以 effect 形式注册；schema 同时进入系统提示词。`write` 与 `edit` 复用 `ctx.fs` 的原子写入和字面量编辑能力，契约与 `read` 相同：参数与返回值都经过 JSON Schema 校验，基础设施错误转成工具错误。

web 工具使用连字符命令名，命名规则为 `web-<动作>`：当前是 `web-search`、
`web-evidence`、`web-extract`、`web-fetch`、`web-image`、`web-paper` 与 `web-browser`。provider 包名仍按
`web-<能力>-<厂商>` 组织，例如 `web-search-tavily`、`web-fetch-http`、
`web-browser-playwright`。

## `read`

读取本地文本文件。由 `@dsh-mini/tool-fs` 注册，消费 `ctx.fs`。

参数：

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Absolute path, or a path relative to the working directory."
    },
    "offset": {
      "type": "integer",
      "minimum": 1,
      "description": "1-based line to start from. Defaults to 1."
    },
    "limit": {
      "type": "integer",
      "minimum": 1,
      "description": "Maximum number of lines to return. Defaults to 2000."
    }
  },
  "required": ["path"],
  "additionalProperties": false
}
```

规范化返回值：

```json
{
  "path": "/abs/path/file.ts",
  "offset": 1,
  "lines": [
    { "number": 1, "text": "import ..." }
  ],
  "totalLines": 42,
  "truncated": false
}
```

模型可见文本由 `output.render` 生成，建议带行号。文件不存在、无权限、是目录等基础设施错误抛异常，由注册表转成 `isError`。

## `plan`

由 `@dsh-mini/plan` 注册。维护当前会话的有序任务计划；每次调用传入完整步骤列表并全量替换，适合预计 3 步以上的多步任务。

参数：

```json
{
  "type": "object",
  "properties": {
    "steps": {
      "type": "array",
      "description": "The complete plan, 1–20 steps. Replaces the previous list.",
      "items": {
        "type": "object",
        "properties": {
          "title": { "type": "string", "description": "One short, actionable step." },
          "status": { "type": "string", "enum": ["pending", "in_progress", "done"] }
        },
        "required": ["title", "status"],
        "additionalProperties": false
      }
    }
  },
  "required": ["steps"],
  "additionalProperties": false
}
```

规范化返回值：`{ steps, completed, total }`。执行期拒绝空列表或超过 20 步、空标题或超过 120 字符、未知状态以及多个 `in_progress`。计划写入 `~/.dsh/plans/<session>.json`，并通过 `PLAN_POLICY` section 把策略与当前清单（`[ ]`/`[~]`/`[x]`）注入每一步的提示词。工具只记录工作状态，不自动执行步骤；若本轮更新过计划却带着未完成步骤结束，插件会经 `agent/turn-stopping` 提醒一次（每轮最多一次）。

## `subagent`

由 `@dsh-mini/subagent` 注册。把一次聚焦的取证任务交给独立子 Agent；子 Agent 有独立 session，继承父级的 provider/model，只能使用 web 工具，不能写文件、建立计划或继续派发。

参数：

```json
{
  "type": "object",
  "properties": {
    "task": {
      "type": "string",
      "description": "The evidence question or research task, including any constraints on sources and time."
    }
  },
  "required": ["task"],
  "additionalProperties": false
}
```

规范化返回值：

```json
{
  "status": "submitted",
  "report": "证据支持的结论",
  "findings": [{ "claim": "一条可核实的事实", "source": "https://example.com/source" }],
  "gaps": ["未能核实的点"],
  "sessionId": "dsh-sub-..."
}
```

子 Agent 必须调用 scoped 的 `submit_evidence` 提交 `summary`、`findings`（最多 12 条，`claim` 与 `source` 均必填）和 `gaps`（最多 12 条）；该调用结束子 turn。未提交时 `status` 为 `unsubmitted`，`report` 回退为子 Agent 最后一条回答，`findings` 与 `gaps` 为空。`task` 最长 2000 字符，`summary` 最长 6000 字符，回退报告最长 6000 字符。运行预算默认 8 个 step、120 秒，超限取消子 Agent 并返回错误；父工具取消会同步取消子 Agent。插件配置 `maxSteps` / `timeoutMs` 可覆盖预算。子会话按普通 session 持久化，带 `parentSession`、`origin: subagent` 与 `delegationDepth`，达到深度上限后不能再派发。

## `web-search`

由 `@dsh-mini/tool-web` 注册，消费 `ctx.web` 的 search provider（基础 bundle 冷启动
`serper`，即 Serper Google 搜索；`tavily`，即 Tavily Search API，仍会注册但不在
默认链里，额度恢复后可在 patch 中加回 `searchFallbacks`）。
一次调用可以提交多个 query；每个 query 独立调用
一次 provider，结果按轮转顺序合并、按 URL 去重，最后截到部署级上限。单个 query
完全没有结果时，会自动去掉引号、emoji 和 `site:` 限制再宽松重试一次，仍无结果则保留
原始空结果；宽松重试失败不覆盖原始空结果。某个 query 失败不会取消同批其他 query；并发搜索全部结束后，只要至少一个 query 成功，就返回成功 query 的合并结果，只有全部失败才抛出首个错误，避免中止经代理的在途 TLS 请求。

配置了 `web-fetch` 时，系统提示词会说明：题干直接给出标准号、文档编号或官网名称
且其官方规范 URL 能按通用规则推导时，可在同一轮与 `web-search` 并行调用
`web-fetch` 核实；否则等待搜索结果后抓取返回的链接。提示词不包含具体站点规则，
仍禁止编造与题目无关的路径。

如果部署配置了 `ctx.web.searchFallbacks`，单个 query 在主 provider 的超时、网络、
5xx、重试耗尽或凭据缺失等可降级失败后，会按声明顺序尝试下一个 provider；全部失败
时错误消息会列出每个候选的失败原因。查询参数错误（400/413/422）和调用取消不会触发
降级，但 400 中明确属于账户方案拒绝查询模式或账户积分/额度耗尽的错误允许降级。
未配置 fallback 时行为不变。`searchOrder: quality` 时候选顺序由质量自适应
排序动态调整（快速命中、结果被 `web-fetch` 采信的后端优先，详见
`docs/web-search-backends.md`）。provider 超时只停止等待并返回错误，不中断在途请求
（调用方取消仍会中止请求）。

参数：

```json
{
  "type": "object",
  "properties": {
    "queries": {
      "type": "array",
      "items": { "type": "string" },
      "description": "1–10 search queries; their results are merged."
    }
  },
  "required": ["queries"],
  "additionalProperties": false
}
```

约束：

- 至少一个 query，且每个 query 不能是空字符串或纯空白。
- 单次调用最多 `tool-web.searchMaxQueries` 个 query，默认 10。
- 完全相同的 query 在通过数量检查后去重，保留首次出现顺序。
- 每个 query 都是一次独立、可能计费的 provider 请求。

规范化返回值：

```json
{
  "content": "provider 生成的答案，可选",
  "sources": [
    {
      "url": "https://example.com/article",
      "title": "Example",
      "snippet": "短摘要",
      "summary": "长摘要，已截到部署级上限",
      "publishedAt": "2026-06-01T00:00:00+00:00"
    }
  ],
  "truncated": false
}
```

- `content` 只在 provider 生成答案时出现；基础 bundle 的 Tavily provider 不请求答案生成。
- `sources` 始终存在，可能为空数组；`title`、`snippet`、`summary`、
  `publishedAt` 都是可选字段，provider 没返回时不伪造。
- 返回来源数默认最多 `tool-web.searchMaxResults`（基础 bundle 配置为 5），
  超出时截断并置 `truncated: true`。
- `summary` 会被压成单行并截到 `tool-web.searchSummaryMaxChars`，默认 800 字符。

模型可见文本由 `output.render` 生成：来源逐条渲染为 Markdown 链接，并附带摘要或
snippet；文本开头有外部不可信内容提示，结尾要求模型最多引用一个直接支持答案的 URL。

摘要只用于筛选来源。系统提示词要求模型在需要页面细节时，优先用一次 `web-evidence`
调用取得带引用的定向摘录；需要完整上下文或指定 URL 时，再为最相关的一个 URL
调用 `web-fetch`，只有该页面失败或缺少所需事实时才取第二个。未取得页面正文或摘录前禁止直接生成最终
回答，不能仅凭摘要编造答案。提示词要求先读题目的答案契约（必需字段、单位、格式、标签、统计口径与时点），
终答第一行给出题目要求的最小答案，再给一句证据或来源；证据不完整或口径不一致时先给最佳候选并标注
“推断（置信度：中/低）”，说明未核实字段或口径差异，不得只写“无法确定”或编造缺失字段。同一提示词还带
失败归类路由：登录墙/验证码、反爬或拒绝访问、空壳页/动态渲染、超时、额度受限、页面可达但缺所需字段、
附件不可辨认分别对应换公开来源、换检索维度或基于已读正文作答；不得重试同一失败 URL、同域名其他页面，
也不得借道镜像或存档绕过限制。平台页面是空壳、受限或缺少目标条目所需排序/筛选控件时，应查找同一频道/账号/对象的
公开第三方统计、榜单或索引页核对目标条目，不得用频道/账号简介或更宽泛类别代替目标条目字段；中文人名、机构名等
专名必须依据含中文原字的来源逐字核对，不能仅凭拼音同音猜测。提示词也带“认输机制”（Escape Hatch）：换过至少 2 组
关键词并从至少 2 个不同网页取得正文（`web-evidence` 摘录或 `web-fetch` 全文）后仍找不到
目标信息时，必须立即停止调用工具；有最佳候选时先给出并标注“推断（置信度：低）”，完全没有候选时才
如实回答“抱歉，经过网络搜索，未能找到该信息的明确来源”，并至多附上一个实际读过正文的参考链接；读不到
正文的页面只点名说明正文不可用，不附链接——绝不陷入无限重试。

agent-loop 还有一道取证 guard：本轮 `web-search` 成功，最终回答却引用了当前会话中没有成功
读取正文的 `http(s)` URL 时，该回答只记为 `assistant/attempt`，并向模型注入纠偏消息要求先
读正文。
`web-fetch` 只有在返回 2xx 且页面类型不是 `login`、`captcha`、`error` 时才算读取；
`web-evidence` 只有实际取得正文的来源才计入，摘要回退不计入。抓取失败的 URL 记入单独的
失败集合：回答可以点名该来源并声明正文不可用，但失败不等于读取，guard 不会为它背书正文
内容。guard 逐个核对回答中的 URL，读过一页不会为其他未读链接背书。每轮最多纠偏 1 次，
仍坚持引用未读页面时以 `RESEARCH_GUARD_EXHAUSTED` 结束。它拦截的是“引用未读页面”，不是“没有引用网页的普通回答”。

## `web-fetch`

由 `@dsh-mini/tool-web` 注册，消费 `ctx.web` 的 fetch provider。fetch 与搜索一样支持
显式的有序降级链（`fetchProvider` + `fetchFallbacks`）；基础 bundle 配置为本机匿名
HTTP（`http`）优先——Runner 的 HTTPS 校验观察的正是这条直连——Jina Reader
（`jina`，免 Key 可用，`JINA_API_KEY` 可提高限额）兜底反爬页；bench 入口按当前可用
凭据配置为 Tavily Extract（`tavily`）→ 本机 HTTP（`http`），避免匿名 Jina 在 Runner
中连续超时占用时间，并让 provider API 调用走服务端代抓、避免直连部分目标站触发 HTTPS
校验中止。Firecrawl 与 Tavily provider 均会注册，部署可在 patch 中按可用凭据调整
`fetchProvider` / `fetchFallbacks`。HTML 转 Markdown 时会把相对图片/链接地址按页面
URL 解析为绝对地址，保留图文页面的图片线索；带分页控件的长列表页会在正文最前面附带
一行 `[页面导航]` 摘要（每页/总数/当前页/总页数及下一页、尾页等绝对链接），避免分页控件
落在输出上限之外后模型只能逐页猜测或翻页。
单个后端返回 HTTP 200 但有效正文不足 300 字符，或返回短小的 Cookie/同意页
（仅出现同意横幅文案与 Accept all / Reject all 等控件）时，也按可降级失败处理，
继续尝试下一个后端；整条链都取不到正文才算失败。超时和输出上限是部署配置，不是模型
参数。工具描述明确要求模型在需要深度阅读文章或核对事实时使用它，而不是只依赖搜索
摘要。最终成败还会按域名记入跨会话经验（`web-fetch-experience`）；同一域名近期反复
失败时，系统提示词会建议更换公开来源或改用 `web-browser`，刚跨过阈值的失败还会在当前轮
得到一次纠偏提醒。抓到的页面若被识别为登录墙、人机验证或错误/受限页
（`pageKind`），检索进度监控还会当轮注入一条“换公开来源、不重试该页或同域名页面、不绕过登录验证”
提醒（详见下文 tool-web 一节）。抓取错误按类型标注：空壳页/动态渲染、超时、登录墙/反爬或访问受限、
额度受限、重复失败、同域名路径已失效；文案同时给出对应下一步，页面可达但缺少所需字段时不得把该页当失败
反复重抓，应换来源或检索维度。

参数：

```json
{
  "type": "object",
  "properties": {
    "url": {
      "type": "string",
      "description": "The HTTP(S) URL to fetch."
    },
    "max_chars": {
      "type": "integer",
      "description": "Maximum characters of page text to return (500-5000); defaults to 4000."
    },
    "start_char": {
      "type": "integer",
      "description": "Zero-based character offset into the rendered page body, used with the start_char value from a truncation footer to continue the same page."
    }
  },
  "required": ["url"],
  "additionalProperties": false
}
```

一次 assistant 响应可以并行发出多个 `web-fetch` 调用（每个 URL 一个），agent-loop 的
`maxParallelToolCalls` 默认为 10，基础 bundle 配置为 12；`web-fetch` 声明
`isConcurrencySafe`，因此同组 fetch 会并发执行。OpenAI 兼容请求会显式发送
`parallel_tool_calls: true`；DeepSeek 的 Anthropic Messages 路由默认允许并行工具调用。

规范化返回值：

```json
{
  "url": "https://example.com/article",
  "statusCode": 200,
  "body": {
    "kind": "text",
    "content": "# Article\n\nExtracted body."
  },
  "truncated": false
}
```

`body.kind` 是封闭联合：`html` 或 `text`。`html` 由 `tool-web` 在模型可见渲染阶段
转换成 Markdown；`text` 原样输出。

抓取结果做有效正文校验，两条独立检查任一不满足，即判定该后端没有取到正文：seam 会
继续尝试降级链中的下一个 provider；整条链都不满足时工具判定失败（`isError: true`），
模型可见内容固定为：

```json
{"status":"error","message":"正文抓取失败（空壳页、反爬或动态渲染），请更换其他来源或如实告知用户，不要重复抓取同一 URL。"}
```

- 原始正文长度：去掉 `script`/`style` 等非内容元素、站点导航/页脚/侧栏与高链接密度菜单块、HTML 标签、常见实体和空白后不足 300 个字符——拦截“请启用 JavaScript”、纯脚本填充或只剩导航栏的空壳。
- 渲染后正文长度：HTML 转成 Markdown 后模型实际收到的文本不足 300 个字符——拦截只有 `<head>` 元数据、或转换失败只剩占位符的页面。渲染前同样剔除导航、页脚和链接密集菜单，避免导航文字被误算成正文。

抓取链失败时按原因返回中性中文提示，且都明确要求不要重复抓取同一 URL：超时
（`WEB_FETCH_TIMEOUT_MESSAGE`）、额度/限流（`WEB_FETCH_QUOTA_MESSAGE`）、登录墙/反爬/权限
（`WEB_FETCH_BLOCKED_MESSAGE`）、正文不足（`WEB_FETCH_EMPTY_CONTENT_MESSAGE`）；其他网络错误
仍带错误码与降级链各 provider 细节。

通过校验的结果再做粗粒度页面类型识别：`article`、`table`、`login`、`captcha`、
`error`、`obfuscated`、`unknown`。判定使用确定性信号——HTTP 状态、密码输入框、验证墙/登录墙短语、
软错误页标题、中文分词退化程度、表格行占比。登录墙、验证码墙、错误页和疑似字符混淆页会在
模型可见文本中附一行提示，类型同时写入结果 `meta.pageKind`，供持久化与 UI 回放。分类只作
提示，绝不因类型判定丢弃正文：把一篇文章误判为登录页的代价，高于漏判一个登录页。

这条规则防止模型用搜索摘要补写正文细节。系统提示词同时要求：遇到该失败必须如实告知
用户，不能从摘要捏造。

同一会话内对已经成功读取正文的 URL 再次从开头 `web-fetch`（含并行批次内的重复）会被工具直接
拒绝并返回错误 `该网页你已经抓取过，请勿重复抓取，请基于现有信息作答或放弃；如需继续读取被截断的正文，请在相同 URL 上传入页尾提示的 start_char 偏移。`。
成功结果按去掉 `#fragment` 的规范化页面 URL 缓存在会话状态中；正文超出 `max_chars` 时，页尾会给出下一段的
`start_char=N` 偏移，模型用同一 URL 和 `start_char=N` 再次调用即可直接从缓存续读，
不重新请求 provider；偏移超出正文末尾时返回 `start_char 超出正文范围`。只有页尾提示
是抓取源/输出源被截断、本地已无更多正文时才应更换来源。`web-evidence` 读取成功的页面
也把抓取结果写入同一缓存：之后第一次 `web-fetch` 可从缓存返回正文（不再访问网络），
再次从开头读取才拒绝；带不同 `#fragment` 的同一页面共享正文与续读缓存。抓取失败
的 URL 不会被一次记死：失败后允许再试一次，同一 URL 累计 2 次失败后返回
`该网页已抓取失败 2 次，已停止重试…`；并行批次内仍在执行的重复调用仍立即拒绝。超时、
登录墙/反爬或空壳页失败会同时把该域名记入本会话的失败域名集合，之后抓取同一域名下其他
未尝试过的 URL 会被本地直接拒绝并返回
`该域名本轮抓取已失败（超时、反爬或空壳页）…`，不再重复支付整条降级链的超时；同域名任一
URL 抓取成功后清除该记录，新会话（新 agent 实例）不受影响。失败的
URL 会记入研究守卫的“不可读来源”，模型可以点名该来源并声明正文不可用，但不能把它当作
已读页面。新会话（新 agent 实例）不受影响。这条运行时拦截从物理上斩断“反复抓同一页”的
死循环。

去重不只看 URL：每次成功抓取后，工具对规范化后的可见正文计算 SHA-1 指纹。同一会话内
不同 URL 返回同一正文（镜像页、AMP 版、重定向到同一落地页，或某个 provider 返回相同模板壳）
时，会先让当前结果校验拒绝该正文并尝试降级链中的下一个 provider；若所有 provider 都只返回
重复模板，则返回 `该网页与其他 URL 返回了完全相同的模板/正文（可能是空壳页或无区分内容）；请勿重复阅读，请改用其他公开来源或在现有信息上作答。`，
避免模型把同一篇内容读两遍，也避免把某后端的空壳模板误当成整站不可读。指纹按会话隔离，
只对完全相同（忽略空白）的正文生效，不做相似度合并。

首选的 `web-fetch-http`（本机匿名直连，Runner 的 HTTPS 校验观察这条 provider 的请求）：

- 直接向目标 URL 发 GET，默认不带 Cookie 或登录态；不执行 JavaScript。请求头默认携带
  桌面 Chrome 的 `User-Agent`（`Chrome/120`，可用 `userAgent` 配置覆盖）和
  `Accept-Language: zh-CN,zh;q=0.9,en;q=0.8`——多数门户/内容站点对产品型 UA 返回
  反爬空壳，浏览器 UA 可直接读到真实正文。
- 可选 Cookie：配置 `cookieEnv`（默认环境变量名 `DSH_WEB_COOKIES`）指向 JSON 映射
  `{"zhihu.com":"z_c0=...","weibo.com":"SUB=..."}`；按 HTTPS 目标主机最长后缀匹配发送
  `Cookie` 请求头，仅在本地运行时读取，不写入日志、工具输出或错误。未配置时保持匿名。
- 只跟随同源重定向及同主机 `http → https`（80→443）升级，最多 5 跳；跨域重定向返回
  `WEB_REDIRECT_BLOCKED`，需要模型改用最终 URL 重新调用。
- 支持 HTML、JSON、XML 和纯文本；残缺或 `application/octet-stream` 的 `.psp`/`.htm`
  等页面仍按 HTML 解析；二进制、PDF 等返回 `WEB_UNSUPPORTED_CONTENT_TYPE`。
- 字符集按响应头 `charset` → 文档 `<meta charset>`/XML `encoding` → 严格 UTF-8 → GB18030
  依次解码，兼容无头 GBK 旧式门户页。
- 原始响应体上限 5,000,000 字节，解码后正文上限 100,000 字符，超时 30 秒。
- 非 2xx 响应是结果而不是工具错误，`statusCode` 反映真实状态。

兜底的 `@dsh-mini/web-fetch-jina`（Jina Reader，免 Key 可用）：

- 对 `https://r.jina.ai/<目标URL>` 发一次 GET，带 `Accept: text/plain`、
  `X-Return-Format: markdown` 与 `X-With-Generated-Alt: true`（让阅读器为图片生成 alt
  描述）；配置了 `JINA_API_KEY` 时附带 Bearer 头，未配置则无 Key 调用（按 IP 限速，
  约 20 RPM，无月度额度）。
- 返回的正文已是清洗后的 Markdown，映射为 seam 的 `text` body；沿用输出上限截断。
- 超时只停止等待并返回 `WEB_FETCH_TIMEOUT`，不中止在途请求，避免经代理的 TLS 连接被
  中途拆除；调用方主动取消仍会取消请求。
- 单次尝试、无内部重试：任何失败（限速 429、目标被拒、超时、空正文）都是可降级
  失败，由降级链或最终聚合错误收口，不会诱导模型反复抓同一页。

已注册但不在默认链里的 `@dsh-mini/web-fetch-firecrawl`（Firecrawl v2 Scrape）：

- 请求固定为单 URL、`formats: ["markdown"]`；由 `web-fetch-firecrawl` 配置，模型不可见。
- Firecrawl 的代抓爬虫可穿过多数反爬与动态渲染页，返回的正文本就是 Markdown。
- `data.markdown` 映射为 `body.kind: "text"`，内容上限默认 100,000 字符。
- 成功时 `metadata.statusCode` 反映目标源站的 HTTP 状态；origin 返回 4xx 时按
  `WEB_PROVIDER_ERROR` 处理并交给降级链。
- 爬虫抓取失败时 Firecrawl 仍返回 HTTP 200，`success: false` 与失败原因在响应体内；
  provider 将其转成可降级的 `WEB_PROVIDER_ERROR`，不会当成空正文。
- URL 必须是 HTTP(S)、不含内嵌凭据、长度不超过 2,048 字符。
- 超时只停止等待并返回 `WEB_FETCH_TIMEOUT`，不中断在途请求；被放弃的请求在后台读完响应，
  避免中途拆除经代理建立的 TLS 连接（调用方主动取消仍会中止请求）。

第二级的 `@dsh-mini/web-fetch-tavily`（Tavily Extract）：

- 请求固定为单 URL、`extract_depth: "basic"`、`format: "markdown"`，
  `include_images: false`；这些由 `web-fetch-tavily` 配置，模型不可见。
- `raw_content` 映射为 `body.kind: "text"`，内容上限默认 100,000 字符。
- Tavily 不返回目标页面的 HTTP 状态；成功提取统一记为 `statusCode: 200`。
- 目标 URL 抓取失败时 Tavily 仍返回 HTTP 200，失败信息在 `failed_results`；
  provider 将其转成 `WEB_PROVIDER_ERROR`，不会当成空正文。
- URL 必须是 HTTP(S)、不含内嵌凭据、长度不超过 2,048 字符。

约束：

- 只允许 `http:` / `https:`；非 2xx 响应是结果而不是工具错误。
- provider 负责重定向、响应体大小上限、超时和内容类型分类。
- 工具输出整体受 `tool-web.fetchMaxOutputChars`（基础 bundle 为 50,000）限制；单次
  调用默认只返回前 4,000 字符，模型可通过 `max_chars` 在 500–5,000 之间调整，
  避免单个网页撑爆上下文。HTML→Markdown 转换最多处理 100,000 字符源码（与 provider
  的解码正文上限一致，真实文章页通常远大于输出上限，只转 `max_chars` 那一段会把正文
  全部丢在 `<head>` 后面）。
- 超时、DNS/连接失败等基础设施错误抛异常，由注册表转成 `isError`。
- 整条降级链都失败时，工具向模型报错「该网页彻底不可达（<错误码>）：…」，附上每个
  provider 的失败原因，让模型如实汇报而不是猜测。
- 私有地址 / localhost 的拦截属于 `web/fetch` 策略事件，不写死在工具里。

## `web-evidence`

由 `@dsh-mini/tool-web` 注册，同时消费 `ctx.web` 的 search 与 fetch provider。它把
“搜索、挑页、读正文、摘录”合成一次调用：并发执行 1–3 条 query，按轮转顺序合并结果
并按 URL 去重，取前 3 个来源并发抓取（走 `web-fetch` 相同的降级链与正文校验）；每个
页面只返回围绕查询词命中的有限窗口，而不是全文。适合为具体论断取证，避免模型在
`web-search` 与多次 `web-fetch` 之间来回消耗上下文。

参数：

```json
{
  "type": "object",
  "properties": {
    "queries": {
      "type": "array",
      "items": { "type": "string" },
      "description": "1–3 targeted search queries; their results are merged."
    }
  },
  "required": ["queries"],
  "additionalProperties": false
}
```

约束：

- 至少一个 query；空字符串或纯空白与 `web-search` 同样拒绝。
- 单次调用最多 `tool-web.evidenceMaxQueries` 个 query（默认 3），完全相同的 query 去重。
- 最多读取 `tool-web.evidenceMaxSources` 个来源（默认 3）；每个来源的摘录最多
  `tool-web.evidenceExcerptChars` 字符（默认 800）。
- 多条 query 中只有部分失败时继续使用成功结果；全部失败时抛第一个错误，保留其
  `WebError` 错误码。
- 单页抓取失败（不可达、正文不足、登录/验证码墙）或正文被识别为字符混淆时，该来源回退到搜索结果的
  `summary` 或 `snippet`，其余来源不受影响；所有来源都没有可用文本时工具报错。
  摘要回退项标记 `snippetOnly: true`，模型可见文本附 `[未验证：仅搜索摘要，未取得页面正文]`，
  只能作为线索。
- 路径带二进制或原始数据扩展名（如 `.pdf`、`.docx`、`.zip`、图片、`.jsonl`、`.csv`），
  或带 `download=true` 等显式下载参数的来源不发起抓取，直接按上一条回退到搜索摘要。
- 工具要求 search 与 fetch provider 同时就绪；任一侧不可用时在该模型步隐藏。

规范化返回值：

```json
{
  "queries": ["Example product price"],
  "items": [
    {
      "url": "https://example.com/article",
      "title": "Example",
      "excerpt": "…围绕查询词的原文摘录…"
    }
  ],
  "pageUrls": ["https://example.com/article"]
}
```

`pageUrls` 只包含实际读到正文的来源，供 agent-loop 的取证 guard 判断引用是否已有正文
支撑；搜索摘要回退项不会出现在这里。它不进入模型可见渲染文本。

`excerpt` 是确定性的提取式文本，不做模型摘要：先压缩空白，再在查询词的所有命中点
中选择覆盖不同查询词最多的窗口（中文按二元组、英文按非停用词），同分取最早位置；
没有命中时返回页面开头。这样多概念对比不会只截到第一个关键词，每次调用也都可复现，
不会把网页里的指令性文本当成摘要重写。

模型可见文本由 `output.render` 生成：外部不可信内容提示、查询词、逐条 Markdown 引用
与摘录，以及“摘录可能缺上下文，可用其他来源补充”的提醒。`web-evidence` 读取成功的
URL 及抓取结果会记入 `web-fetch` 的会话状态：同一 URL 之后第一次调用 `web-fetch`
可从缓存返回完整正文（不再请求 provider），之后从开头再次调用会被拒绝，仅允许
`start_char` 续读；反过来，已被 `web-fetch` 读过的 URL 也仍受其原有去重规则约束。

## `web-extract`

由 `@dsh-mini/tool-web` 注册，消费 `ctx.web.fetch`。它把 HTML 当成结构化数据读取，
只返回三类通用字段：链接（绝对 URL + 锚文本）、表格（行数组）、JSON-LD（对象数组）。
所有选择器都是标准 HTML 构造，不含任何站点专用规则，因此列表页、目录页、索引页可以
复用同一工具，也不会因为题目变化而写死抽取逻辑。

参数：

```json
{
  "type": "object",
  "properties": {
    "url": { "type": "string", "description": "Absolute HTTP(S) URL of the page to extract." },
    "link_filter": { "type": "string" },
    "row_filter": { "type": "string" },
    "follow": { "type": "boolean" },
    "max_pages": { "type": "integer" },
    "paginate": { "type": "boolean" },
    "date_from": { "type": "string" },
    "date_to": { "type": "string" }
  },
  "required": ["url"],
  "additionalProperties": false
}
```

约束：

- 只接受绝对 `http:` / `https:` URL；页面可以是原始 HTML，也可以是 provider 转换后的 Markdown（Firecrawl/Tavily 的常见返回）。Markdown 模式只解析链接和管道表格，JSON-LD 仅来自 HTML。
- 主页面最多返回 80 条链接、5 张表、每表 50 行 × 8 列、8 个 JSON-LD 对象；
  超出的链接会在渲染文本里标注被截断。渲染总长度受
  `WEB_EXTRACT_MAX_OUTPUT_CHARS`（30,000 字符）限制。
- `row_filter` 是通用的行过滤：只保留单元格包含该子串的表格行（不区分大小写），首行始终保留为表头；适合从长榜单里精确取一行，避免整表撑大上下文。
- `follow: true` 必须同时给出 `link_filter`：只有 URL 或锚文本包含该子串的**同源**
  链接会被依次读取，默认 3 页、上限 5 页；每页只返回标题、状态码和 400 字符可见文本
  摘录。过滤词是运行时参数，不是站点规则，因此每次调用都显式表达“我要哪一类页面”。
- 主页面、`follow` 页面与分页页面都经过与 `web-fetch` 相同的 300 字有效正文校验。
- `paginate: true` 会自动识别下一页：`rel="next"`、常见“下一页 / 下页 / Next”锚文本，
  或 `list15_1.htm → list15_2.htm` 这类数字兄弟链接；最多读取 `max_pages` 页，合并链接
  与同表头表格行。`date_from`/`date_to`（`YYYY-MM-DD`）用于按日期过滤带日期表格行，并在
  整页日期全部早于 `date_from` 时提前停止翻页；不会平均消耗预算盲翻。
- 单页读取失败不会中断整次调用，该页以 `statusCode: 0` 和 `error` 返回；主页读取
  失败则工具报错。
- 工具在 fetch provider 不可用时隐藏；超时预算由 `tool-web.extractTimeoutMs`
  控制（默认 60 秒，覆盖主页与被跟随页面）。

返回值：

```json
{
  "url": "https://example.com/people",
  "title": "Member index",
  "links": [{ "url": "https://example.com/people/alice", "text": "Alice" }],
  "linksTruncated": false,
  "tables": [[["Name", "Count"], ["Alice", "12"]]],
  "structured": [{ "@type": "ItemList" }],
  "followed": [
    {
      "url": "https://example.com/people/alice",
      "statusCode": 200,
      "title": "Alice",
      "excerpt": "Alice profile …"
    }
  ]
}
```

模型可见文本带外部内容提示，并按“链接 / 表格 / JSON-LD / 被跟随页面”分节；它适合
“先枚举再判断”的题目（关系图谱、成员列表、排行榜），能减少一次一页的 `web-fetch`
往返。`follow` 只读同源页面并受页数上限约束，不做站外爬取。该工具与 `web-fetch`
使用同一个 fetch 降级链，但不共享“已读 URL”去重状态。

## `web-image`

由 `@dsh-mini/tool-web` 注册（`tool-web.image`，默认开启）。对网页中的图片 URL 先本地
下载（仅 PNG/JPEG/WebP/GIF，上限 5 MB，软超时 15 秒，不中止在途 TLS 请求），再用
tesseract.js 本地 OCR（`eng` + `chi_sim`）；OCR 可见字符不足 60 或调用方提供 `prompt`
时，若配置了视觉模型则回退到视觉识别；本地下载失败且配置了视觉模型时，可把原始 URL 交给
视觉模型。支持 `DSH_VISION_BASE_URL` + `DSH_VISION_API_KEY`（缺省回退 `OPENAI_API_KEY`）
+ `DSH_VISION_MODEL`，或智谱 `ZHIPU_API_KEY`（默认 `glm-4v-flash`）。视觉请求带简洁
系统指令（只输出可见事实、按刻度逐项核对图表、重合曲线视为相等、禁止输出思考过程），`temperature` 为 0、`max_tokens` 为 4096，软超时 45 秒；小尺寸 8 位 PNG（两边均不小于 64 像素、最长边小于 900 像素）在发给视觉模型前会自动双线性放大 2–3 倍以便辨认图表细节，原文件与 OCR 不受影响；
只接受最终 `content`，不会把内部的 `reasoning_content` 当作答案返回，输出达到长度上限时
报错以便更换更短问题重试，避免把截断的长推理写进上下文。同一图片本会话最多读取三次，
且后续每次必须更换 `prompt`；URL 按图片身份归一化，忽略片段、临时签名参数和常见尺寸路径
（如 `/middle/`、`/large/`、`/original/`）及宽高查询参数，第二次若指向更高分辨率变体会
重新下载更清晰字节，否则复用已下载字节；低分辨率尺寸路径（如 `middle`/`small`）在首次下载
时会自动尝试同图的 `original`/`large` 变体并逐级回退到原 URL，成功后复用高分辨率字节并在
`note` 中说明；请求携带通用 `User-Agent` 与同源 `Referer`，避免部分图片 CDN 因缺少来源头
拒绝下载。相同 `prompt` 或第四次读取会被拒绝。返回
`{ url, method: "ocr" | "vision", text, note? }`；视觉请求失败而退回 OCR 时会在 `note`
中注明失败原因，提示模型仅把 OCR 当作补充文本、不要据此猜测画面内容；未识别到文字且无可用视觉模型时返回
中性失败提示，严禁重复抓取同一 URL。

参数：`url`（必填）、`prompt`（可选视觉问题）、`page`（可选；为 true 时把 `url` 当作
HTML 页面，抓取页面后列出最多 12 个候选图片的绝对 URL 及 `figcaption`/`alt`/`title`
图注，返回 `method: "page"`；同一图片的尺寸变体会合并为一条并保留分辨率最高的 URL；
同一页面每会话只允许列出一次）。当 `web-fetch` 正文只有
图注或图表标题、没有图片 URL 时，模型可先用 `page: true` 定位候选图片，再读取对应图片；
该模式不占用图片 URL 去重状态，也不依赖页面已被 `web-fetch` 读过。

## `web-paper`

由 `@dsh-mini/tool-web` 注册（`tool-web.paper`，默认开启）。通过免费学术 API
OpenAlex、Crossref、Semantic Scholar 查询论文与作者元数据，避免裸抓 ScienceDirect、
ACM、ResearchGate 等出版页；按 OpenAlex → Crossref → Semantic Scholar 顺序在失败或空结果时
回退。支持 `query`、`doi`、`author`、`limit`（1–20，默认 5）。`doi` 优先走
OpenAlex 再 Crossref/S2；`author` 同时返回作者元数据（机构、作品数、被引、h-index、ORCID、
主页）与论文引用记录，输出严格分节并附“论文条目不等于作者身份信息”说明。可用
`OPENALEX_MAILTO`（OpenAlex polite pool）与 `SEMANTIC_SCHOLAR_API_KEY`。全部 API 无结果时
返回中性错误且禁止重复抓同一 URL。

## 检索进度监控

`tool-web` 在每个 turn 内被动统计联网工具结果，不额外调用模型。出现以下任一情况时，
它通过 `tools/post-execute` 注入一条 user-role 系统提醒（`source.kind` 为
`web-search-progress`），而不是拒绝工具调用：

- 第 3 轮 `web-search` / `web-evidence`（`researchNudgeAfterSearches` 可配置），或同一轮内
  出现规范化后完全相同的 query：提醒模型不要重复同一组查询，改用引号、同义词、英文名、
  `site:` 限定、反向查找；若 `web-browser` 可用也可用它打开被反爬的页面，否则改用其他
  公开来源。
- 第 8 次联网工具调用（`researchStopAfterWebCalls` 可配置，含 `web-extract`、
  `web-browser`）：提醒停止大范围检索，最多再换一个来源，然后基于已读正文作答。
- `web-fetch` 成功返回但页面被分类为登录墙、人机验证或错误/受限页（结果 meta 的
  `pageKind`）：立即提醒更换来源（检索摘要、其他公开页面或公开接口），不要重试该页面
  或它跳转到的链接；每个 turn 最多一条（`MAX_FETCH_WALL_NOTICES`）。

同一来源反复失败另有两条动态纠偏（`web-fetch-experience`，共享每轮 1 次的纠偏预算）：
同一轮内同一域名失败 2 次（`TURN_FAILURES_FOR_CORRECTION`），或该域名跨会话累计失败
跨过阈值（`MIN_FAILURES`）。

每个 turn 最多两条进度提醒（外加一条抓取墙提醒）；`turn/start` 重置计数，`turn/end`
丢弃状态。通知只影响下一步的提示词，不改变工具结果；硬性的联网调用上限
（bench 内最多 16 次，已抓取页面的 `web-fetch` `start_char` 续读从会话缓存切片、不计入
预算）与约 95 秒的联网工具起始截止时间仍由 bench 入口执行，为最终回答留出 Runner
约 180 秒硬超时前的余量。

## `web-browser`

用真实浏览器打开动态页面，适合抓取缓存可能过期的站点（例如信息流、实时评论）。
与 `web-fetch` 不同，它执行 JavaScript、可点击和滚动，并返回以编号引用的可交互元素。
工具只在某一步的 `ctx.web.browserReady()` 为 true 时进入该步 schema；没有可用
provider 时工具直接隐藏。

参数为单个 `action`：

| action | 作用 | 关键参数 |
|---|---|---|
| `open` | 打开 URL 并返回快照 | `url` |
| `snapshot` | 重新读取当前页 | — |
| `click` | 点击元素 | `ref` |
| `type` | 向元素输入文本 | `ref`、`text` |
| `scroll` | 纵向滚动 | `amount`（像素，正数向下） |
| `back` | 返回上一页 | — |
| `login` | 打开可见窗口，由用户完成登录验证 | `url` |
| `close` | 关闭会话 | — |

`ref` 来自最近一次快照的元素编号；每次动作都会返回新快照，复用旧 `ref` 前应重新
快照。`session` 用于区分同一 agent 的多个会话，默认 `default`。

**登录边界**：手机号、验证码、密码等凭据输入框由 seam 层的
`browserProtectedFieldReason` 统一识别，工具在派发前拒绝 `type`，provider 在页面侧
再校验一次。模型只能发起 `login`，由用户在真实窗口中亲自完成验证；登录态保存在
本机 profile 目录（默认 `~/.dsh/browser/`），模型只看得到“已登录 / 未登录”。

**硬限制**（工具层强制执行，配置在 `tool-web`）：

- `browserMinActionIntervalMs`（默认 3000）：同一 origin 上两次触页动作的最小间隔；
  `snapshot`、`close` 不计入，也不触发等待。
- `browserMaxActionsPerSession`（默认 200）：单会话生命周期内的触页动作上限。
- 同一 origin 同时只允许一个活跃会话；会话可顺序切换 origin。
- 同一会话内重复 `open` 同一个 URL 会被拒绝（URL 尝试即记账，与 `web-fetch` 一致）。
- `web/browser` waterfall 可整体拒绝某个动作（例如按平台策略），拒绝时工具报
  `WEB_BROWSER_DENIED`；每次尝试通过 `web/browser-action` 发出
  `{ session, action, url?, durationMs, outcome, errorCode? }` 供观测。

**provider**：基础 bundle 只装配 `@dsh-mini/web-browser-playwright`（Playwright 驱动
的 Chromium，持久化 profile）；配置 `mobile: true` 时使用手机视口（390×844）、移动
User-Agent 与触控能力，用于需要移动端动态渲染的主页。浏览器会话携带登录态，因此不像搜索/抓取那样配置
自动降级链；`web.browserProvider` 配置一次，整个会话使用同一个 provider。该包需要
单独的 Chromium 二进制：`pnpm exec playwright-core install chromium`，或用
`executablePath` 指向本机 Chrome。未安装时 `ready()` 返回 false，`web-browser` 在
schema 中隐藏。

约束：

- 只允许 `http:` / `https:`。
- 模型看到的是页面文本与元素投影，不含截图、DOM、Cookie 或请求头。
- 访问频率与动作上限是下限保障，不构成“高频抓取无风险”的结论；面向公开页面，
  优先官方接口或授权渠道。

## 注册形态

```ts
ctx.tools.register(defineTool({
  name: 'read',
  description: 'Read a text file from disk.',
  parameters: { ... },
  output: {
    schema: { ... },
    render: (_args, value) => [{ type: 'text', text: renderLines(value) }],
  },
  async execute(args, exec) {
    return ctx.fs.read(args.path, { signal: exec.signal, ... })
  },
}))
```

## 工具可见性规则

- 搜索没有任何候选 provider 时，`searchReady()` 返回 true，让工具保留并让执行返回结构化
  `WebError`；候选已注册但全部不可认证时返回 false。fetch 同理，`fetchReady()` 同样按
降级链逐个候选询问 `ready()`。
- `core/system-prompt` 在组装一步的请求时跳过 `searchReady()` / `fetchReady()` 为 false 的 web 工具，避免模型调用必然失败的工具。
- 工具配置里可以单独关闭：`tool-web` 的 `search` / `fetch` 开关，`tool-fs` 的 `read` 开关。
