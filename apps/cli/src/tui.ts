/** Full-screen transcript UI built on pi-tui. @module */
import boxen from 'boxen'
import chalk from 'chalk'
import figlet from 'figlet'
import type { Agent, AssistantStreamFrame } from '@dsh-mini/agent'
import { createUserMessage } from '@dsh-mini/llm'
import type { AssistantMessage } from '@dsh-mini/llm'
import type { SessionEvent } from '@dsh-mini/session'
import {
  Container,
  Editor,
  Markdown,
  ProcessTerminal,
  ScrollView,
  Spacer,
  TuiAltScreen,
  VStack,
  getCapabilities,
  matchesKey,
  truncateToWidth,
  type Component,
  type EditorTheme,
  type TUI,
} from '@earendil-works/pi-tui'
import { displayWidth, formatDuration, wrapText } from './format.ts'
import { copyToClipboard, extractUrls, openInBrowser, resolveLinkTarget, withVisibleLinkUrls } from './links.ts'
import { ReasoningPrefixFilter, ThinkTagFilter, formatElapsed, formatToolCall, splitThink, stripReasoningFiller, stripToolPayloads, toolResultChars } from './present.ts'
import { createEditorTheme, createMarkdownTheme, type Palette } from './theme.ts'

/** Construction options for {@link Tui}. */
export interface TuiOptions {
  ctx: import('@dsh-mini/cordis').Context
  agent: Agent
  palette: Palette
  /** `provider/model` label used before the agent reports a selection. */
  modelLabel: string
  /** Persisted events to render before live updates (resumed sessions). */
  history?: readonly SessionEvent[]
  /** Called once after the terminal is restored. */
  onExit: () => Promise<void>
}

type EntryKind = 'banner' | 'user' | 'reasoning' | 'assistant' | 'tool' | 'notice'

type StreamView = ReasoningView | AssistantView

type TurnState = 'ready' | 'cancelled' | 'error'

/** Typewriter tick; the longest pending queue is drained in roughly this many ticks. */
const REVEAL_INTERVAL_MS = 50
const REVEAL_CATCH_UP = 40

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const SPINNER_INTERVAL_MS = 80

const BANNER_FONT = 'ANSI Shadow'
const BANNER_GAP = 4
const MASCOT = [
  ' / \\__',
  ' (    @\\___',
  ' /         O',
  '/   (_____/',
  '/_____/   U',
].join('\n')

const HINTS = '/help 帮助 · /open 打开链接 · Esc 取消 · Ctrl+C 取消或退出 · Shift+Enter 换行'
const HELP = `${HINTS} · Ctrl+D 退出 · PgUp/PgDn 滚动 · /open <序号> 在浏览器打开本轮第 n 个链接 · /copy <序号|last> 复制链接到剪贴板 · /feedback yes|no 反馈本轮结果并写入任务记忆 · /memory list|clear 查看或清除任务经验 · /exit 退出`

/** One interactive TUI instance. */
export class Tui {
  private readonly palette: Palette
  private readonly tui: TuiAltScreen
  private readonly transcript = new Container()
  private readonly editor: Composer
  private readonly tools = new Map<string, ToolView>()
  private readonly disposers: Array<() => void> = []

  private lastKind: EntryKind | undefined
  private reasoning: ReasoningView | undefined
  private reasoningSpacer: Spacer | undefined
  private reasoningPrevious: EntryKind | undefined
  private assistant: AssistantView | undefined
  private assistantSpacer: Spacer | undefined
  private assistantPrevious: EntryKind | undefined
  /** Blocks finalized by the current model attempt; removable when it is discarded. */
  private attemptViews: Component[] = []
  private attemptStartKind: EntryKind | undefined
  private phase: 'thinking' | 'responding' = 'thinking'
  private reveal: { view: StreamView; text: string } | undefined
  private revealTimer: ReturnType<typeof setInterval> | undefined
  private spinnerFrame = 0
  private spinnerTimer: ReturnType<typeof setInterval> | undefined
  private runningTools = 0
  private turnState: TurnState = 'ready'
  private errorNotified = false
  private closed = false
  private think = new ThinkTagFilter()
  private reasoningPrefix = new ReasoningPrefixFilter()
  private turnStartedAt: number | undefined
  private turnEndedAt: number | undefined
  private turnTools = 0
  private referencedUrls: string[] = []
  private readonly terminal = new ProcessTerminal()

