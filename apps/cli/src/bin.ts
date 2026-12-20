#!/usr/bin/env node
/** Executable entry point: dispatch bench mode or run the ordinary CLI. @module */
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import type { SessionId } from '@dsh-mini/session'
import type { SessionEvent } from '@dsh-mini/session'
import type { SessionPersistence } from '@dsh-mini/session-persistence'
import type { AssistantMessage } from '@dsh-mini/llm'
import type { CliOptions } from './args.ts'

const require = createRequire(import.meta.url)
const { version } = require('../package.json') as { version: string }

interface ModelSelection {
  provider: string
  model: string
}

function selectModel(options: CliOptions): ModelSelection {
  let provider = options.provider
  let model = options.model
  if (provider === undefined && model !== undefined && model.includes('/')) {
    const [head, ...rest] = model.split('/')
    provider = head
    model = rest.join('/')
  }
  provider ??= process.env.ZHIPU_API_KEY !== undefined
    ? 'zhipu'
    : process.env.ARK_API_KEY !== undefined && process.env.DEEPSEEK_API_KEY === undefined
      ? 'seed'
      : process.env.OPENAI_API_KEY !== undefined
        ? 'openai-responses'
        : 'deepseek'
  model ??= provider === 'zhipu'
    ? 'glm-z1-flash'
    : provider === 'seed'
      ? 'doubao-seed-1-6-250615'
      : provider === 'openai-responses' || provider === 'openai'
        ? 'gpt-5.1'
        : 'deepseek-flash'
  return { provider, model }
}

/**
 * Record process lifecycle and heartbeat lines to DSH_DIAG_FILE in bench mode
 * so a runner-side kill leaves a timestamped trail next to the web events.
 */
