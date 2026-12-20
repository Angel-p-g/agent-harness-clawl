# 设计文档：面向 Agent 的浏览器自动化（web-browser）

状态：已实现（自建 Playwright provider）。本文定义 `web-browser` 能力：用真实浏览器实时访问动态网页，与 `web-fetch` 互补；重点覆盖抖音等更新很快的平台，以及"用户亲自完成登录、系统保存登录态"的会话模式。云端 provider 仍为规划项。

## 1. 目标与边界

`web-fetch` 走 provider 代抓（Firecrawl/Tavily/HTTP），可能返回预抓取或缓存的内容，对抖音这类高频更新的平台未必反映最新状态。浏览器自动化则实时打开页面、执行点击和滚动，所见即当下。

能力边界（全部是硬约束，不是提示词建议）：

- **优先官方渠道**：有官方开放接口或已授权数据渠道时必须优先使用；浏览器自动化只用于公开网页内容，是兜底而非主路径。
- **不逆向、不绕风控、不批量抓取**：不做签名逆向、不绕过验证/风控、不做多会话并行同平台抓取。工具层以限速和动作上限从物理上约束，见 §5。
- **登录 human-in-the-loop**：手机号、验证码、登录验证由用户在浏览器窗口中亲自完成；模型与自动化代码不接触也不代填凭据，见 §4。
- **风险如实呈现**：云端额度有限、自建有 IP 被限风险，任何方式下高频抓取都有风险。工具描述与文档如实告知，不承诺"无风险"。

## 2. Seam 形态

沿用 web seam 的既有模式，新增 browser 能力：

```text
ctx.web.registerBrowserProvider(provider)
ctx.web.browserReady()
```

```ts
interface BrowserProvider {
  readonly id: string
  readonly title?: LocalizedText
  available(): boolean
  ready?(llmProvider?: string): Promise<boolean>
  openSession(options?: { profile?: string; headed?: boolean }): Promise<BrowserSession>
}

interface BrowserSession {
  open(url: string, signal?: AbortSignal): Promise<BrowserSnapshot>
  snapshot(signal?: AbortSignal): Promise<BrowserSnapshot>
  click(ref: number, signal?: AbortSignal): Promise<BrowserSnapshot>
  type(ref: number, text: string, signal?: AbortSignal): Promise<BrowserSnapshot>
  scroll(amount: number, signal?: AbortSignal): Promise<BrowserSnapshot>
  back(signal?: AbortSignal): Promise<BrowserSnapshot>
  login(url: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserLoginResult>
  close(signal?: AbortSignal): Promise<void>
}
```

关键差异：**browser 不做自动降级链**。search/fetch 的候选都是无状态的单次请求，失败换下一个没有副作用；而 browser 会话携带登录态——静默切换 provider 等于切到一个没有登录态的会话，模型会误以为仍已登录。因此 provider 在会话创建时唯一确定（`browserProvider` 配置指定，缺省取唯一已注册者），会话存活期内不切换。降级语义改为显式的：provider 不可用时 `browserReady()` 返回 false，工具隐藏；会话中途崩溃则报错让模型/用户重新开会话。

事件：动作执行前发出 `web/browser` 策略事件（waterfall，可拒绝），供限速策略与审计挂载；动作完成后发出 `web/browser-action`（emit，含 action/域名/耗时/结果摘要），供日志与指标使用。

## 3. 工具契约（`web-browser`）

单工具多动作，模型通过元素编号引用页面，避免把 DOM/截图塞进上下文：

| action | 参数 | 说明 |
|---|---|---|
| `open` | `url` | 打开页面并返回首个 snapshot；同一 URL 重复打开被拒（沿用 web-fetch 的防重复语义） |
| `snapshot` | — | 返回可交互元素编号列表 + 精简文本（a11y 树投影，非原始 DOM） |
| `click` | `ref` | 点击编号元素 |
| `type` | `ref`、`text` | 向编号输入框输入文本 |
| `scroll` | `amount` | 滚动当前页面（像素，正数向下） |
| `back` | — | 后退 |
| `login` | `url` | 以有头窗口打开登录页，等待用户完成验证后保存会话档案，见 §4 |
| `close` | — | 关闭会话 |

参数（示意）：

```json
{
  "type": "object",
  "properties": {
    "session": { "type": "string", "description": "Session name; defaults to 'default'." },
    "action": { "enum": ["open", "snapshot", "click", "type", "scroll", "back", "login", "close"] },
    "url": { "type": "string" },
    "ref": { "type": "integer", "description": "Element number from the latest snapshot." },
    "text": { "type": "string" },
    "amount": { "type": "number" }
  },
  "required": ["action"],
  "additionalProperties": false
}
```