  constructor(private readonly options: TuiOptions) {
    this.palette = options.palette
    this.tui = new TuiAltScreen(this.terminal, undefined, undefined, {
      openUrl: url => this.launchBrowser(url),
      copySelection: async text => {
        this.editor.noteCopied(text)
        if (await copyToClipboard(text)) return true
        this.copyViaOsc52(text)
        return true
      },
    })
    this.editor = new Composer(this.tui, createEditorTheme(this.palette), this.palette)
    this.editor.onSubmit = text => this.submit(text)

    const scroll = new ScrollView(this.transcript, {
      follow: 'end',
      primary: true,
      overscroll: 'chain',
      scrollbar: 'auto',
    })
    const status = new StatusBar(2, width => this.statusBar(width))
    const footer = new VStack([
      { component: this.editor, basis: 'auto', shrink: 0, minSize: 1 },
      { component: status, basis: 1 },
    ])
    this.tui.setLayoutRoot(new VStack([
      { component: scroll, basis: 0, grow: 1, minSize: 1 },
      { component: footer, basis: 'auto', shrink: 1, minSize: 1 },
    ]))
  }

  /** Enter the alternate screen, subscribe to the agent, and focus the editor. */
  start(): void {
    const { ctx, agent } = this.options
    this.renderBanner()
    for (const event of this.options.history ?? []) this.onSession(event, true)
    this.disposers.push(
      this.tui.addInputListener(this.onInput),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session) this.onSession(event)
      }),
      ctx.on('agent/assistant-stream', (payload) => {
        if (payload.agent === agent) this.onFrame(payload.frame)
      }),
      ctx.on('agent/status', (payload) => {
        if (payload.agent !== agent) return
        if (payload.status === 'running') this.startSpinner()
        else this.stopSpinner()
        this.requestRender()
      }),
      ctx.on('agent/error', (payload) => {
        if (payload.agent !== agent) return
        const message = payload.error instanceof Error ? payload.error.message : String(payload.error)
        this.pushNotice(`本轮失败: ${message}`, 'error')
        this.turnState = 'error'
        this.errorNotified = true
        this.requestRender()
      }),
    )
    this.tui.start()
    this.tui.setFocus(this.editor)
    this.requestRender()
  }

  private renderBanner(): void {
    this.transcript.addChild(new BannerView(this.palette))
    this.transcript.addChild(new Spacer(1))
    this.lastKind = 'banner'
  }

  private readonly onInput = (data: string): { consume: true } | undefined => {
    if (this.closed) return { consume: true }
    if (matchesKey(data, 'ctrl+c')) {
      if (this.options.agent.status === 'running') {
        this.options.agent.cancel({ kind: 'user' })
        this.turnState = 'cancelled'
        this.requestRender()
      } else {
        void this.shutdown()
      }
      return { consume: true }
    }
    if (matchesKey(data, 'ctrl+d') && this.editor.getText().length === 0) {
      void this.shutdown()
      return { consume: true }
    }
    if (matchesKey(data, 'escape') && this.options.agent.status === 'running') {
      this.options.agent.cancel({ kind: 'user' })
      this.turnState = 'cancelled'
      this.requestRender()
      return { consume: true }
    }
    return undefined
  }

  private onSession(event: SessionEvent, historical = false): void {
    switch (event.type) {
      case 'turn/start': {
        this.referencedUrls = []
        break
      }
      case 'user/message': {
        if (event.data.source.kind !== 'user') break
        const text = event.data.content
          .filter(block => block.type === 'text')
          .map(block => block.type === 'text' ? block.text : '')
          .join('\n')
        if (text.length > 0) this.appendUser(text)
        break
      }
      case 'assistant/message': {
        const split = splitThink(textOf(event.data.message))
        for (const url of extractUrls(split.text)) {
          if (!this.referencedUrls.includes(url)) this.referencedUrls.push(url)
        }
        if (!historical) break
        const reasoning = reasoningOf(event.data.message) || split.reasoning
        if (reasoning.length > 0) {
          const view = new ReasoningView(this.palette, false)
          view.push(stripReasoningFiller(reasoning))
          view.finish()
          this.addBlock(view, 'reasoning')
        }
        const text = split.text
        if (text.length === 0) break
        const view = new AssistantView(this.palette)
        view.push(text)
        view.finish()
        this.addBlock(view, 'assistant')
        break
      }
      case 'tool/call': {
        const view = new ToolView({
          name: event.data.name,
          step: event.data.step,
          args: event.data.arguments,
          startedAt: event.time,
        }, this.palette)
        const callId = String(event.data.callId)
        this.tools.set(callId, view)
        this.runningTools++
        if (!historical) this.turnTools++
        this.addBlock(view, 'tool')
        break
      }
      case 'tool/result': {
        const view = this.tools.get(String(event.data.message.toolCallId))
        if (view !== undefined && view.state === 'running') {
          const failed = event.data.message.isError === true
          view.finish(
            failed ? 'error' : 'done',
            event.time,
            failed ? resultErrorText(event.data.message.content) : undefined,
            toolResultChars(event.data.message.content),
          )
          this.runningTools = Math.max(0, this.runningTools - 1)
        }
        break
      }
      case 'turn/end': {
        for (const view of this.tools.values()) {
          if (view.state === 'running') view.finish('error', event.time, '本轮已结束', 0)
        }
        this.runningTools = 0
        this.flushThink()
        this.finishReasoning()
        this.finishAssistant()
        const reason = event.data.reason
        if (historical) break
        if (this.turnStartedAt !== undefined) this.turnEndedAt = event.time
        if (reason.kind === 'completed') {
          this.turnState = 'ready'
          this.pushNotice('✓ 本轮完成', 'success')
        } else if (reason.kind === 'aborted') {
          this.turnState = 'cancelled'
          this.pushNotice('已取消', 'faint')
        } else if (reason.kind === 'error') {
          this.turnState = 'error'
          if (!this.errorNotified) this.pushNotice('本轮失败', 'error')
        } else if (reason.kind === 'max-tokens') {
          this.turnState = 'error'
          this.pushNotice('达到输出上限', 'error')
        } else if (reason.kind === 'content-filter') {
          this.turnState = 'ready'
          this.pushNotice(reason.failure.message, 'warning')
        } else if (reason.kind === 'blocked') {
          this.turnState = 'cancelled'
          this.pushNotice('本轮已停止', 'faint')
        }
        break
      }
      default:
        return
    }
    this.requestRender()
  }

  private onFrame(frame: AssistantStreamFrame): void {
    if (frame.type === 'start') {
      this.phase = 'thinking'
      this.think = new ThinkTagFilter()
      this.finishReasoning()
      this.finishAssistant()
      this.attemptStartKind = this.lastKind
      this.attemptViews = []
    } else if (frame.type === 'chunk') {
      const chunk = frame.chunk
      switch (chunk.type) {
        case 'block-start':
          if (chunk.blockType === 'reasoning') {
            this.phase = 'thinking'
            this.appendReasoning()
          } else if (chunk.blockType === 'text') {
            this.think.reset()
          } else if (chunk.blockType === 'tool-call') {
            this.finishReasoning()
          }
          break
        case 'reasoning-delta': {
          this.phase = 'thinking'
          const text = this.reasoningPrefix.push(chunk.text)
          if (text.length > 0) this.enqueue(this.appendReasoning(), text)
          break
        }
        case 'text-delta': {
          const split = this.think.push(chunk.text)
          if (split.reasoning.length > 0) {
            this.phase = 'thinking'
            const reasoning = this.reasoningPrefix.push(split.reasoning)
            if (reasoning.length > 0) this.enqueue(this.appendReasoning(), reasoning)
          }
          if (split.text.length > 0) {
            this.phase = 'responding'
            this.finishReasoning()
            this.enqueue(this.appendAssistant(), split.text)
          }
          break
        }
        case 'block-end':
          if (chunk.block.type === 'reasoning') {
            this.finishReasoning()
          } else if (chunk.block.type === 'text') {
            this.flushThink()
            this.finishAssistant()
            this.finishReasoning()
          }
          break
        default:
          break
      }
    } else {
      this.flushThink()
      this.finishReasoning()
      this.finishAssistant()
      if (frame.outcome.kind === 'abandoned' || frame.outcome.eventType === 'assistant/attempt') {
        this.discardAttempt()
      }
      this.attemptViews = []
    }
    this.requestRender()
  }

  private appendUser(text: string): void {
    this.addBlock(new UserView(text, this.palette), 'user')
  }

  private appendReasoning(): ReasoningView {
    if (this.reasoning !== undefined) return this.reasoning
    this.reasoningPrefix.reset()
    const view = new ReasoningView(this.palette)
    this.reasoningPrevious = this.lastKind
    this.reasoningSpacer = this.addBlock(view, 'reasoning')
    this.reasoning = view
    return view
  }

  private finishReasoning(): void {
    const reasoning = this.reasoning
    if (reasoning === undefined) return
    const pending = this.reasoningPrefix.flush()
    if (pending.length > 0) this.enqueue(reasoning, pending)
    this.flushReveal(reasoning)
    reasoning.finish()
    if (reasoning.empty) {
      this.transcript.removeChild(reasoning)
      if (this.reasoningSpacer !== undefined) this.transcript.removeChild(this.reasoningSpacer)
      this.lastKind = this.reasoningPrevious
    } else {
      this.attemptViews.push(reasoning)
      if (this.reasoningSpacer !== undefined) this.attemptViews.push(this.reasoningSpacer)
    }
    this.reasoning = undefined
    this.reasoningSpacer = undefined
    this.reasoningPrevious = undefined
  }

  private appendAssistant(): AssistantView {
    if (this.assistant !== undefined) return this.assistant
    const view = new AssistantView(this.palette)
    this.assistantPrevious = this.lastKind
    this.assistantSpacer = this.addBlock(view, 'assistant')
    this.assistant = view
    return view
  }

  private finishAssistant(): void {
    const assistant = this.assistant
    if (assistant === undefined) return
    this.flushReveal(assistant)
    assistant.finish()
    if (assistant.empty) {
      this.removeAssistant()
    } else {
      this.attemptViews.push(assistant)
      if (this.assistantSpacer !== undefined) this.attemptViews.push(this.assistantSpacer)
    }
    this.assistant = undefined
    this.assistantSpacer = undefined
    this.assistantPrevious = undefined
  }

  /** Remove an attempt's streamed blocks after the loop refused its answer. */
  private discardAttempt(): void {
    for (const component of this.attemptViews) this.transcript.removeChild(component)
    this.lastKind = this.attemptStartKind
  }

  private flushThink(): void {
    const split = this.think.flush()
    if (split.reasoning.length > 0) {
      this.phase = 'thinking'
      const reasoning = this.reasoningPrefix.push(split.reasoning)
      if (reasoning.length > 0) this.enqueue(this.appendReasoning(), reasoning)
    }
    if (split.text.length > 0) {
      this.phase = 'responding'
      this.finishReasoning()
      this.enqueue(this.appendAssistant(), split.text)
    }
  }

  private enqueue(view: StreamView, text: string): void {
    if (this.reveal !== undefined && this.reveal.view !== view) this.flushReveal()
    this.reveal ??= { view, text: '' }
    this.reveal.text += text
    this.revealTimer ??= setInterval(() => this.tickReveal(), REVEAL_INTERVAL_MS)
  }

  private tickReveal(): void {
    const reveal = this.reveal
    if (this.closed || reveal === undefined) {
      this.reveal = undefined
      this.stopReveal()
      return
    }
    const step = Math.max(1, Math.ceil(reveal.text.length / REVEAL_CATCH_UP))
    reveal.view.push(reveal.text.slice(0, step))
    reveal.text = reveal.text.slice(step)
    this.requestRender()
    if (reveal.text.length === 0) this.flushReveal()
  }

  private flushReveal(view?: StreamView): void {
    const reveal = this.reveal
    if (reveal === undefined || (view !== undefined && reveal.view !== view)) return
    this.reveal = undefined
    this.stopReveal()
    if (reveal.text.length === 0) return
    reveal.view.push(reveal.text)
    this.requestRender()
  }

  private stopReveal(): void {
    if (this.revealTimer === undefined) return
    clearInterval(this.revealTimer)
    this.revealTimer = undefined
  }

  private removeAssistant(): void {
    if (this.assistant !== undefined) this.transcript.removeChild(this.assistant)
    if (this.assistantSpacer !== undefined) this.transcript.removeChild(this.assistantSpacer)
    this.lastKind = this.assistantPrevious
  }

  private addBlock(component: Component, kind: EntryKind): Spacer | undefined {
    const previous = this.lastKind
    const gap = previous !== undefined
      && previous !== 'banner'
      && !(previous === 'tool' && kind === 'tool')
    const spacer = gap ? new Spacer(1) : undefined
    if (spacer !== undefined) this.transcript.addChild(spacer)
    if (kind === 'user' && previous !== undefined && previous !== 'banner') {
      this.transcript.addChild(new Divider(this.palette))
    }
    this.transcript.addChild(component)
    this.lastKind = kind
    return spacer
  }

  private pushNotice(text: string, tone: 'faint' | 'success' | 'warning' | 'error'): void {
    if (text.length === 0) return
    const style = tone === 'error'
      ? this.palette.error
      : tone === 'success'
        ? this.palette.success
        : tone === 'warning' ? this.palette.warning : this.palette.faint
    this.addBlock(new LineView(2, () => style(text)), 'notice')
  }

  private submit(text: string): void {
    if (text.length === 0) return
    if (text === '/exit' || text === '/quit') {
      void this.shutdown()
      return
    }
    if (text === '/help') {
      this.pushNotice(HELP, 'faint')
      this.requestRender()
      return
    }
    const open = /^\/open(?:\s+(.*))?$/u.exec(text.trim())
    if (open !== null) {
      this.openUrl(open[1]?.trim() ?? '')
      return
    }
    const copy = /^\/copy(?:\s+(.*))?$/u.exec(text.trim())
    if (copy !== null) {
      this.copyUrl(copy[1]?.trim() ?? '')
      return
    }
    const feedback = /^\/feedback\s+(yes|no)$/u.exec(text.trim())
    if (feedback !== null) {
      this.runFeedback(feedback[1] === 'yes' ? 'yes' : 'no')
      return
    }
    const memory = /^\/memory\s+(list|clear)$/u.exec(text.trim())
    if (memory !== null) {
      this.runMemory(memory[1] === 'clear' ? 'clear' : 'list')
      return
    }
    this.editor.addToHistory(text)
    this.turnState = 'ready'
    this.errorNotified = false
    this.phase = 'thinking'
    this.turnStartedAt = Date.now()
    this.turnEndedAt = undefined
    this.turnTools = 0
    this.options.agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
    this.requestRender()
  }

  private runFeedback(verdict: 'yes' | 'no'): void {
    const outcome = this.options.ctx.taskMemory.feedback(this.options.agent.session, verdict)
    if (outcome.updated.length === 0) {
      this.pushNotice(outcome.skipped ?? '未写入记忆。', 'warning')
    } else {
      const items = outcome.updated
        .map(entry => `${entry.kind === 'source' ? '来源' : '工具'} ${entry.key}`)
        .join('、')
      this.pushNotice(`✅ 已记录本轮反馈为「${verdict === 'yes' ? '有帮助' : '没帮助'}」：${items}`, 'success')
    }
    this.requestRender()
  }

  private runMemory(action: 'list' | 'clear'): void {
    const memory = this.options.ctx.taskMemory
    if (action === 'clear') {
      const removed = memory.clear()
      this.pushNotice(`已清除 ${removed} 条任务经验记录。`, 'success')
    } else {
      const records = memory.records()
      if (records.length === 0) {
        this.pushNotice('暂无任务经验记录；对某轮结果使用 /feedback yes|no 即可积累。', 'faint')
      } else {
        this.pushNotice('任务经验记录（按最近更新排序）:', 'faint')
        for (const record of records.slice(0, 20)) {
          const label = record.kind === 'source' ? '来源' : '工具'
          const date = record.updatedAt.slice(0, 10)
          this.pushNotice(`${label} ${record.key}：是 ${record.yes} / 否 ${record.no}（更新 ${date}）`, 'faint')
        }
        if (records.length > 20) this.pushNotice(`… 其余 ${records.length - 20} 条略`, 'faint')
      }
    }
    this.requestRender()
  }

  private openUrl(argument: string): void {
    const target = resolveLinkTarget(argument, this.referencedUrls)
    if (target.kind === 'empty') {
      this.pushNotice('本轮没有可打开的链接', 'warning')
    } else if (target.kind === 'list') {
      this.pushNotice('本轮引用的链接:', 'faint')
      for (const [index, url] of this.referencedUrls.entries()) {
        this.pushNotice(`${index + 1}. ${url}`, 'faint')
      }
      this.pushNotice('使用 /open <序号> 在浏览器打开，/open last 打开最后一条', 'faint')
    } else if (target.kind === 'usage') {
      this.pushNotice(`用法: /open <1-${this.referencedUrls.length}> 或 /open last`, 'warning')
    } else {
      this.launchBrowser(target.url, () => {
        this.pushNotice(`已在浏览器打开 #${target.index}: ${target.url}`, 'success')
      })
    }
    this.requestRender()
  }

  private copyUrl(argument: string): void {
    const target = resolveLinkTarget(argument, this.referencedUrls)
    if (target.kind === 'empty') {
      this.pushNotice('本轮没有可复制的链接', 'warning')
    } else if (target.kind === 'list') {
      this.pushNotice('本轮引用的链接:', 'faint')
      for (const [index, url] of this.referencedUrls.entries()) {
        this.pushNotice(`${index + 1}. ${url}`, 'faint')
      }
      this.pushNotice('使用 /copy <序号> 复制链接，/copy last 复制最后一条', 'faint')
    } else if (target.kind === 'usage') {
      this.pushNotice(`用法: /copy <1-${this.referencedUrls.length}> 或 /copy last`, 'warning')
    } else {
      void this.copyLink(target.url, target.index)
    }
    this.requestRender()
  }

  private async copyLink(url: string, index: number): Promise<void> {
    if (!await copyToClipboard(url)) this.copyViaOsc52(url)
    this.editor.noteCopied(url)
    this.pushNotice(`✅ 已复制到剪贴板 #${index}，可直接去浏览器粘贴。`, 'success')
    this.requestRender()
  }

  private copyViaOsc52(text: string): void {
    this.terminal.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
  }

  private launchBrowser(url: string, onSuccess?: () => void): void {
    this.editor.noteCopied(url)
    void openInBrowser(url).then(() => {
      onSuccess?.()
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.pushNotice(`打开失败: ${message}`, 'error')
    }).finally(() => {
      this.requestRender()
    })
  }

  private statusBar(contentWidth: number): { left: string; right: string | undefined } {
    const agent = this.options.agent
    const current = agent.model.current()
    const model = current === undefined ? this.options.modelLabel : `${current.provider}/${current.model}`
    const pending = agent.inbox.nextTurn.length + agent.inbox.nextStep.length
    const word = this.statusWord()
    const running = agent.status === 'running'
    const tone = word === '错误' ? this.palette.error : running ? this.palette.accent : this.palette.faint
    const pendingText = pending > 0 ? this.palette.warning(`待处理 ${pending}`) : this.palette.faint('待处理 0')
    const elapsed = this.turnStartedAt === undefined
      ? 0
      : (this.turnEndedAt ?? Date.now()) - this.turnStartedAt
    const dot = this.palette.faint('·')
    const left = `${this.palette.secondary(`模型: ${model}`)} ${dot} ${this.palette.faint(`耗时: ${formatElapsed(elapsed)}`)} ${dot} ${this.palette.faint(`工具调用: ${this.turnTools}次`)} ${dot} ${tone(this.statusGlyph())} ${tone(word)} ${dot} ${pendingText}`
    const id = String(agent.session.id)
    const leftWidth = displayWidth(left)
    const right = [
      `${this.palette.faint('会话')} ${this.palette.muted(id)}`,
      `${this.palette.faint('会话')} ${this.palette.muted(shortSessionId(id, 16))}`,
      `${this.palette.faint('会话')} ${this.palette.muted(shortSessionId(id, 8))}`,
    ].find(candidate => leftWidth + displayWidth(candidate) + 1 <= contentWidth)
    return { left, right }
  }

  private statusWord(): string {
    if (this.options.agent.status === 'running') {
      if (this.runningTools > 0) return this.searching() ? 'Searching...' : '执行工具'
      return this.phase === 'responding' ? 'Responding...' : 'Thinking...'
    }
    if (this.turnState === 'error') return '错误'
    if (this.turnState === 'cancelled') return '已取消'
    return '就绪'
  }

  private statusGlyph(): string {
    if (this.options.agent.status === 'running') return SPINNER_FRAMES[this.spinnerFrame]!
    if (this.turnState === 'error') return '✗'
    return '○'
  }

  private searching(): boolean {
    for (const view of this.tools.values()) {
      if (view.state === 'running' && view.name.toLowerCase().includes('search')) return true
    }
    return false
  }

  private startSpinner(): void {
    if (this.spinnerTimer !== undefined) return
    this.spinnerTimer = setInterval(() => {
      this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length
      this.requestRender()
    }, SPINNER_INTERVAL_MS)
  }

  private stopSpinner(): void {
    if (this.spinnerTimer === undefined) return
    clearInterval(this.spinnerTimer)
    this.spinnerTimer = undefined
  }

  private requestRender(force = false): void {
    if (!this.closed) this.tui.requestRender(force)
  }

  /** Restore the terminal and dispose the owning process. */
  async shutdown(): Promise<void> {
    if (this.closed) return
    this.flushReveal()
    this.stopReveal()
    this.stopSpinner()
    this.closed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    this.tui.stop({ preserveScreen: true })
    await this.options.onExit()
  }
}

