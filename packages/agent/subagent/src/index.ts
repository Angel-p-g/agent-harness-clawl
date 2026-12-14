/**
 * Model-facing `subagent` tool: delegates one bounded, evidence-only research
 * task to a child agent with its own session. The child can search and read the
 * web, cannot write files or delegate again, and must submit findings with
 * sources through a scoped `submit_evidence` tool. The parent receives only
 * the structured report, never the child's full transcript.
 * @module @dsh-mini/subagent
 */

import { randomUUID } from 'node:crypto'
import type {} from '@dsh-mini/agent'
import type { Context } from '@dsh-mini/cordis'
import { createUserMessage } from '@dsh-mini/llm'
import z from '@dsh-mini/schemastery'
import { SessionId } from '@dsh-mini/session'
import type { Session } from '@dsh-mini/session'
import type {} from '@dsh-mini/system-prompt'
import { defineTool } from '@dsh-mini/tools'
import type { ToolRunContext } from '@dsh-mini/tools'
import {
  boundReport,
  boundTask,
  MAX_CLAIM_CHARS,
  MAX_FINDINGS,
  MAX_GAPS,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_STEPS,
  SUBAGENT_TIMEOUT_MS,
  normalizeEvidence,
  renderEvidence,
  renderSubagentResult,
} from './state.ts'
import type { Evidence, SubagentResult } from './state.ts'

export {
  MAX_CLAIM_CHARS,
  MAX_FINDINGS,
  MAX_GAP_CHARS,
  MAX_GAPS,
  MAX_REPORT_CHARS,
  MAX_SOURCE_CHARS,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_STEPS,
  MAX_SUMMARY_CHARS,
  MAX_TASK_CHARS,
  SUBAGENT_TIMEOUT_MS,
  boundReport,
  boundTask,
  normalizeEvidence,
  renderEvidence,
  renderSubagentResult,
} from './state.ts'
export type { Evidence, EvidenceFinding, EvidenceInput, SubagentResult } from './state.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'subagent'

/** Services required to create and drive child agents. */
export const inject = ['agents', 'tools']

/** System-prompt section carrying the child's role and submission contract. */
export const SUBAGENT_SECTION = 'subagent-policy'

/** Tool name used to ask the main agent's child to submit its evidence. */
export const SUBMIT_EVIDENCE_NAME = 'submit_evidence'

/** Global tools the child may keep; everything else is masked. */
export const SUBAGENT_TOOL_NAMES = ['web-search', 'web-evidence', 'web-extract', 'web-fetch', 'web-browser'] as const

/** Child instructions; the task itself arrives as the single user message. */
export const SUBAGENT_POLICY_TEXT = [
  '你是主 Agent 派出的取证子 Agent，只完成当前任务要求的检索与阅读，不写文件、不规划整个项目、不再派发其他 Agent。',
  '先用 web-search 或 web-evidence 找到候选来源，再用 web-fetch 或 web-browser 读取正文核对；搜索摘要不能当作正文证据。',
  `完成后必须调用 ${SUBMIT_EVIDENCE_NAME}：summary 给出有证据支持的结论；findings 每条写 claim 与 source（优先完整 URL）；gaps 列出未能核实的点。没有来源支持的结论不要写。`,
].join('\n')

/** Plugin config. */
export interface Config {
  /** Maximum model steps in one child turn before cancellation. */
  maxSteps?: number
  /** Wall-clock budget for one child turn in milliseconds. */
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  maxSteps: z.number().step(1).min(1).default(MAX_SUBAGENT_STEPS),
  timeoutMs: z.number().step(1).min(1).default(SUBAGENT_TIMEOUT_MS),
})

/** Install the `subagent` tool. */
export function apply(ctx: Context, config: Config = {}): void {
  const maxSteps = config.maxSteps ?? MAX_SUBAGENT_STEPS
  const timeoutMs = config.timeoutMs ?? SUBAGENT_TIMEOUT_MS

  ctx.tools.register(defineTool({
    name: 'subagent',
    description: 'Delegate one focused, evidence-gathering task to a subagent with its own session. The subagent can search and read the web, cannot write files or delegate again, and returns a structured report whose findings carry source URLs. Use it to verify claims or collect sources; do not use it for file changes or planning.',
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: 'The evidence question or research task, including any constraints on sources and time.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true, enum: ['submitted', 'unsubmitted'] },
          report: { type: 'string', required: true },
          findings: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                claim: { type: 'string', required: true },
                source: { type: 'string', required: true },
              },
            },
          },
          gaps: { type: 'array', required: true, items: { type: 'string' } },
          sessionId: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSubagentResult(value) }],
    },
    // Each call owns a separate child session; parallel research is safe.
    isConcurrencySafe: () => true,
    execute: (args, exec) => runSubagent(ctx, { maxSteps, timeoutMs }, args.task, exec),
  }))
}

