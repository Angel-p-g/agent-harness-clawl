/** Full-screen ANSI transcript UI for one live agent. @module */
import type { Agent, AssistantStreamFrame } from '@dsh-mini/agent'
import { createUserMessage } from '@dsh-mini/llm'
import type { SessionEvent } from '@dsh-mini/session'
import readline from 'node:readline'
import { compactJson, displayWidth, formatDuration, padTo, truncate, wrapText } from './format.ts'
import type { Palette } from './theme.ts'

/** Construction options for {@link Tui}. */
export interface TuiOptions {
  ctx: import('@dsh-mini/cordis').Context
  agent: Agent
  palette: Palette
  /** `provider/model` label used before the agent reports a selection. */
  modelLabel: string
  /** Called once after the terminal is restored. */
  onExit: () => Promise<void>
}

type Entry =
  | { kind: 'banner' }
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; streaming: boolean }
  | { kind: 'tool'; callId: string; name: string; args: string; startedAt: number; state: 'running' | 'done' | 'error'; endedAt?: number; error?: string }
  | { kind: 'notice'; text: string; tone: 'faint' | 'error' }

type TurnState = 'ready' | 'cancelled' | 'error'

const WORDMARK = [
  'DDDD   SSSS  H   H',
  'D   D  S     H   H',
  'D   D   SSS  HHHHH',
  'D   D      S H   H',
  'DDDD   SSSS  H   H',
]

const MAX_COMPOSER_LINES = 6

/** One interactive TUI instance. */
export class Tui {
  private readonly palette: Palette
  private readonly entries: Entry[] = [{ kind: 'banner' }]
  private assistant: Extract<Entry, { kind: 'assistant' }> | undefined
  private turnState: TurnState = 'ready'
  private errorNotified = false
  private scroll = 0
  private closed = false
  private renderTimer: NodeJS.Timeout | undefined
  private readonly disposers: Array<() => void> = []

  private readonly buffer: string[] = []
  private cursor = 0
  private readonly history: string[] = []
  private historyIndex = 0
  private readonly segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

  constructor(private readonly options: TuiOptions) {
    this.palette = options.palette
  }