约束：

- 会话绑定 agent 实例，turn 结束不自动关闭（登录态要跨 step 存活）；agent 销毁时未 close 的会话统一关闭。
- `type` 拒绝作用于密码框与验证码输入框：`browserProtectedFieldReason()` 在 seam 层统一识别 `type=password/tel`、`autocomplete=one-time-code/current-password/new-password` 以及名称含 otp/验证码/captcha 的字段。工具在派发前拒绝，provider 在页面侧再校验一次——登录凭据只能由用户亲手输入。
- snapshot 与动作结果都经过输出上限截断（部署配置，非模型参数）。
- 系统提示词要求模型：对登录墙如实报告并引导用户执行 `login`，不尝试代填；对动态平台内容注明"实时浏览器读取"，与 fetch 结果区分来源。

## 4. 登录态

- **流程**：模型调用 `action: login` → provider 在有头窗口中打开登录页（无头会话会在同一持久化 profile 上重启为有头）→ 用户完成手机号/验证码等验证 → provider 检测到 cookie 数变化或页面跳转 → 返回"已登录 <域名>"。等待有超时（工具 `browserLoginTimeoutMs` 与插件 `loginTimeoutMs` 取较小值，默认 5 分钟），超时返回未登录状态。
- **存储**：登录态由 Chromium 持久化 profile 保存，目录为 `profileDir/<profile>`（默认 `~/.dsh/browser/<session 名>`，`session` 缺省为 `default`）。工具把会话名映射为 profile 名，因此不同会话名有各自独立的登录态，`default` 会话的登录在多次运行间复用；Chromium 对同一 profile 只允许一个活动会话，同名并发会报 provider 错误。profile 目录含 cookie 与 localStorage 的 Chromium 本地存储文件，等同浏览器用户数据目录，部署方需按敏感本地数据保护；模型可见文本只有"已登录/未登录"，永远看不到 cookie/token 原文。当前实现未额外接入 credentials 加密，配置与磁盘权限即保护边界。
- **隔离与清除**：按 profile 名隔离；`close` 不清除档案（登录态要复用）。清除登录态需先关闭会话，再删除对应 profile 目录。
- **跨会话经验**：`web-browser-experience` 按 origin 记录成功登录次数、最近登录时间与打开失败计数，写入 `~/.dsh/web-browser-experience.json`；不保存 cookie、token 或任何字段内容。30 天内登录过的 origin 与反复打开失败的 origin 会以简短提示进入系统提示词，提示同时声明登录态可能已过期，需以页面为准。证据 30 天过期，最多保留 200 个 origin。
- **无显示环境**：`login` 需要能呈现窗口的桌面环境；headless 服务器上该动作会因无法启动有头窗口而失败并如实报错，不提供"导出 cookie 导入"之类的旁路。

## 5. 限速与策略（工具层硬限制）

- **域名级最小间隔**：对同一 origin 的两次触页动作强制最小间隔（`tool-web.browserMinActionIntervalMs`，默认 3s）。工具在派发动作前等待；`snapshot` 与 `close` 不计入动作数，也不触发等待。等待可被调用取消。
- **单会话动作上限**：每会话动作数封顶（`tool-web.browserMaxActionsPerSession`，默认 200），到达后报 `WEB_BROWSER_ACTION_LIMIT`，必须 `close` 并重新评估是否真的需要继续。
- **同平台单会话**：同一 origin 同时只允许一个活跃会话，第二个会话报 `WEB_BROWSER_SESSION_CONFLICT`；一个会话可顺序切换 origin。
- **重复 URL**：同一会话内再次 `open` 已打开过的 URL 报 `WEB_BROWSER_DUPLICATE_URL`（URL 尝试即记账）。
- **策略门**：动作前发出 `web/browser` waterfall，监听器返回 `{ deny }` 即拒绝该动作（`WEB_BROWSER_DENIED`）；每次尝试后发出 `web/browser-action`，记录会话、动作、URL、耗时、结果与错误码。
- **域名名单**：规划项，尚未实现；当前需部署方在 `web/browser` waterfall 中自行实现名单策略。
- 所有拒绝都给出结构化原因（`WEB_BROWSER_ACTION_LIMIT`、`WEB_BROWSER_SESSION_CONFLICT`、`WEB_BROWSER_DENIED` 等），模型如实转述给用户，而不是静默重试。

## 6. Provider 形态