function installBenchDiagnostics(): void {
  const file = process.env.DSH_DIAG_FILE
  if (file === undefined || file.length === 0) return
  const keyIndex = process.argv.indexOf('--key')
  const key = keyIndex >= 0 ? process.argv[keyIndex + 1] ?? '' : ''
  const redact = (text: string): string => key.length === 0 ? text : text.split(key).join('***')
  const record = (event: string, extra: Record<string, unknown> = {}): void => {
    try {
      appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), event, ...extra })}\n`)
    } catch {
      // Diagnostics must never break the run.
    }
  }
  record('proc-start', { pid: process.pid })
  setInterval(() => record('proc-alive'), 2_000).unref()
  process.on('exit', (code) => record('proc-exit', { code }))
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      record('proc-signal', { signal })
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    })
  }
  const fatal = (event: string) => (error: unknown): void => {
    const message = redact(error instanceof Error ? error.message : String(error))
    record(event, {
      name: error instanceof Error ? error.name : 'Error',
      message,
      stack: redact(error instanceof Error ? error.stack ?? '' : ''),
    })
    process.stderr.write(`dsh-mini: ${message}\n`)
    process.exit(1)
  }
  process.on('uncaughtException', fatal('proc-uncaught'))
  process.on('unhandledRejection', fatal('proc-unhandled-rejection'))
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--baseurl') && argv.includes('--key') && argv.includes('prompt')) {
    // Load the bench entry and its attachments/heartbeat path only for runner
    // invocations; ordinary CLI startup must not pay for TUI or markdown deps.
    const { parseBenchArgs, runBench } = await import('./bench.ts')
    const bench = parseBenchArgs(argv)
    if (bench !== undefined) {
      installBenchDiagnostics()
      const code = await runBench(bench)
      // A soft-timed-out vision request can stay in flight without keeping the
      // task alive; flush the result block before forcing the event loop closed.
      await new Promise<void>((resolve) => { process.stdout.write('', () => resolve()) })
      process.exit(code)
    }
  }
  const [{ USAGE, parseArgs }, { loadDotEnv }] = await Promise.all([
    import('./args.ts'),
    import('./env.ts'),
  ])
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(USAGE)
    return
  }
  if (options.version) {
    process.stdout.write(`dsh-mini ${version}\n`)
    return
  }
  if (options.cwd !== undefined) process.chdir(path.resolve(options.cwd))
  await loadDotEnv()

  if (options.dumpConfig) {
    const { composeEntries, formatEntries } = await import('./boot.ts')
    const entries = await composeEntries({ profile: options.profile, patches: options.patches })
    process.stdout.write(`${formatEntries(entries)}\n`)
    return
  }

  const [{ bootProfile }, { SessionId }, { createUserMessage }] = await Promise.all([
    import('./boot.ts'),
    import('@dsh-mini/session'),
    import('@dsh-mini/llm'),
  ])
  const { ctx } = await bootProfile({ profile: options.profile, patches: options.patches })
  const persistence = ctx.get('sessionPersistence')
  if (options.listSessions) {
    if (persistence === undefined) throw new Error('session persistence is not configured')
    const sessions = await persistence.list()
    if (sessions.length === 0) process.stdout.write('no stored sessions\n')
    for (const session of [...sessions].sort((a, b) => b.header.createdAt - a.header.createdAt)) {
      const created = new Date(session.header.createdAt).toISOString()
      const events = session.eventCount === undefined ? '?' : String(session.eventCount)
      const cwd = session.header.cwd ?? '-'
      process.stdout.write(`${session.header.id}\t${created}\t${events} events\t${cwd}\n`)
    }
    await ctx.fiber.dispose()
    return
  }

  const selection = selectModel(options)
  const label = `${selection.provider}/${selection.model}`
  const agentOptions = { provider: selection.provider, model: selection.model }
  const resumeId = options.continue ? await latestSessionId(persistence) : options.resume
  let history: readonly SessionEvent[] | undefined
  if (resumeId !== undefined && persistence !== undefined && options.once === undefined) {
    history = await readHistory(persistence, SessionId(resumeId))
  }
  const handle = resumeId === undefined
    ? await ctx.agents.create({
      sessionId: SessionId(`dsh-${randomUUID()}`),
      agentOptions,
      meta: { cwd: process.cwd() },
    })
    : await ctx.agents.resume({
      resumeSessionId: SessionId(resumeId),
      agentOptions,
    })

  if (options.once !== undefined) {
    const [{ default: chalk }, { Marked }, { markedTerminal }, { default: ora }, { splitThink }] = await Promise.all([
      import('chalk'),
      import('marked'),
      import('marked-terminal'),
      import('ora'),
      import('./present.ts'),
    ])
    const onceMarkdown = new Marked()
    onceMarkdown.use(markedTerminal({
      text: chalk.green,
      paragraph: chalk.green,
      heading: chalk.green.bold,
      firstHeading: chalk.green.bold,
      strong: chalk.green.bold,
      em: chalk.green.italic,
      listitem: chalk.green,
      codespan: chalk.cyan,
      code: chalk.green,
      link: chalk.cyan,
      href: chalk.gray.underline,
      blockquote: chalk.gray,
      hr: chalk.gray,
      emoji: false,
      reflowText: process.stdout.isTTY,
      width: process.stdout.columns ?? 80,
    }))
    const renderOnceReply = (text: string): string => {
      if (!process.stdout.isTTY) return text
      return onceMarkdown.parse(text, { async: false }) as string
    }
    const createOnceSpinner = () => process.stderr.isTTY
      ? ora({ text: 'Thinking...', stream: process.stderr }).start()
      : undefined
    const replies: string[] = []
    const spinner = createOnceSpinner()
    let failure: unknown
    let filtered: string | undefined
    const off = ctx.on('session/event', (session, event) => {
      if (session !== handle.agent.session) return
      if (event.type === 'assistant/message') {
        replies.push(splitThink(textOf(event.data.message)).text)
        return
      }
      if (event.type === 'turn/end') {
        if (event.data.reason.kind === 'content-filter') filtered = event.data.reason.failure.message
        return
      }
      if (spinner === undefined) return
      if (event.type === 'tool/call') {
        spinner.text = /search/i.test(event.data.name) ? 'Searching...' : `${event.data.name}...`
      } else if (event.type === 'tool/result') {
        spinner.text = 'Thinking...'
      }
    })
    const offError = ctx.on('agent/error', (payload) => {
      if (payload.agent === handle.agent) failure = payload.error
    })
    try {
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: options.once! }],
        source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
      if (failure !== undefined) throw failure
      if (filtered === undefined) spinner?.succeed('完成')
      else spinner?.warn('已拦截')
      const output = replies.filter(text => text.length > 0)
      if (output.length > 0) process.stdout.write(`${output.map(renderOnceReply).join('\n')}\n`)
      if (filtered !== undefined) process.stdout.write(`${filtered}\n`)
    } catch (error) {
      spinner?.fail('失败')
      throw error
    } finally {
      spinner?.stop()
      off()
      offError()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
    return
  }

  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    await handle.dispose()
    await ctx.fiber.dispose()
    throw new Error('the interactive TUI requires a TTY; use --once <prompt> for non-interactive runs')
  }

  const [{ createPalette }, { Tui }] = await Promise.all([
    import('./theme.ts'),
    import('./tui.ts'),
  ])
  let exiting = false
  const tui = new Tui({
    ctx,
    agent: handle.agent,
    palette: createPalette(),
    modelLabel: label,
    ...history === undefined ? {} : { history },
    onExit: async () => {
      if (exiting) return
      exiting = true
      await handle.dispose()
      await ctx.fiber.dispose()
      process.exit(0)
    },
  })
  tui.start()
}

function textOf(message: AssistantMessage): string {
  return message.content
    .map(block => block.type === 'text' ? block.text : '')
    .filter(text => text.length > 0)
    .join('\n')
}

async function latestSessionId(persistence: SessionPersistence | undefined): Promise<string> {
  if (persistence === undefined) throw new Error('session persistence is not configured')
  const candidates = (await persistence.list())
    .filter(session => (session.eventCount ?? 0) > 0)
    .filter(session => session.header.cwd === undefined || session.header.cwd === process.cwd())
    .sort((a, b) => b.header.createdAt - a.header.createdAt)
  const latest = candidates[0]
  if (latest === undefined) throw new Error(`no stored sessions in ${process.cwd()}; start one without --continue`)
  return latest.header.id
}

async function readHistory(persistence: SessionPersistence, id: SessionId): Promise<readonly SessionEvent[]> {
  const handle = await persistence.open(id, 'read')
  try {
    return (await handle.read(0)).events
  } finally {
    await handle.close()
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`dsh-mini: ${message}\n`)
  process.exit(1)
})
