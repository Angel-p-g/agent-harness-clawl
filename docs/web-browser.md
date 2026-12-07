# 设计文档：面向 Agent 的浏览器自动化（web-browser）

状态：设计（未实现）。本文定义 `web-browser` 能力：用真实浏览器实时访问动态网页，与 `web-fetch` 互补；重点覆盖抖音等更新很快的平台，以及"用户亲自完成登录、系统保存登录态"的会话模式。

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
  readonly title: string
  available(): boolean
  ready?(): Promise<boolean>
  openSession(options: { profile?: string; headed?: boolean }): Promise<BrowserSession>
}

interface BrowserSession {
  snapshot(): Promise<BrowserSnapshot>
  act(action: BrowserAction): Promise<BrowserActionResult>
  close(): Promise<void>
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
| `scroll` | `amount` | 滚动当前页面 |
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
- `type` 拒绝作用于密码框与验证码输入框（`input[type=password]` 及常见手机号/OTP 选择器）——登录凭据只能由用户亲手输入。
- snapshot 与动作结果都经过输出上限截断（部署配置，非模型参数）。
- 系统提示词要求模型：对登录墙如实报告并引导用户执行 `login`，不尝试代填；对动态平台内容注明"实时浏览器读取"，与 fetch 结果区分来源。

## 4. 登录态

- **流程**：模型调用 `action: login` → provider 打开有头窗口（本地 TUI 环境）→ 用户完成手机号/验证码等验证 → provider 检测到登录成功（跳转/cookie 变化）→ 持久化会话档案 → 返回"已登录 <域名>"。等待有超时（默认 5 分钟），超时返回未登录状态。
- **存储**：会话档案（cookie + localStorage）存于 `~/.dsh/browser/<sha1(工作区)前 16 位>/<profile>/`（`DSH_BROWSER_DIR` 或插件 `directory` 可覆盖）；cookie 部分经 credentials 服务加密落盘。模型可见文本只有"已登录/未登录"，永远看不到 cookie/token 原文。
- **隔离与清除**：按工作区隔离；`close` 不清除档案（登录态要复用），提供插件配置或 TUI 命令显式清除单域名档案。
- **有头窗口不可用时的降级**：无显示环境（headless 服务器）不支持 `login`，`browserReady()` 对需要登录的平台如实返回不可用，不提供"导出 cookie 导入"之类的旁路。

## 5. 限速与策略（工具层硬限制）

- **域名级最小间隔**：对同一注册域名两次动作之间强制最小间隔（基础 bundle 默认 3s，可配置），由策略在 `web/browser` waterfall 里强制等待或拒绝。
- **单会话动作上限**：每会话动作数封顶（默认 200），到达后必须 `close` 并重新评估是否真的需要继续。
- **同平台单会话**：同一注册域名同时只允许一个活跃会话，杜绝并行批量抓取。
- **平台名单**：`web-browser` 工具可配置启用域名名单（默认关闭，即全站可用）；启用后名单外域名直接拒绝，用于部署方对敏感平台收紧口径。
- 所有拒绝都给出结构化原因（`WEB_BROWSER_RATE_LIMITED` 等），模型如实转述给用户，而不是静默重试。

## 6. Provider 形态

两个同级 provider，按部署选择，互为替换而非自动切换（见 §2）：

| 包 | 形态 | 适用 | 风险 |
|---|---|---|---|
| `@dsh-mini/web-browser-cloud` | 官方云端浏览器服务 | 无本地显示环境、需要稳定出口 IP | 额度有限，成本按量计 |
| `@dsh-mini/web-browser-playwright` | 自建 Playwright/CDP + Chromium，持久化 profile 目录 | 本地 TUI 桌面环境（登录窗口直接可见） | 出口 IP 可能被目标平台限制；高频抓取始终有风险 |

两者都实现 §2 的 `BrowserProvider`；`headed`/`headless`、`profileDir`、`timeoutMs` 为插件配置，模型不可见。抖音场景：优先检查是否可走官方开放平台/授权接口（另行以 provider 或 MCP 形式接入），浏览器自动化只访问公开视频页面，遵守 §5 限速。

## 7. 组合配置（bundle 预期形态）

```yaml
- id: web
  config:
    browserProvider: playwright   # 或 cloud；缺省唯一已注册者
- id: web-browser-playwright
  config:
    profileDir: ~/.dsh/browser    # 会话档案目录
    headedByDefault: true         # 桌面环境默认有头，便于用户完成登录
    minActionIntervalMs: 3000     # 域名级最小动作间隔
    maxActionsPerSession: 200
```

`tool-web` 注册 `web-browser` 工具；`browserReady()` 为 false（无 provider 或全部不可用）时工具在该步隐藏，行为对齐 search/fetch 的就绪规则。

## 8. 测试计划

- `tests/web-browser.spec.ts`：工具契约——动作分发、snapshot 编号引用、密码/验证码输入框拒绝、重复 URL 拒绝、输出截断。
- 限速策略：域名最小间隔强制、单会话动作上限、同平台单会话互斥、`web/browser` waterfall 拒绝传播。
- 会话档案：登录后档案持久化、重启会话复用、cookie 加密落盘、`close` 与显式清除的语义区分。
- provider 契约：以 fake provider 驱动（与 web 套件的 mock fetch 同法），云端/自建 provider 的真实实现各留最小冒烟测试。
- 就绪规则：无 provider 时工具隐藏；`login` 在无显示环境返回不可用。

## 9. 明确不做的事

- 不做验证码识别/自动登录，不导入外部 cookie 文件旁路登录。
- 不做同平台多会话并行、不做签名逆向与风控绕过。
- 不把浏览器抓取作为抖音等平台的主数据路径——官方/授权接口优先，浏览器只兜底公开内容。
- 不在本期做浏览器视觉/截图输入（仅 a11y 文本投影），避免上下文膨胀与图像成本。
- 不做跨机器会话漫游；登录态是本地工作区资产。