/** Opening splash: figlet wordmark on the left, boxed pixel mascot on the right. */
export class BannerView implements Component {
  private readonly logo: string[]
  private readonly mascot: string[]

  constructor(private readonly palette: Palette) {
    const logo = figlet.textSync('DSH', { font: BANNER_FONT }).split('\n')
    while (logo.length > 0 && logo.at(-1)?.trim() === '') logo.pop()
    this.logo = logo

    const dog = this.palette.enabled ? chalk.white(MASCOT) : MASCOT
    const dogWidth = Math.max(...dog.split('\n').map(line => displayWidth(line)))
    const card = boxen(dog, {
      width: dogWidth + 4,
      padding: { top: 0, bottom: 0, left: 1, right: 1 },
      borderStyle: 'round',
      ...(this.palette.enabled ? { borderColor: 'gray' as const } : {}),
    })
    this.mascot = card.split('\n').filter(line => line.length > 0)
  }

  invalidate(): void {}

  render(width: number): string[] {
    const paddingX = Math.min(2, Math.max(0, Math.floor((width - 1) / 2)))
    const contentWidth = Math.max(1, width - paddingX * 2)
    const padding = ' '.repeat(paddingX)
    const logoWidth = Math.max(...this.logo.map(line => displayWidth(line)))
    const mascotWidth = Math.max(...this.mascot.map(line => displayWidth(line)))

    const lines: string[] = ['']
    if (logoWidth + BANNER_GAP + mascotWidth <= contentWidth) {
      const height = Math.max(this.logo.length, this.mascot.length)
      const logoTop = Math.floor((height - this.logo.length) / 2)
      const mascotTop = Math.floor((height - this.mascot.length) / 2)
      for (let row = 0; row < height; row++) {
        const logoLine = this.logo[row - logoTop]
        const mascotLine = this.mascot[row - mascotTop] ?? ''
        const left = logoLine === undefined
          ? ' '.repeat(logoWidth)
          : `${this.palette.logo(logoLine, row - logoTop, this.logo.length)}${' '.repeat(logoWidth - displayWidth(logoLine))}`
        lines.push(`${left}${' '.repeat(BANNER_GAP)}${mascotLine}`.trimEnd())
      }
    } else if (logoWidth <= contentWidth && mascotWidth <= contentWidth) {
      lines.push(...this.logo.map((line, index) => this.palette.logo(line, index, this.logo.length)), '', ...this.mascot)
    } else {
      lines.push(this.palette.logo('DSH', 0, 1))
    }
    lines.push('', this.palette.secondary('agent-harness'), this.palette.muted(HINTS))

    return lines.map(line => `${padding}${truncateToWidth(line, contentWidth, '…', true)}${padding}`)
  }
}