interface Budget {
  readonly maxSteps: number
  readonly timeoutMs: number
}

async function runSubagent(
  ctx: Context,
  budget: Budget,
  rawTask: string,
  exec: ToolRunContext,
): Promise<SubagentResult> {
  const parent = exec.agent
  if (parent === undefined) throw new Error('subagent requires an active agent session')
  exec.signal.throwIfAborted()
  const depth = parent.session.header.delegationDepth ?? 0
  if (depth >= MAX_SUBAGENT_DEPTH) {
    throw new Error(`subagent is unavailable at delegation depth ${depth}`)
  }
  const selection = parent.model.current()
  if (selection === undefined) throw new Error('subagent requires a selected provider and model')
  const task = boundTask(rawTask)

  let submission: Evidence | undefined
  let steps = 0
  let exhausted = false
  const sessionId = SessionId(`dsh-sub-${randomUUID()}`)
  const handle = await ctx.agents.create({
    sessionId,
    meta: {
      ...parent.session.header.cwd === undefined ? {} : { cwd: parent.session.header.cwd },
      parentSession: parent.session.id,
      origin: 'subagent',
      delegationDepth: depth + 1,
    },
    agentOptions: {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    },
    signal: exec.signal,
    setup: (agentCtx, agent) => {
      const available = new Set(agentCtx.tools.definitions(agent).map(definition => definition.name))
      agentCtx.tools.restrict({
        allow: SUBAGENT_TOOL_NAMES.filter(tool => available.has(tool)),
      })
      agentCtx.systemPrompt.section({
        name: SUBAGENT_SECTION,
        order: agentCtx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
        interpolate: false,
        text: SUBAGENT_POLICY_TEXT,
      })
      agentCtx.tools.register(defineTool({
        name: SUBMIT_EVIDENCE_NAME,
        description: 'Submit the evidence gathered for the delegated task. Call it once, after reading enough sources; it ends the turn. Every finding must name the source that supports its claim.',
        parameters: {
          summary: {
            type: 'string',
            required: true,
            description: 'The evidence-backed conclusion for the task.',
          },
          findings: {
            type: 'array',
            required: true,
            description: `Claims with sources, at most ${MAX_FINDINGS}.`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                claim: { type: 'string', required: true, description: `At most ${MAX_CLAIM_CHARS} characters.` },
                source: { type: 'string', required: true, description: 'URL or citable source, preferably a full URL.' },
              },
            },
          },
          gaps: {
            type: 'array',
            description: `What could not be verified, at most ${MAX_GAPS}.`,
            items: { type: 'string' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              findings: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    claim: { type: 'string', required: true },
                    source: { type: 'string', required: true },
                  },
                },
              },
              gaps: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          render: (_args, value) => [{ type: 'text', text: renderEvidence(value, '取证已提交：') }],
        },
        execute: (args, run) => {
          const evidence = normalizeEvidence(args)
          submission = evidence
          run.concludeTurn()
          return Promise.resolve(evidence)
        },
      }))
      agentCtx.on('session/event', (_session, event) => {
        if (event.type !== 'step/start') return
        steps += 1
        if (steps > budget.maxSteps) {
          exhausted = true
          agent.cancel({ kind: 'parent' })
        }
      })
    },
  })

  const cancel = (): void => {
    exhausted = true
    handle.agent.cancel({ kind: 'parent' })
  }
  const timer = setTimeout(cancel, budget.timeoutMs)
  const onAbort = (): void => { handle.agent.cancel({ kind: 'parent' }) }
  exec.signal.addEventListener('abort', onAbort, { once: true })
  try {
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: task }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    exec.signal.throwIfAborted()
    if (exhausted) throw new Error('subagent exceeded its step or time budget before submitting evidence')
    if (submission !== undefined) {
      return {
        status: 'submitted',
        report: submission.summary,
        findings: [...submission.findings],
        gaps: [...submission.gaps],
        sessionId: String(sessionId),
      }
    }
    const report = boundReport(finalAssistantText(handle.agent.session))
    if (report.length === 0) throw new Error('subagent finished without a report')
    return { status: 'unsubmitted', report, findings: [], gaps: [], sessionId: String(sessionId) }
  } finally {
    clearTimeout(timer)
    exec.signal.removeEventListener('abort', onAbort)
    await handle.dispose()
  }
}

/** Last assistant text in the child transcript, used only as a fallback. */
function finalAssistantText(session: Session): string {
  const messages = session.deriveMessages()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'assistant') continue
    return message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n')
  }
  return ''
}
