# TUI 视觉规范：agent-harness

| 项 | 内容 |
|---|---|
| 状态 | Implemented |
| 版本 | 0.4 |
| 日期 | 2026-11-30 |
| 风格参考 | Codex CLI 风格的平铺会话流（见参考图） |
| 关联文档 | [架构设计](architecture.md) · [工具契约](tool-catalog.md) |

> 本文定义视觉与交互表现，不绑定具体 TUI 框架。当前实现使用
> [`@earendil-works/pi-tui`](https://github.com/earendil-works/pi)，组件映射见 §9；
> 颜色 token 与验收项仍以本文为准。

## 1. 设计原则

1. **内容优先**：没有面板、卡片边框和背景块。层级靠灰度、缩进和留白表达，不靠装饰。
2. **一个强调色**：青绿 `#22B6B6` 是唯一的品牌强调色，只用于“正在进行”和底部分隔线。其余 95% 的画面是黑、白、灰。
3. **日志式轨迹**：每次工具调用、每个结果各占一行，名称和耗时可直接扫读；并行调用按完成顺序追加，不重新编排。
4. **安静**：无渐变、无闪烁、无 emoji 图标。运行反馈由状态栏承担，转录区一旦写入不再跳动。
5. **终端原生**：只用等宽字体和常见 Unicode 符号（`●` `→` `✗` `›` `…`），不依赖 Nerd Font，颜色可降级。

## 2. 色彩

### 2.1 Token

| Token | Hex | 256 色 | 16 色 | 用途 |
|---|---|---|---|---|
| `bg` | `#000000` | 16 | black | 全局背景 |
| `surface` | `#262626` | 235 | 无（见降级） | 用户消息条、输入条、代码块 |
| `text` | `#FAFAFA` | 231 | bright white | 助手正文、ASCII wordmark |
| `text.secondary` | `#C7C7C7` | 251 | white | 用户输入、工具参数、次要正文 |
| `text.muted` | `#8C8C8C` | 245 | bright black | 提示行、助手圆点、完成态工具名 |
| `text.faint` | `#626262` | 241 | bright black | 状态栏、耗时、会话 ID、完成标记 |
| `accent` | `#22B6B6` | 37 | bright cyan | 运行中的工具、分隔线、光标 |
| `success` | `#7FD8A6` | 115 | bright green | diff 新增、显式成功徽标（默认不用） |
| `warning` | `#E5C07B` | 180 | bright yellow | 截断、配额警告、降级提示 |
| `error` | `#F07167` | 203 | bright red | 失败、diff 删除 |

可选：窗口/焦点边缘指示条 `#00CC63`（参考图左缘的绿色条），仅作为终端外层装饰，不进入正文语义。

### 2.2 使用规则

- 运行中的工具名和圆点用 `accent`；完成后名称降为 `text.muted`，避免整屏发绿。
- 助手正文永远是 `text`；用户输入降一级用 `text.secondary`，回看时视觉焦点落在答案上。
- `text.faint` 只承载“可读但不重要”的元数据，不用于正文句子。
- `success` / `warning` / `error` 只出现在语义位置，不参与常规排版。
- 对比度：`text` / `text.secondary` / `accent` 对黑底均满足 WCAG AA；`text.faint` 仅用于辅助信息。

## 3. 字体与排版

### 3.1 字体栈

```text
"JetBrains Mono", "SF Mono", "Cascadia Code", "Fira Code", Menlo, Consolas,
"Noto Sans Mono CJK SC", monospace
```

中文回退：`"PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif`。不指定字号，沿用终端设置。

### 3.2 度量

| 项 | 值 |
|---|---|
| 内容左/右留白 | 2 列（分隔线和输入条背景可通栏） |
| 用户条内边距 | 上下各 1 行，左右各 2 列 |
| 相邻内容块间距 | 1 个空行 |
| 并行工具行间距 | 0（连续成组） |
| 工具行续行缩进 | 2 列 |
| 助手正文悬挂缩进 | 2 列（与 `●` 后的文字对齐） |
| 列表缩进 | 2 列，嵌套再加 2 列 |
| 正文换行 | 按终端宽度软换行；宽度 > 140 列时内容区限制为 120 列 |
| 最小可用宽度 | 60 列（更窄走紧凑模式：隐藏 wordmark，压缩提示） |

宽度一律按“显示单元格”计算，不按码点；CJK、emoji、组合字符不能拆断。

## 4. 布局

全屏、从上到下的单列流。转录区可滚动，底栏固定。

```text
┌ 顶部启动区（随转录滚出）
│  DDDD   SSSS  H   H
│  D   D  S     H   H
│  D   D   SSS  HHHHH
│  D   D      S H   H
│  DDDD   SSSS  H   H
│
│  agent-harness
│  /help 帮助 · Esc 取消 · Ctrl+C 取消或退出
│
├ 转录区（可滚动）
│  █ 用户消息条（surface 背景，> 前缀）
│
│  ● web-search 蔡徐坤 二阶功法
│  ● web-search DeepSeek V4 发布
│  → web-search · 388 ms
│  → web-search · 411 ms
│
│  ● 助手 Markdown 正文，后续行悬挂缩进对齐首字
│
│  本轮完成
│
├ 固定底栏
│  █ 输入条（surface 背景，> 前缀；可多行，最多 6 行）
│  ────────────────────────────────  (1 行高，accent)
│  zhipu/glm-4-flash · ○ 就绪 · 待处理 0        会话 dsh-9f2a4c1e…
└
```

- 顶部启动区只在会话开头出现一次，随转录一起滚走，不吸顶。
- 空会话时屏幕只显示 wordmark、产品名、提示行和输入条。
- 底栏始终可见；输入条在上，青绿分隔线、单行状态栏在下。
- 状态栏固定 1 行：左侧为模型、运行状态与待处理队列，右侧为会话 ID；宽度不足时先隐藏会话 ID，再截断左侧。
- 每轮用户消息前插入 1 行 `text.faint` 的 `─` 分隔线，通栏并保留 2 列内容留白；首轮（紧接启动区）不画。
- 分隔线通栏，1 行高，用 `─`（U+2500）铺满，状态栏上方用 `accent`；轮次分隔线用 `text.faint`，不要用背景色块假装细线。

## 5. 组件

### 5.1 ASCII wordmark

- 固定 5 行，字面为 `DSH`，颜色 `text`，字重 normal，左对齐到内容起点。
- 只在空会话或 `/help` 中展示；终端高度 < 20 行或宽度 < 60 列时改为单行 `DSH`。
- 字面固定，不随产品名变化；产品名单独一行显示。

```text
DDDD   SSSS  H   H
D   D  S     H   H
D   D   SSS  HHHHH
D   D      S H   H
DDDD   SSSS  H   H
```

### 5.2 启动信息

| 行 | 内容 | 样式 |
|---|---|---|
| 1 | 产品名，例如 `agent-harness` | `text.secondary` |
| 2 | 提示：`/help 帮助 · Esc 取消 · Ctrl+C 取消或退出` | `text.muted`，` · ` 分隔 |

键名与说明之间空一格；中文说明不翻译键名。更多键位收进 `/help`，启动行只保留这三个。

### 5.3 用户消息条

- 背景 `surface`，通栏，上下各 1 行内边距。
- 前缀 `>` 用 `text.muted`，正文用 `text.secondary`。
- 内容按宽度换行，续行对齐正文起点（悬挂 2 列）。
- 输入条复用同一视觉：无边框、无圆角、无占位符长句；空态只显示 `>` 和光标。
- 多行输入时条带随内容向下生长，最多 6 行，超出后内部滚动。

### 5.4 工具轨迹

工具轨迹是两行式：调用行 + 结果行。默认全部展开为单行日志，不画卡片。

**调用行（进行中）**

```text
● web-search 蔡徐坤 二阶功法
```

- `●` 和工具名用 `accent`；参数用 `text.secondary`。
- 工具名取注册名原样显示（本仓库的 web 工具为 `web-search` / `web-fetch`），不做大小写或连字符改写。
- 参数取 `ToolCallView.rawInput`：对象用单行紧凑 JSON，冒号后保留一个空格（如 `{"path": "…"}`）；字符串原样显示；无 `rawInput` 时退回 `title`。
- 单行显示，不换行；超宽时截断参数并以 `…` 结束。
- 运行中不加逐行 spinner、不显示耗时；活动反馈交给状态栏，保持画面安静。

**结果行（完成）**

```text
→ web-search · 388 ms
```

- `→` 与工具名用 `text.muted`，耗时用 `text.faint`，` · ` 分隔。
- 耗时从调用开始计到结果落盘；格式：`<1000ms` 用 `388 ms`，否则 `1.2 s`，超过 60 秒用 `1m 02s`。
- 并行调用各自成行，按完成顺序追加；不合并、不排序、不缩进成树。

**失败**

```text
✗ web-search · 失败 · 388 ms
  错误信息首行（text.secondary）
```

- 图标改为 `✗`，颜色 `error`；第二行缩进 2 列，最多显示 2 行，详细堆栈留给 `--verbose`。
- 失败不阻断后续工具行，也不清空已完成的结果。

### 5.5 助手消息

- 前缀 `●` 用 `text.muted`，正文从第 3 列开始，后续行悬挂对齐。
- 正文 `text`；Markdown 映射：

| 元素 | 样式 |
|---|---|
| 段落 | `text`，段间 1 空行 |
| 标题 | `text` + 加粗，前后各 1 空行 |
| 无序列表 | `-` 用 `text.muted`，正文 `text`，缩进 2 列 |
| 有序列表 | `1.` 用 `text.muted`，数字右对齐 |
| 行内代码 | `text` + `surface` 背景 |
| 代码块 | `surface` 背景，`text.secondary`，左右各 2 列内边距，无边框、无语言标签（除非展开） |
| 链接 | `accent` + 下划线 |
| 引用 | 2 列缩进 + `│`（`text.muted`），正文 `text.secondary` |
| 表格 | 无外框，表头下 1 行 `text.faint` 细分隔线 |

- 助手流式输出时只追加，不重排已完成的行；光标可用 `▍` 或反显块，位于最后一段末尾。
- 推理内容在流式期间实时展开：首行 `… 思考`（`text.faint`），正文缩进 2 列并以 `│`（`text.muted`）引导、正文用 `text.secondary`，末尾跟随 `▍` 光标；结束后折叠为单行 `… 思考 · <耗时>`（`text.faint`）。`Ctrl+T` 切换所有推理块的展开/折叠；折叠态只保留首行。

### 5.6 回合结束

```text
本轮完成
```

- `text.faint`，左对齐，前后各 1 个空行。
- 只在一轮正常结束时出现；取消时显示 `已取消`，出错时显示 `本轮失败`，颜色分别 `text.faint` / `error`。

### 5.7 状态栏

```text
zhipu/glm-4-flash · ● 思考中 · 待处理 0                    会话 dsh-9f2a4c1e…
```

- 固定 1 行，位于输入条下方的青绿分隔线之后；左侧模型名用 `text.secondary`，` · ` 与其他元数据用 `text.faint`。
- 状态词固定为：`就绪`、`思考中`、`执行工具`、`已取消`、`错误`；圆点分别用 `○`、`●`、`●`、`○`、`✗`。运行中圆点与状态词用 `accent`，错误用 `error`，其余 `text.faint`。
- `待处理 N` 始终显示（N 为 0 也显示），对应输入队列长度；N > 0 时用 `warning`。
- 右侧为 `会话 <id>`；宽度足够时显示完整 ID，否则依次缩短为 16/8 个字符加 `…`。仍放不下时隐藏右侧，左侧再按宽度截断。
- 右侧与左侧之间至少保留 1 个空格，不显示上下文占用或 token 绝对数。

### 5.8 轮次分隔线

```text
────────────────────────────────────────────
```

- 每轮新用户消息前插入 1 行，`text.faint`，左右各留 2 列内容边距。
- 与用户消息条之间不再额外加空行；用户条自身的上下内边距承担间距。
- 首轮紧接启动区，不画分隔线；同一轮内的工具轨迹、助手回答和状态提示之间只用空行，不画线。

### 5.9 工具结果卡片

默认不展开。用户对某条结果行按 Enter 或 `/expand` 时才显示结构化卡片；卡片仍无边框，只靠缩进和 1 行标题区分。

| `ToolResultView.card` | 展开形态 |
|---|---|
| `terminal` | 标题 `bash · exit 0 · 1.2 s`；输出缩进 2 列，`text.secondary`；超长时末尾 `… 其余 N 行` |
| `diff` | 文件路径行 + `+3 −1` 统计；hunk 行号 `text.faint`；`+` 行 `success`，`−` 行 `error`；不画底色 |
| `search` | 按文件分组的匹配行，文件头 `+N` 计数；截断时显示 `已截断 20/137`（`warning`） |
| `read` | 路径 + 行范围 + 总行数；行号 `text.faint`，代码 `text.secondary`；高亮限制为 4 个语义槽位 |
| `web` | 来源编号列表：标题 `text`，URL `text.faint`，摘要 `text.secondary`；`answer` 放在列表上方 |
| `generic` | 标题 + `content` 纯文本 |

未知 `card` 一律按 `generic` 渲染，不报错、不丢内容。

## 6. 状态与动效

- 转录区只追加；已完成的行不重绘、不改变高度。推理块在流式结束时的折叠是显式状态转换，属于唯一例外。
- 唯一持续动效是输入光标和状态词；工具行保持静态。
- 若需要活动指示，状态栏的状态词可做 1 Hz 明暗呼吸（`accent` ↔ `text.muted`），不做逐帧 spinner。
- 耗时文本每 100 ms 更新一次，但只在结果行出现时定稿；不显示实时跳秒。
- 流式文本按 chunk 追加，最大刷新率 12 fps；使用 DEC 2026 synchronized output 避免撕裂。
- 尊重 `NO_COLOR` 与 `DSH_NO_ANIM=1`：关闭颜色/呼吸后，符号和文案必须仍然完整。

## 7. 交互

| 输入 | 行为 |
|---|---|
| `Enter` | 提交输入 |
| `Shift+Enter` | 插入换行 |
| `↑` / `↓` | 历史输入 |
| `Esc` | 取消当前回合；保留转录与待处理队列 |
| `Ctrl+C` | 第一次取消当前回合，1 秒内第二次退出 |
| `Ctrl+D` | 退出 |
| `Ctrl+T` | 展开/折叠所有推理块 |
| `PgUp` / `PgDn` | 滚动转录区 |
| `/help` | 打开键位与命令帮助层 |
| `/expand` | 展开最近一条工具结果卡片 |

运行中仍可继续输入，提交后进入待处理队列，状态栏 `待处理 N` 递增；`Esc` 只取消当前回合，不清空队列。

## 8. 颜色降级与可访问性

1. **检测顺序**：`NO_COLOR` → 16 色；否则 `COLORTERM` 含 `truecolor`/`24bit` → 真彩色；否则 256 色；否则 16 色。
2. **降级规则**：
   - `surface` 在 16 色下退化为默认背景 + 保留 `>` 前缀和空行，不做反显。
   - `accent` 退化为 bright cyan；`text.faint` 与 `text.muted` 都退化为 bright black，但两者仍靠内容区分。
   - 任何状态都不能只靠颜色表达：运行 `●`、完成 `→`、失败 `✗`、推理 `…`，颜色是附加信息。
3. **宽度**：用显示宽度而非 `String.length` 计算截断和换行；不拆断代理对、组合字符和 ZWJ 序列。
4. **复制**：不使用会污染选择的装饰字符（如行尾填充点、不可见控制符）；分隔线用真实字符。
5. **屏幕阅读器**：优先追加式日志，避免全屏光标定位重绘；每条工具结果都有完整的文本表述。

## 9. 实现映射

当前渲染层基于 pi-tui：

| 画面元素 | pi-tui 组件 | 数据来源 |
|---|---|---|
| 备用屏、差分渲染、鼠标选择 | `TuiAltScreen` | 进程 TTY |
| 转录区滚动 | `ScrollView`（`follow: "end"`） | session / agent 事件 |
| 输入与多行编辑 | `Editor`（`Composer` 子类补 `>` 提示与 accent 底边） | 本地输入状态 |
| 助手 Markdown | `Markdown` + `MarkdownTheme` | `agent/assistant-stream` 的 `text-delta` |
| 推理区 | 自定义 `ReasoningView` | `agent/assistant-stream` 的 `reasoning-delta`、`block-*` |
| 用户消息条 | 自定义 `UserView`（surface 背景） | `user/message`（session log） |
| 工具轨迹 | 自定义 `ToolView` | `tool/call`、`tool/result` |
| 轮次分隔线 | 自定义 `Divider` | `user/message` 块插入点 |
| 状态栏（模型 / 状态 / 待处理 / 会话） | 自定义 `StatusBar` | agent 状态、inbox 长度、模型选择、`session.id` |

数据字段：

| 画面元素 | 数据来源 | 备注 |
|---|---|---|
| 用户条 | `user/message`（session log） | 渲染时不要把 Markdown 当富文本 |
| 助手流 | `agent/assistant-stream` 的 `chunk` | `text-delta` / `reasoning-delta` 追加；`block-*` 维护块边界 |
| 工具调用行 | `tool/call` + `ToolCallView` | 主行取工具名 + `rawInput`，不按工具名特判 |
| 工具结果行 | `tool/result` + `ToolResultView` | 耗时由调用/结果时间差计算；按 `card` 选卡片 |
| 状态栏 | `agent/status` + inbox 长度 + 模型选择 | `status` 只有 `idle`/`running`，展示词由 UI 细化 |
| 会话 ID | `agent.session.id` | 窄终端显示前缀，宽终端显示完整 ID；不拼持久化路径 |
| 模型名 | `LlmResolvedModelInfo.provider/id` | 不在 UI 里写死模型名 |

实现约束：

- 所有色值来自单一 `theme` 模块，组件只引用 token。
- 渲染器对 `ToolResultView` 的未知 `card` 必须回退到 `generic`，不能抛错。
- 工具名、路径、模型名均按数据原样显示，不在 UI 层做“美化”替换。
- 卡片展开状态是 UI 本地状态，不写入 session log。

## 10. 验收清单

- [ ] 空会话只显示 wordmark、产品名、三键提示、输入条。
- [ ] 全屏只有一个强调色；除分隔线、运行中工具名、链接外无青绿。
- [ ] 每条工具调用和结果各一行；结果行包含名称与耗时。
- [ ] 并行工具结果按完成顺序出现，不合并、不重排。
- [ ] 工具调用与助手回答之间恰好 1 个空行。
- [ ] 助手正文使用主白色，用户输入使用次级灰，层级一眼可辨。
- [ ] 推理内容流式时实时展开，结束后折叠为单行，`Ctrl+T` 可切换。
- [ ] 底栏始终可见：输入条、1 行青绿分隔线、单行状态栏。
- [ ] 状态栏始终包含 `provider/model`、状态词、`待处理 N` 与会话 ID。
- [ ] 每轮用户消息前有 1 行 `text.faint` 分隔线，首轮除外。
- [ ] 60 列宽下无横向溢出；CJK 与 emoji 不错位、不拆断。
- [ ] `NO_COLOR` 下仍能区分运行、完成、失败三种状态。
- [ ] 会话 ID 在窄终端缩短为前缀，宽终端显示完整 ID。

## 11. 禁止项

- 圆角框、粗边框、层层嵌套的面板背景。
- 用 emoji 当工具图标或状态图标。
- 同时使用两种以上强调色；青绿之外只允许语义色。
- 运行中整行闪烁、逐行 spinner 或实时跳秒。
- 已完成的转录行重排、改变行高或重新着色。
- 只靠颜色表达运行/完成/失败。
- 默认使用高饱和彩虹语法高亮；语法色最多 4 个槽位。
- 强制 Nerd Font 或私有区字形。