/** pi-tui editor rendered as a rounded, bottom-anchored input box. */
class Composer extends Editor {
  /** Most recent text copied through the app; a matching paste is a terminal
   *  copy-paste echo (e.g. VSCode right-click), not something to send. */
  private lastCopied: string | undefined

  constructor(tui: TUI, theme: EditorTheme, private readonly palette: Palette) {
    super(tui, theme, { paddingX: 1 })
  }

  noteCopied(text: string): void {
    this.lastCopied = text
  }

  override handleInput(data: string): void {
    if (this.lastCopied !== undefined && data.includes('\u001b[200~')) {
      const unwrapped = data.replaceAll('\u001b[200~', '').replaceAll('\u001b[201~', '')
      if (unwrapped === this.lastCopied) return
    }
    super.handleInput(data)
  }

  override render(width: number): string[] {
    if (width < 8) return super.render(width)
    const inner = super.render(width - 5)
    const content = inner.slice(1, -1).map((line, index) => {
      const prompt = index === 0 ? this.palette.muted('>') : ' '
      return `${this.palette.faint('│')} ${prompt}${this.palette.user(line)} ${this.palette.faint('│')}`
    })
    const border = (left: string, right: string): string =>
      this.palette.faint(`${left}${'─'.repeat(Math.max(0, width - 2))}${right}`)
    return ['', border('╭', '╮'), ...content, border('╰', '╯')]
  }
}

