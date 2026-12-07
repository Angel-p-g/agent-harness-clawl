/** Durable task-memory records: file layout, verdict counters, and staleness. */

/** One feedback-attributable experience category. */
export type MemoryKind = 'source' | 'tool'

/**
 * One durable cross-session experience record. `yes`/`no` are user verdicts
 * on turns whose content this entry plausibly contributed to; the injection
 * decision uses the signed difference so repeated rejections can pull a
 * previously confirmed entry out of the prompt.
 */
export interface MemoryRecord {
  /** Stable identity: `${kind}:${key}`. */
  readonly id: string
  /** Experience category. */
  readonly kind: MemoryKind
  /** Source hostname for `source`, or the model-facing tool name for `tool`. */
  readonly key: string
  /** Confirmed-helpful verdicts. */
  yes: number
  /** Rejected verdicts. */
  no: number
  /** Session identifier that produced the most recent verdict. */
  readonly source: string
  /** ISO timestamp of the first recorded verdict. */
  readonly createdAt: string
  /** ISO timestamp of the most recent verdict; staleness is judged from this. */
  updatedAt: string
}

/** On-disk experience file for one project workspace. */
export interface MemoryFile {
  version: 1
  records: MemoryRecord[]
}

/** Maximum records retained per project file; eviction is least-recently-updated. */
export const MAX_RECORDS = 200

/** Records not updated within this many days stay stored but leave the prompt. */
export const RETENTION_DAYS = 30

/** Feedback on one completed turn. */
export type FeedbackVerdict = 'yes' | 'no'

/** Per-turn observations feedback can attribute. */
export interface TurnObservation {
  /** Hostname → fetched-content outcomes observed during the turn. */
  readonly domains: Map<string, { ok: number; fail: number }>
  /** Tool name → call outcomes observed during the turn. */
  readonly tools: Map<string, { ok: number; fail: number }>
}

/** Result of applying one feedback verdict. */
export interface FeedbackOutcome {
  /** Records that received the verdict. */
  readonly updated: readonly { kind: MemoryKind; key: string }[]
  /** Human-readable no-op reason when nothing was attributable. */
  readonly skipped?: string
}

/** Stable record id for one kind and key. */
export function recordId(kind: MemoryKind, key: string): string {
  return `${kind}:${key}`
}

/** Whether one record still counts as fresh at the given time. */
export function isFresh(record: MemoryRecord, now: number): boolean {
  const updated = Date.parse(record.updatedAt)
  return !Number.isNaN(updated) && now - updated <= RETENTION_DAYS * 86_400_000
}