两个同级 provider 的设计，按部署选择，互为替换而非自动切换（见 §2）。当前只实现自建 Playwright：

| 包 | 形态 | 适用 | 风险 | 状态 |
|---|---|---|---|---|
| `@dsh-mini/web-browser-cloud` | 官方云端浏览器服务 | 无本地显示环境、需要稳定出口 IP | 额度有限，成本按量计 | 规划 |
| `@dsh-mini/web-browser-playwright` | 自建 Playwright/CDP + Chromium，持久化 profile 目录 | 本地 TUI 桌面环境（登录窗口直接可见） | 出口 IP 可能被目标平台限制；高频抓取始终有风险 | 已实现 |

两者都实现 §2 的 `BrowserProvider`；`headless`、`profileDir`、各超时为插件配置，模型不可见；Playwright provider 支持 `mobile: true`，使用手机视口（390×844）、移动 UA、`isMobile` 与触摸能力，便于读取仅移动端渲染的公开页面字段。Playwright provider 的 `ready()` 检查 `playwright-core` 可加载且 Chromium 可执行文件存在：未安装浏览器时返回 false，工具隐藏。Chromium 不会自己读取 `HTTP_PROXY`，因此 provider 在启动持久化上下文时把 `proxy` 配置或环境代理显式传给 Playwright；凭据从 URL 中拆到 `username`/`password` 字段，不会出现在 `server` 或日志里。`NO_PROXY` 作为 `bypass` 列表传入。抖音场景：优先检查是否可走官方开放平台/授权接口（另行以 provider 或 MCP 形式接入），浏览器自动化只访问公开视频页面，遵守 §5 限速。

## 7. 组合配置（bundle 预期形态）

```yaml
- id: web
  config:
    browserProvider: playwright   # 或 cloud；缺省时唯一可用 provider 自动生效
- id: web-browser-playwright
  config:
    profileDir: ~/.dsh/browser    # 持久化 profile 根目录
    headless: false               # 有头窗口便于用户完成登录；生产无显示环境可设 true
    navigationTimeoutMs: 30000
    snapshotMaxChars: 20000
    maxSnapshotElements: 80
    loginTimeoutMs: 300000        # 单次登录等待上限（工具侧还可再收紧）
    loginPollIntervalMs: 2000
    proxy: http://127.0.0.1:7890      # 可选；缺省读取 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY
- id: tool-web
  config:
    browser: true
    browserMinActionIntervalMs: 3000
    browserMaxActionsPerSession: 200
    browserMaxOutputChars: 20000
    browserTimeoutMs: 360000      # 需容纳一次登录等待
    browserLoginTimeoutMs: 300000
```

`tool-web` 注册 `web-browser` 工具；`browserReady()` 为 false（无 provider、多个可用但未配置、或 provider 未就绪）时工具在该步隐藏，行为对齐 search/fetch 的就绪规则。限速与动作上限在工具层执行，`web/browser` waterfall 留给部署方做额外策略。

## 8. 测试计划

- `tests/web-browser.spec.ts`：工具契约——动作分发、snapshot 编号引用、参数校验、密码字段拒绝、重复 URL 拒绝、输出格式化。
- 限速策略：同 origin 最小间隔、单会话动作上限（snapshot 不计数）、同 origin 会话互斥、`web/browser` waterfall 拒绝传播、`web/browser-action` 记录、agent 销毁回收会话。
- seam：browser provider 注册/去重、`listProviders().browser`、按 `browserProvider` 选择、`browserReady()` 的三种 false 情形。
- provider：真实 Chromium 依赖本机安装，未安装时 `ready()` 为 false；行为测试统一由 fake provider 驱动。
- 会话档案：登录后 profile 持久化与复用属于 Playwright 自身行为，未单独自动化测试；`login` 的等待/超时逻辑由 fake session 覆盖。
- `tests/web-browser-experience.spec.ts`：origin 归因（仅 `open`/`login`）、登录与打开失败阈值、30 天过期、快照恢复、prompt 注入与重启恢复。

## 9. 明确不做的事

- 不做验证码识别/自动登录，不导入外部 cookie 文件旁路登录。
- 不做同平台多会话并行、不做签名逆向与风控绕过。
- 不把浏览器抓取作为抖音等平台的主数据路径——官方/授权接口优先，浏览器只兜底公开内容。
- 不在本期做浏览器视觉/截图输入（仅 a11y 文本投影），避免上下文膨胀与图像成本。
- 不做跨机器会话漫游；登录态是本地工作区资产。