/** User message row with a `>` prompt and a hanging indent. */
class UserView implements Component {
  constructor(
    private readonly text: string,
    private readonly palette: Palette,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const contentWidth = Math.max(1, width - 4)
    const lines = wrapText(this.text, contentWidth, '> ', '  ')
    const row = (line: string): string => {
      const padded = truncateToWidth(line, contentWidth, '…', true)
      return `  ${this.palette.muted(padded.slice(0, 2))}${this.palette.user(padded.slice(2))}  `
    }
    return [row(''), ...lines.map(line => row(line)), row('')]
  }
}

/** A fixed-width single-line row with optional horizontal padding. */
class LineView implements Component {
  constructor(
    private readonly paddingX: number,
    private readonly line: (width: number) => string,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)))
    const contentWidth = Math.max(1, width - paddingX * 2)
    const padding = ' '.repeat(paddingX)
    return [`${padding}${truncateToWidth(this.line(width), contentWidth, '…', true)}${padding}`]
  }
}

/** Left/right-aligned status bar; the session id drops out before the state text is cut. */
class StatusBar implements Component {
  constructor(
    private readonly paddingX: number,
    private readonly build: (contentWidth: number) => { left: string; right: string | undefined },
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)))
    const contentWidth = Math.max(1, width - paddingX * 2)
    const padding = ' '.repeat(paddingX)
    const { left, right } = this.build(contentWidth)
    const leftWidth = displayWidth(left)
    const rightWidth = right === undefined ? 0 : displayWidth(right)
    if (right !== undefined && leftWidth + rightWidth < contentWidth) {
      return [`${padding}${left}${' '.repeat(contentWidth - leftWidth - rightWidth)}${right}${padding}`]
    }
    return [`${padding}${truncateToWidth(left, contentWidth, '…', true)}${padding}`]
  }
}

