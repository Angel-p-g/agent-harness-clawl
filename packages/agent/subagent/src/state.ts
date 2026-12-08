/**
 * Bounded evidence model for the subagent tool: task and report limits,
 * validation of the child's submitted findings, and rendering independent of
 * agent wiring.
 * @module @dsh-mini/subagent/state
 */

/** Deepest session allowed to delegate; a child at this depth cannot delegate again. */
export const MAX_SUBAGENT_DEPTH = 1

/** Upper bound of model steps in one child turn before it is cancelled. */
export const MAX_SUBAGENT_STEPS = 8

/** Wall-clock budget for one child turn, in milliseconds. */
export const SUBAGENT_TIMEOUT_MS = 120_000

/** Maximum task text supplied by the main agent. */
export const MAX_TASK_CHARS = 2_000

/** Maximum summary length in one evidence submission. */
export const MAX_SUMMARY_CHARS = 6_000

/** Maximum findings in one evidence submission. */
export const MAX_FINDINGS = 12

/** Maximum length of one finding claim. */
export const MAX_CLAIM_CHARS = 1_000

/** Maximum length of one finding source (usually a URL). */
export const MAX_SOURCE_CHARS = 2_000

/** Maximum gaps in one evidence submission. */
export const MAX_GAPS = 12

/** Maximum length of one gap. */
export const MAX_GAP_CHARS = 500

/** Maximum unsubmitted child answer retained as a fallback report. */
export const MAX_REPORT_CHARS = 6_000

/** One claim and the source backing it. */
export interface EvidenceFinding {
  readonly claim: string
  readonly source: string
}

/** Evidence as submitted by the child before normalization. */
export interface EvidenceInput {
  readonly summary: string
  readonly findings: readonly EvidenceFinding[]
  readonly gaps?: readonly string[]
}

/** Validated evidence returned to the main agent. */
export interface Evidence {
  readonly summary: string
  readonly findings: EvidenceFinding[]
  readonly gaps: string[]
}

/** Parent-facing result of one subagent run. */
export interface SubagentResult {
  /** `submitted` when the child called `submit_evidence`; otherwise a text fallback. */
  readonly status: 'submitted' | 'unsubmitted'
  /** Submitted summary, or the child's final assistant text. */
  readonly report: string
  readonly findings: EvidenceFinding[]
  readonly gaps: string[]
  /** Persisted child session id, for audit and follow-up. */
  readonly sessionId: string
}

function boundedText(value: string, field: string, max: number): string {
  const text = value.trim()
  const characters = [...text]
  if (characters.length === 0) throw new Error(`${field} must be non-empty`)
  if (characters.length > max) throw new Error(`${field} must be at most ${max} characters`)
  return text
}

/** Validate a task description from the main agent. */
export function boundTask(task: string): string {
  return boundedText(task, 'task', MAX_TASK_CHARS)
}

/** Validate and normalize one evidence submission. */
export function normalizeEvidence(input: EvidenceInput): Evidence {
  const summary = boundedText(input.summary, 'summary', MAX_SUMMARY_CHARS)
  if (input.findings.length > MAX_FINDINGS) {
    throw new Error(`findings must contain at most ${MAX_FINDINGS} items`)
  }
  const findings = input.findings.map((finding, index): EvidenceFinding => ({
    claim: boundedText(finding.claim, `findings[${index}].claim`, MAX_CLAIM_CHARS),
    source: boundedText(finding.source, `findings[${index}].source`, MAX_SOURCE_CHARS),
  }))
  const gaps = (input.gaps ?? [])
    .map(gap => gap.trim())
    .filter(gap => gap.length > 0)
  if (gaps.length > MAX_GAPS) throw new Error(`gaps must contain at most ${MAX_GAPS} items`)
  for (const [index, gap] of gaps.entries()) {
    if ([...gap].length > MAX_GAP_CHARS) {
      throw new Error(`gaps[${index}] must be at most ${MAX_GAP_CHARS} characters`)
    }
  }
  return { summary, findings, gaps }
}

/** Bound a fallback report without failing the parent tool. */
export function boundReport(text: string): string {
  const trimmed = text.trim()
  const characters = [...trimmed]
  return characters.length <= MAX_REPORT_CHARS
    ? trimmed
    : `${characters.slice(0, MAX_REPORT_CHARS - 1).join('')}…`
}

/** Render submitted evidence for the parent model. */
export function renderEvidence(evidence: Evidence, heading: string): string {
  return [
    heading,
    evidence.summary,
    ...evidence.findings.length === 0 ? [] : ['证据：', ...evidence.findings.map(finding => `- ${finding.claim}\n  来源：${finding.source}`)],
    ...evidence.gaps.length === 0 ? [] : ['缺口：', ...evidence.gaps.map(gap => `- ${gap}`)],
  ].join('\n')
}

/** Render a subagent result for the parent model. */
export function renderSubagentResult(result: SubagentResult): string {
  return result.status === 'submitted'
    ? renderEvidence(
      { summary: result.report, findings: result.findings, gaps: result.gaps },
      `子 Agent 取证完成（${result.sessionId}）：`,
    )
    : `子 Agent 未提交结构化证据，以下是其最终回答（${result.sessionId}）：\n${result.report}`
}
