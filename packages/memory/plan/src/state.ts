/**
 * Task-plan model: bounded ordered steps, validation, rendering, and versioned
 * snapshots independent of prompt or tool wiring.
 * @module @dsh-mini/plan/state
 */

/** Persisted-state format version; bump when the record shape changes. */
export const PLAN_VERSION = 1

/** Maximum steps in one plan; longer lists become checklists nobody finishes. */
export const MAX_PLAN_STEPS = 20

/** Maximum length of one step title, in Unicode code points. */
export const MAX_STEP_TITLE_CHARS = 120

/** Lifecycle of one plan step. */
export type PlanStepStatus = 'pending' | 'in_progress' | 'done'

/** One ordered step of the current task plan. */
export interface PlanStep {
  readonly title: string
  readonly status: PlanStepStatus
}

/** A plan as supplied by the model before normalization. */
export interface PlanStepInput {
  readonly title: string
  readonly status: string
}

/** Versioned plan snapshot persisted for one session. */
export interface Plan {
  readonly version: typeof PLAN_VERSION
  readonly steps: readonly PlanStep[]
  /** Epoch milliseconds of the last update. */
  readonly updatedAt: number
}

const STATUSES: readonly PlanStepStatus[] = ['pending', 'in_progress', 'done']

const MARKERS: Readonly<Record<PlanStepStatus, string>> = {
  pending: ' ',
  in_progress: '~',
  done: 'x',
}

function isStatus(value: unknown): value is PlanStepStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value)
}

function boundTitle(title: string): string | undefined {
  const characters = [...title.trim()]
  return characters.length === 0 || characters.length > MAX_STEP_TITLE_CHARS
    ? undefined
    : characters.join('')
}

/**
 * Validate and normalize a complete step list. The tool replaces the whole
 * plan per call, so an empty or oversized list is a caller error, not a plan.
 */
export function normalizePlanSteps(steps: readonly PlanStepInput[]): PlanStep[] {
  if (steps.length === 0 || steps.length > MAX_PLAN_STEPS) {
    throw new Error(`steps must contain 1–${MAX_PLAN_STEPS} items`)
  }
  const normalized = steps.map((step, index): PlanStep => {
    if (!isStatus(step.status)) {
      throw new Error(`steps[${index}].status must be pending, in_progress, or done`)
    }
    const title = boundTitle(step.title)
    if (title === undefined) {
      throw new Error(`steps[${index}].title must be non-empty and at most ${MAX_STEP_TITLE_CHARS} characters`)
    }
    return { title, status: step.status }
  })
  if (normalized.filter(step => step.status === 'in_progress').length > 1) {
    throw new Error('at most one step may be in_progress')
  }
  return normalized
}

function isPlanStep(value: unknown): value is PlanStep {
  if (typeof value !== 'object' || value === null) return false
  const { title, status } = value as Partial<PlanStep>
  return typeof title === 'string' && boundTitle(title) === title && isStatus(status)
}

/**
 * Parse a persisted snapshot. A malformed, version-mismatched, or invalid
 * document yields `undefined`; the plan restarts empty.
 */
export function parsePersistedPlan(text: string): Plan | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { version, steps, updatedAt } = parsed as Partial<Plan>
  if (version !== PLAN_VERSION || !Array.isArray(steps)) return undefined
  if (steps.length === 0 || steps.length > MAX_PLAN_STEPS) return undefined
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return undefined
  if (!steps.every(isPlanStep)) return undefined
  if (steps.filter(step => step.status === 'in_progress').length > 1) return undefined
  return { version: PLAN_VERSION, steps: steps.map(({ title, status }) => ({ title, status })), updatedAt }
}

/** Completed steps in a checklist. */
export function completedSteps(steps: readonly PlanStep[]): number {
  return steps.filter(step => step.status === 'done').length
}

/** Render a checklist with progress in the heading. */
export function formatPlan(steps: readonly PlanStep[], heading: string): string {
  return [
    heading,
    ...steps.map(step => `- [${MARKERS[step.status]}] ${step.title}`),
  ].join('\n')
}

/** Render one persisted plan for the prompt or a tool result. */
export function renderPlan(plan: Plan, heading = `计划（已完成 ${completedSteps(plan.steps)}/${plan.steps.length}）：`): string {
  return formatPlan(plan.steps, heading)
}