/** Faint rule separating one conversation turn from the next. */
class Divider implements Component {
  constructor(private readonly palette: Palette) {}

  invalidate(): void {}

  render(width: number): string[] {
    const paddingX = Math.min(2, Math.max(0, Math.floor((width - 1) / 2)))
    const contentWidth = Math.max(1, width - paddingX * 2)
    const padding = ' '.repeat(paddingX)
    return [`${padding}${this.palette.faint('─'.repeat(contentWidth))}${padding}`]
  }
}

/** Two-line tool trajectory: formatted call + compact result summary. */
export class ToolView implements Component {
  state: 'running' | 'done' | 'error' = 'running'
  private endedAt: number | undefined
  private error: string | undefined
  private chars = 0

  constructor(
    private readonly call: { name: string; step: number; args: string; startedAt: number },
    private readonly palette: Palette,
  ) {}

  get name(): string {
    return this.call.name
  }

  finish(state: 'done' | 'error', endedAt: number, error: string | undefined, chars: number): void {
    this.state = state
    this.endedAt = endedAt
    this.error = error
    this.chars = chars
  }

  invalidate(): void {}

  render(width: number): string[] {
    const paddingX = 2
    const contentWidth = Math.max(1, width - paddingX * 2)
    const padding = ' '.repeat(paddingX)
    const cell = (text: string): string => `${padding}${truncateToWidth(text, contentWidth, '…', true)}${padding}`
    const { name, step, args, startedAt } = this.call
    const callLine = cell(
      `${this.palette.accent('├─ ⚙')} ${this.palette.accent(`[Step ${step}]`)} ${this.palette.secondary('调用')} ${this.palette.text(formatToolCall(name, args))}`,
    )
    if (this.state === 'running') return [callLine]

    const duration = formatDuration((this.endedAt ?? Date.now()) - startedAt)
    const failed = this.state === 'error'
    const icon = failed ? this.palette.error('✗') : this.palette.success('✅')
    const label = failed ? '失败' : `返回 ${this.chars} 字`
    const lines = [
      callLine,
      cell(`${this.palette.faint('└─')} ${icon} ${failed ? this.palette.error(label) : this.palette.secondary(label)} ${this.palette.faint(`· ${duration}`)}`),
    ]
    if (this.error !== undefined) {
      const first = this.error.split('\n').find(line => line.length > 0) ?? '工具执行失败'
      lines.push(cell(`   ${this.palette.secondary(truncateToWidth(first, Math.max(1, contentWidth - 3), '…', true))}`))
    }
    return lines
  }
}