  /** Enter the alternate screen, subscribe to the agent, and start reading keys. */
  start(): void {
    const { ctx, agent } = this.options
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J')
    readline.emitKeypressEvents(process.stdin)
    if (process.stdin.isTTY) process.stdin.setRawMode(true)
    process.stdin.setEncoding('utf8')
    process.stdin.resume()
    const onKey = (sequence: string | undefined, key: readline.Key): void => this.onKey(sequence, key)
    process.stdin.on('keypress', onKey)
    process.stdout.on('resize', this.onResize)
    this.disposers.push(
      () => process.stdin.off('keypress', onKey),
      () => process.stdout.off('resize', this.onResize),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session) this.onSession(event)
      }),
      ctx.on('agent/assistant-stream', (payload) => {
        if (payload.agent === agent) this.onFrame(payload.frame)
      }),
      ctx.on('agent/status', (payload) => {
        if (payload.agent === agent) this.requestRender()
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
    this.requestRender(0)
  }

  private readonly onResize = (): void => this.requestRender()

  private onSession(event: SessionEvent): void {
    switch (event.type) {
      case 'user/message': {
        if (event.data.source.kind !== 'user') break
        const text = event.data.content
          .filter(block => block.type === 'text')
          .map(block => block.type === 'text' ? block.text : '')
          .join('\n')
        if (text.length > 0) this.entries.push({ kind: 'user', text })
        break
      }
      case 'tool/call': {
        this.entries.push({
          kind: 'tool',
          callId: String(event.data.callId),
          name: event.data.name,
          args: compactJson(event.data.arguments),
          startedAt: event.time,
          state: 'running',
        })
        break
      }
      case 'tool/result': {
        const callId = String(event.data.message.toolCallId)
        const entry = this.entries.findLast(
          item => item.kind === 'tool' && item.callId === callId && item.state === 'running',
        )
        if (entry?.kind === 'tool') {
          entry.state = event.data.message.isError === true ? 'error' : 'done'
          entry.endedAt = event.time
          if (entry.state === 'error') entry.error = resultErrorText(event.data.message.content)
          if (this.entries.at(-1) === entry) this.entries.push({ kind: 'notice', text: '', tone: 'faint' })
        }
        break
      }
      case 'turn/end': {
        const reason = event.data.reason
        if (reason.kind === 'completed') {
          this.turnState = 'ready'
          this.pushNotice('本轮完成', 'faint')
        } else if (reason.kind === 'aborted') {
          this.turnState = 'cancelled'
          this.pushNotice('已取消', 'faint')
        } else if (reason.kind === 'error') {
          this.turnState = 'error'
          if (!this.errorNotified) this.pushNotice('本轮失败', 'error')
        } else if (reason.kind === 'max-tokens') {
          this.turnState = 'error'
          this.pushNotice('达到输出上限', 'error')
        } else if (reason.kind === 'blocked') {
          this.turnState = 'cancelled'
          this.pushNotice('本轮已停止', 'faint')
        }
        this.assistant = undefined
        break
      }
      default:
        return
    }
    this.requestRender()
  }

  private onFrame(frame: AssistantStreamFrame): void {
    if (frame.type === 'start') {
      const entry: Extract<Entry, { kind: 'assistant' }> = { kind: 'assistant', text: '', streaming: true }
      this.assistant = entry
      this.entries.push(entry)
      this.scroll = 0
    } else if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (chunk.type === 'text-delta' && this.assistant !== undefined) {
        this.assistant.text += chunk.text
      }
    } else if (frame.type === 'end') {
      if (this.assistant !== undefined) {
        this.assistant.streaming = false
        if (this.assistant.text.length === 0) {
          const index = this.entries.indexOf(this.assistant)
          if (index >= 0) this.entries.splice(index, 1)
        }
        this.assistant = undefined
      }
    }
    this.requestRender(32)
  }

  private pushNotice(text: string, tone: 'faint' | 'error'): void {
    if (text.length === 0) return
    this.entries.push({ kind: 'notice', text, tone })
  }

  private onKey(sequence: string | undefined, key: readline.Key): void {
    if (this.closed) return
    if (key.ctrl && key.name === 'c') {
      if (this.options.agent.status === 'running') {
        this.options.agent.cancel({ kind: 'user' })
        this.turnState = 'cancelled'
        this.requestRender()
      } else {
        void this.shutdown()
      }
      return
    }
    if (key.ctrl && key.name === 'd') {
      if (this.buffer.length === 0) void this.shutdown()
      return
    }
    if (key.name === 'escape') {
      if (this.options.agent.status === 'running') {
        this.options.agent.cancel({ kind: 'user' })
        this.turnState = 'cancelled'
      }
      this.requestRender()
      return
    }
    if (key.name === 'pageup') {
      this.scroll = Math.min(this.maxScroll(), this.scroll + this.pageSize())
      this.requestRender()
      return
    }
    if (key.name === 'pagedown') {
      this.scroll = Math.max(0, this.scroll - this.pageSize())
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'j') {
      this.insert('\n')
      return
    }
    if (key.name === 'return' || key.name === 'enter') {
      this.submit()
      return
    }
    if (key.name === 'backspace') {
      if (this.cursor > 0) {
        this.buffer.splice(this.cursor - 1, 1)
        this.cursor--
        this.historyIndex = this.history.length
        this.requestRender()
      }
      return
    }
    if (key.name === 'delete') {
      if (this.cursor < this.buffer.length) this.buffer.splice(this.cursor, 1)
      this.requestRender()
      return
    }
    if (key.name === 'left') {
      this.cursor = Math.max(0, this.cursor - 1)
      this.requestRender()
      return
    }
    if (key.name === 'right') {
      this.cursor = Math.min(this.buffer.length, this.cursor + 1)
      this.requestRender()
      return
    }
    if (key.name === 'home') {
      this.cursor = 0
      this.requestRender()
      return
    }
    if (key.name === 'end') {
      this.cursor = this.buffer.length
      this.requestRender()
      return
    }
    if (key.name === 'up') {
      this.historyIndex = Math.max(0, this.historyIndex - 1)
      this.replaceInput(this.history[this.historyIndex] ?? '')
      return
    }
    if (key.name === 'down') {
      this.historyIndex = Math.min(this.history.length, this.historyIndex + 1)
      this.replaceInput(this.history[this.historyIndex] ?? '')
      return
    }
    if (key.ctrl || key.meta) return
    if (sequence !== undefined && sequence.length > 0) this.insert(sequence)
  }

  private insert(value: string): void {
    const graphemes = Array.from(this.segmenter.segment(value), part => part.segment)
    this.buffer.splice(this.cursor, 0, ...graphemes)
    this.cursor += graphemes.length
    this.requestRender()
  }

  private replaceInput(value: string): void {
    this.buffer.length = 0
    this.buffer.push(...this.graphemes(value))
    this.cursor = this.buffer.length
    this.requestRender()
  }

  private graphemes(value: string): string[] {
    return Array.from(this.segmenter.segment(value), part => part.segment)
  }

  private submit(): void {
    const text = this.buffer.join('').trim()
    if (text.length === 0) return
    this.buffer.length = 0
    this.cursor = 0
    this.scroll = 0
    if (text === '/exit' || text === '/quit') {
      void this.shutdown()
      return
    }
    if (text === '/help') {
      this.pushNotice('/help 帮助 · Esc 取消 · Ctrl+C 取消或退出 · PgUp/PgDn 滚动 · /exit 退出', 'faint')
      this.requestRender()
      return
    }
    this.history.unshift(text)
    this.history.length = Math.min(this.history.length, 100)
    this.historyIndex = this.history.length
    this.turnState = 'ready'
    this.errorNotified = false
    this.options.agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
    this.requestRender()
  }

  private requestRender(delay = 16): void {
    if (this.renderTimer !== undefined) return
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined
      this.render()
    }, delay)
    this.renderTimer.unref?.()
  }

  private render(): void {
    if (this.closed || !process.stdout.isTTY) return
    const cols = Math.max(20, process.stdout.columns || 80)
    const rows = Math.max(8, process.stdout.rows || 24)
    const left = '  '
    const width = Math.min(120, Math.max(20, cols - 4))

    const composer = this.composerLines(width)
    const bottomHeight = composer.display.length + 3
    const height = Math.max(1, rows - bottomHeight)
    const transcript = this.transcriptLines(width)
    const maxScroll = Math.max(0, transcript.length - height)
    this.scroll = Math.min(this.scroll, maxScroll)
    const start = Math.max(0, transcript.length - height - this.scroll)
    const visible = transcript.slice(start, start + height)
    while (visible.length < height) visible.push('')

    const frame: string[] = []
    for (const line of visible) frame.push(`${left}${line}\x1b[0m\x1b[K`)
    for (const line of composer.display) frame.push(`${line}\x1b[0m\x1b[K`)
    frame.push(`${this.palette.accent('─'.repeat(cols))}\x1b[K`)
    frame.push(`${this.statusLine(width)}\x1b[0m\x1b[K`)
    frame.push(`${this.palette.faint(`› 会话: ${this.options.agent.session.id}`)}\x1b[0m\x1b[K`)

    let out = '\x1b[?2026h\x1b[H'
    out += frame.join('\r\n')
    out += '\x1b[?2026l'

    const cursor = composer.cursor
    if (cursor !== undefined) {
      const row = height + cursor.line + 1
      const col = Math.min(cols, cursor.column + 1)
      out += `\x1b[?25h\x1b[${row};${col}H`
    } else {
      out += '\x1b[?25l'
    }
    process.stdout.write(out)
  }

  private statusLine(width: number): string {
    const agent = this.options.agent
    const current = agent.model.current()
    const model = current === undefined ? this.options.modelLabel : `${current.provider}/${current.model}`
    const pending = agent.inbox.nextTurn.length + agent.inbox.nextStep.length
    const word = this.statusWord()
    const running = agent.status === 'running'
    const tail = this.palette.faint(` · 待处理 ${pending}`)
    const modelText = this.palette.faint(model)
    const separator = this.palette.faint(' · ')
    let state: string
    if (word === '错误') state = this.palette.error(word)
    else if (running || word === '思考中' || word === '执行工具') state = this.palette.accent(word)
    else state = this.palette.faint(word)
    return truncate(`${modelText}${separator}${state}${tail}`, width)
  }

  private statusWord(): string {
    if (this.options.agent.status === 'running') {
      if (this.entries.some(entry => entry.kind === 'tool' && entry.state === 'running')) return '执行工具'
      return '思考中'
    }
    if (this.turnState === 'error') return '错误'
    if (this.turnState === 'cancelled') return '已取消'
    return '就绪'
  }

  private composerLines(width: number): { display: string[]; cursor?: { line: number; column: number } } {
    const text = this.buffer.join('')
    const lines = wrapText(text.length === 0 ? '' : text, width, '> ', '  ')
    if (lines.length === 0) lines.push('> ')
    const hidden = Math.max(0, lines.length - MAX_COMPOSER_LINES)
    const display = lines.slice(hidden).map(line => this.palette.input(padTo(line, process.stdout.columns || width)))
    // Cursor position re-wraps the text before the caret with the same prefixes.
    const before = this.buffer.slice(0, this.cursor).join('')
    const beforeLines = wrapText(before, width, '> ', '  ')
    const line = beforeLines.length - 1 - hidden
    if (line < 0) return { display }
    return {
      display,
      cursor: { line, column: displayWidth(beforeLines.at(-1) ?? '') },
    }
  }

  private transcriptLines(width: number): string[] {
    const lines: string[] = []
    const push = (next: readonly string[], spaceAfter = true): void => {
      lines.push(...next)
      if (spaceAfter) lines.push('')
    }
    const lastBlank = (): void => {
      while (lines.length > 0 && lines.at(-1) === '') lines.pop()
    }
    for (const entry of this.entries) {
      switch (entry.kind) {
        case 'banner':
          push([...WORDMARK.map(line => this.palette.text(line)), '', this.palette.secondary('agent-harness'),
            this.palette.muted('/help 帮助 · Esc 取消 · Ctrl+C 取消或退出')])
          break
        case 'user': {
          lastBlank()
          const bandWidth = (process.stdout.columns || width) - 2
          const wrapped = wrapText(entry.text, bandWidth - 4, '> ', '  ')
          for (const line of wrapped) {
            lines.push(this.palette.band(padTo(`  ${line}`, bandWidth)))
          }
          lines.push('')
          break
        }
        case 'assistant': {
          const rendered = this.assistantLines(entry.text, width)
          if (entry.streaming && rendered.length > 0) rendered[rendered.length - 1] += this.palette.accent('▍')
          lastBlank()
          if (lines.length > 0) lines.push('')
          push(rendered)
          break
        }
        case 'tool': {
          lastBlank()
          const name = this.palette.muted(entry.name)
          const args = truncate(entry.args, Math.max(4, width - displayWidth(entry.name) - 6))
          if (entry.state === 'running') {
            lines.push(`${this.palette.accent('●')} ${this.palette.accent(entry.name)} ${this.palette.secondary(args)}`)
          } else {
            const icon = entry.state === 'error' ? this.palette.error('✗') : this.palette.muted('→')
            const duration = formatDuration((entry.endedAt ?? Date.now()) - entry.startedAt)
            const failure = entry.state === 'error' ? ` · ${this.palette.error('失败')}` : ''
            lines.push(`${icon} ${name}${failure} ${this.palette.faint(`· ${duration}`)}`)
            if (entry.error !== undefined) {
              lines.push(...wrapText(entry.error, width - 2, '  ', '  ')
                .slice(0, 2)
                .map(line => this.palette.secondary(line)))
            }
          }
          break
        }
        case 'notice':
          if (entry.text.length === 0) {
            lastBlank()
            break
          }
          push([this.palette[entry.tone](entry.text)])
          break
      }
    }
    lastBlank()
    return lines
  }

  /** Minimal Markdown: fences become surface bands; headings and bullets stay plain. */
  private assistantLines(text: string, width: number): string[] {
    const lines: string[] = []
    let fence = false
    let first = true
    for (const raw of text.split('\n')) {
      if (raw.startsWith('```')) {
        fence = !fence
        continue
      }
      if (fence) {
        for (const line of wrapText(raw, width - 4, '  ', '  ')) {
          const bandWidth = (process.stdout.columns || width) - 2
          lines.push(this.palette.input(padTo(`  ${line}`, bandWidth)))
        }
        continue
      }
      const prefix = first ? '● ' : '  '
      const heading = raw.replace(/^#{1,6}\s+/, '')
      first = false
      for (const line of wrapText(heading, width, prefix, '  ')) {
        lines.push(this.palette.text(line))
      }
    }
    return lines
  }

  private maxScroll(): number {
    const cols = Math.max(20, process.stdout.columns || 80)
    const rows = Math.max(8, process.stdout.rows || 24)
    const width = Math.min(120, Math.max(20, cols - 4))
    const height = Math.max(1, rows - this.composerLines(width).display.length - 3)
    return Math.max(0, this.transcriptLines(width).length - height)
  }

  private pageSize(): number {
    const rows = Math.max(8, process.stdout.rows || 24)
    return Math.max(1, Math.floor(rows / 2))
  }

  /** Restore the terminal and dispose the owning process. */
  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.renderTimer !== undefined) clearTimeout(this.renderTimer)
    for (const dispose of this.disposers.splice(0)) dispose()
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l')
    await this.options.onExit()
  }
}

function resultErrorText(content: readonly { type: string; text?: string }[]): string {
  const text = content
    .map(block => block.type === 'text' ? block.text ?? '' : '')
    .join('\n')
    .split('\n')
    .find(line => line.length > 0) ?? '工具执行失败'
  return text.replace(/^Error:\s*/, '')
}
