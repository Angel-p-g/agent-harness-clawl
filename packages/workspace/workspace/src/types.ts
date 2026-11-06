/**
 * Public type vocabulary of the workspace entity. Types only.
 * @module @dsh-mini/workspace/types
 */

/** Activity families a workspace/session-activity listener may report. */
export interface SessionActivityKindMap {}

/** One activity family key. */
export type SessionActivityKind = keyof SessionActivityKindMap

/** One active item of a family that has per-item identity. */
export interface SessionActivityItem {
  /** Family-specific identity. */
  readonly id: string
  /** Display label when the family carries one. */
  readonly label?: string
}

/** One reason a session counts as active for archive admission. */
export interface SessionActivity {
  readonly kind: SessionActivityKind
  /** Active items of the family; absent for a family without per-item identity. */
  readonly items?: readonly SessionActivityItem[]
}