/**
 * Visible reasoning budget, in characters. Reasoning models can emit thousands
 * of characters per step; the block is a live progress cue, not the transcript,
 * so keep a readable preview and report how much was left out.
 */
export const REASONING_PREVIEW_CHARS = 320

/** Streaming reasoning kept on screen, rendered dim above the answer. */
export class ReasoningView implements Component {
  private text = ''
  private hidden = 0
  private streaming = true
  private endedAt: number | undefined
  private readonly startedAt = Date.now()

  constructor(
    private readonly palette: Palette,
    private readonly timed = true,
  ) {}

  push(delta: string): void {
    const room = Math.max(0, REASONING_PREVIEW_CHARS - this.text.length)
    if (delta.length <= room) {
      this.text += delta
      return
    }
    this.text += delta.slice(0, room)
    this.hidden += delta.length - room
  }

  finish(): void {
    if (!this.streaming) return
    this.streaming = false
    this.endedAt = Date.now()
  }

  get empty(): boolean {
    return stripToolPayloads(this.text).trim().length === 0
  }

  invalidate(): void {}

  render(width: number): string[] {
    const paddingX = 2
    const contentWidth = Math.max(1, width - paddingX * 2)
    const padding = ' '.repeat(paddingX)
    const cell = (text: string): string => `${padding}${truncateToWidth(text, contentWidth, '…', true)}${padding}`
    const header = cell(
      `${this.palette.muted('├─ 🤔 [思考]')}${this.duration()}`,
    )
    const bodyWidth = Math.max(1, contentWidth - 4)
    const body = wrapText(stripToolPayloads(this.text).trim(), bodyWidth)
    const lines = body.map(line => cell(`  ${this.palette.faint(`│ ${line}`)}`))
    if (this.streaming && body.length > 0) {
      lines[body.length - 1] = cell(`  ${this.palette.faint(`│ ${body.at(-1)}`)}${this.palette.accent('▍')}`)
    }
    if (this.hidden > 0) {
      lines.push(cell(`  ${this.palette.faint(`│ … 已省略 ${this.hidden} 字`)}`))
    }
    return [header, ...lines]
  }

