/**
 * Durable, project-scoped task memory: turn observations, user verdicts, and
 * bounded prompt injection of confirmed or rejected sources and tools.
 * @module @dsh-mini/task-memory
 */

import { Context, Service } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import type { Session } from '@dsh-mini/session'
import type {} from '@dsh-mini/system-prompt'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import { renderMemoryPrompt } from './render.ts'
import { loadMemoryFile, memoryFileOf, saveMemoryFile } from './store.ts'
import { recordId } from './types.ts'
import type { FeedbackOutcome, FeedbackVerdict, MemoryFile, MemoryKind, MemoryRecord, TurnObservation } from './types.ts'

export {
  MEMORY_DISCLAIMER,
  MEMORY_MAX_PROMPT_TOKENS,
  MAX_INJECTED_RECORDS,
  INJECTION_THRESHOLD,
  estimateTokens,
  renderMemoryPrompt,
  renderRecordLine,
  selectRecords,
} from './render.ts'
export type { MemoryRecord, MemoryKind, MemoryFile, FeedbackVerdict, TurnObservation, FeedbackOutcome } from './types.ts'

declare module '@dsh-mini/cordis' {
  interface Context {
    taskMemory: TaskMemoryService
  }
}

/** System-prompt section name contributed by this plugin. */
export const MEMORY_SECTION = 'task-memory'

export interface Config {
  /** Directory holding the per-project memory files; defaults to `~/.dsh/memory` or `DSH_MEMORY_DIR`. */
  directory?: string
}

/** Sanitize an observed identifier so records never carry raw call payloads. */
function boundIdentifier(value: string): string {
  const bounded = value.replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 80)
  return bounded.length === 0 ? 'UNKNOWN' : bounded
}

/** Hostname of a web-fetch target, or undefined when the tool call is not one. */
export function domainOf(exec: Readonly<ToolExecution>): string | undefined {
  if (exec.name !== 'web-fetch') return undefined
  try {
    const url = (exec.arguments as { url?: unknown } | undefined)?.url
    if (typeof url !== 'string') return undefined
    return boundIdentifier(new URL(url).hostname.replace(/^www\./u, ''))
  } catch (_malformedUrl) {
    return undefined
  }
}

function bump(map: Map<string, { ok: number; fail: number }>, key: string, ok: boolean): void {
  const counts = map.get(key) ?? { ok: 0, fail: 0 }
  if (ok) counts.ok++
  else counts.fail++
  map.set(key, counts)
}

/**
 * In-memory durable task memory for every live session in this process. The
 * backing file is keyed by the launch workspace, so experience is shared
 * across sessions in the same project.
 */
export class TaskMemoryService extends Service {
  static inject = ['systemPrompt']
  static Config: z<Config> = z.object({
    directory: z.string(),
  })

  private readonly turns = new Map<string, TurnObservation>()
  private readonly lastTurns = new Map<string, TurnObservation>()
  private readonly file: string
  private cached: MemoryFile | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'taskMemory')
    this.file = memoryFileOf(config.directory, process.cwd())
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.systemPrompt.section({
      name: MEMORY_SECTION,
      order: ctx.systemPrompt.getSectionOrder('TASK_MEMORY'),
      interpolate: false,
      text: context => context.agent === undefined ? '' : this.promptText(context.agent.session),
    })
    ctx.on('session/event', (session, event) => {
      const id = String(session.id)
      if (event.type === 'turn/start') {
        this.turns.set(id, { domains: new Map(), tools: new Map() })
      } else if (event.type === 'turn/end') {
        const turn = this.turns.get(id)
        this.turns.delete(id)
        if (turn !== undefined) this.lastTurns.set(id, turn)
      }
    })
    ctx.on('tools/result', (exec, result) => { this.observe(exec, result) })
  }

  /** Render the durable-experience section for one session. */
  promptText(session: Session): string {
    void session
    return renderMemoryPrompt(this.records())
  }

  /** All stored records for this workspace, most recently updated first. */
  records(): readonly MemoryRecord[] {
    this.cached ??= loadMemoryFile(this.file)
    return this.cached.records
  }

  /** Drop every stored record for this workspace and persist the empty store. */
  clear(): number {
    const removed = this.records().length
    this.cached = { version: 1, records: [] }
    saveMemoryFile(this.file, [])
    return removed
  }

  /**
   * Apply a user verdict to the just-finished turn's observations. Only
   * content-bearing sources (those that returned content) receive verdicts —
   * a transient fetch failure says nothing about the source itself, so it is
   * never written down as experience. Tools are credited when they ran
   * successfully on a `yes`, and charged when they failed on a `no`.
   */
  feedback(session: Session, verdict: FeedbackVerdict, now = Date.now()): FeedbackOutcome {
    const turn = this.lastTurns.get(String(session.id))
    if (turn === undefined) {
      return { updated: [], skipped: '本回合没有可归因的工具活动，未写入记忆。' }
    }
    const sessionId = String(session.id)
    const at = new Date(now).toISOString()
    const updated: { kind: MemoryKind; key: string }[] = []
    for (const [domain, counts] of turn.domains) {
      if (counts.ok === 0) continue
      this.apply(verdict, 'source', domain, sessionId, at)
      updated.push({ kind: 'source', key: domain })
    }
    for (const [tool, counts] of turn.tools) {
      if (verdict === 'yes' ? counts.ok === 0 : counts.fail === 0) continue
      this.apply(verdict, 'tool', tool, sessionId, at)
      updated.push({ kind: 'tool', key: tool })
    }
    if (updated.length === 0) {
      return { updated, skipped: '本回合没有可归因的内容来源或工具，未写入记忆。' }
    }
    saveMemoryFile(this.file, [...this.records()])
    return { updated }
  }

  private apply(
    verdict: FeedbackVerdict,
    kind: MemoryKind,
    key: string,
    sessionId: string,
    at: string,
  ): void {
    this.cached ??= loadMemoryFile(this.file)
    const records = this.cached.records
    const id = recordId(kind, key)
    let record = records.find(candidate => candidate.id === id)
    if (record === undefined) {
      record = { id, kind, key, yes: 0, no: 0, source: sessionId, createdAt: at, updatedAt: at }
      records.push(record)
    }
    if (verdict === 'yes') record.yes++
    else record.no++
    record.updatedAt = at
  }

  private observe(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void {
    const session = exec.agent?.session
    if (session === undefined) return
    const turn = this.turns.get(String(session.id))
    if (turn === undefined) return
    const ok = !result.isError
    const domain = domainOf(exec)
    if (domain !== undefined) bump(turn.domains, domain, ok)
    bump(turn.tools, boundIdentifier(exec.name), ok)
  }
}

export default TaskMemoryService