  private duration(): string {
    if (!this.timed || this.endedAt === undefined) return ''
    return this.palette.faint(` · ${formatDuration(this.endedAt - this.startedAt)}`)
  }
}

/** Markdown answer with a hanging `●` bullet and a streaming cursor. */
class AssistantView implements Component {
  private text = ''
  private streaming = true
  private readonly markdown: Markdown

  constructor(private readonly palette: Palette) {
    this.markdown = new Markdown('', 0, 0, createMarkdownTheme(palette), {
      color: value => palette.answer(value),
    }, getCapabilities().hyperlinks ? { transform: withVisibleLinkUrls } : undefined)
    this.sync()
  }

  push(delta: string): void {
    this.text += delta
    this.sync()
  }

  finish(): void {
    this.streaming = false
    this.sync()
  }

  get empty(): boolean {
    return stripToolPayloads(this.text).trim().length === 0
  }

  invalidate(): void {
    this.markdown.invalidate()
  }

  render(width: number): string[] {
    const lines = this.markdown.render(Math.max(1, width - 4))
    return lines.map((line, index) => `${index === 0 ? `  ${this.palette.muted('●')} ` : '    '}${line}`)
  }

  private sync(): void {
    const cursor = this.streaming ? this.palette.accent('▍') : ''
    this.markdown.setText(`${stripToolPayloads(this.text)}${cursor}`)
  }
}

function shortSessionId(id: string, length: number): string {
  const characters = [...id]
  return characters.length <= length ? id : `${characters.slice(0, length).join('')}…`
}

function textOf(message: AssistantMessage): string {
  return message.content
    .map(block => block.type === 'text' ? block.text : '')
    .filter(text => text.length > 0)
    .join('\n')
}

function reasoningOf(message: AssistantMessage): string {
  return message.content
    .map(block => block.type === 'reasoning' ? block.text : '')
    .filter(text => text.length > 0)
    .join('\n')
}

function resultErrorText(content: readonly { type: string; text?: string }[]): string {
  const text = content
    .map(block => block.type === 'text' ? block.text ?? '' : '')
    .join('\n')
    .split('\n')
    .find(line => line.length > 0) ?? '工具执行失败'
  return text.replace(/^Error:\s*/, '')
}
