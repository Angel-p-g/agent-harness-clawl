/**
 * Per-origin browser experience: which sites have a saved sign-in and which
 * ones repeatedly fail to open. Pure state and prompt rendering; persistence
 * and event observation live in the plugin entry.
 * @module @dsh-mini/web-browser-experience/state
 */

/** Persisted-state format version; bump when the record shape changes. */
export const EXPERIENCE_VERSION = 1

/** Login and failure evidence older than this stops informing the prompt. */
export const EXPERIENCE_EXPIRE_MS = 30 * 24 * 60 * 60_000

/** Upper bound on remembered origins; least recently seen are evicted first. */
export const MAX_ORIGINS = 200

/** An origin is only flagged after this many failed opens. */
export const MIN_FAILURES = 3

/** Cap per prompt list, so one noisy site cannot dominate the section. */
export const MAX_PROMPT_ORIGINS = 3

/** One origin's browser outcomes. */
export interface OriginExperience {
  /** Successful opens. */
  readonly opens: number
  /** Failed opens attributable to the site. */
  readonly failures: number
  /** Successful user-driven logins. */
  readonly logins: number
  /** Epoch milliseconds of the most recent recorded event. */
  readonly lastAt: number
  /** Epoch milliseconds of the latest successful login. */
  readonly loginAt?: number
  /** Epoch milliseconds of the latest failed open. */
  readonly failureAt?: number
}

/** Versioned on-disk snapshot of origin evidence. */
export interface PersistedExperience {
  readonly version: typeof EXPERIENCE_VERSION
  readonly origins: Readonly<Record<string, OriginExperience>>
}

/** One origin selected for prompt guidance. */
export interface PromptOrigin extends OriginExperience {
  readonly origin: string
}

/** Bound an origin string for a prompt line. */
export function boundOrigin(origin: string): string {
  return origin.replace(/[^A-Za-z0-9_.:\/\[\]-]/gu, '_').slice(0, 100)
}

/** Narrow one raw persisted record to the evidence shape. */
function isOriginExperience(value: unknown): value is OriginExperience {
  if (typeof value !== 'object' || value === null) return false
  const { opens, failures, logins, lastAt, loginAt, failureAt } = value as Partial<OriginExperience>
  const validTimestamp = (candidate: unknown): boolean =>
    candidate === undefined || (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0)
  return typeof opens === 'number' && Number.isSafeInteger(opens) && opens >= 0
    && typeof failures === 'number' && Number.isSafeInteger(failures) && failures >= 0
    && typeof logins === 'number' && Number.isSafeInteger(logins) && logins >= 0
    && typeof lastAt === 'number' && Number.isFinite(lastAt) && lastAt > 0
    && validTimestamp(loginAt)
    && validTimestamp(failureAt)
}

/**
 * Parse a persisted snapshot. A malformed or version-mismatched document
 * yields `undefined`; individual invalid records are skipped.
 */
export function parsePersistedExperience(text: string): PersistedExperience | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { version, origins } = parsed as Partial<PersistedExperience>
  if (version !== EXPERIENCE_VERSION || typeof origins !== 'object' || origins === null) return undefined
  const valid: Record<string, OriginExperience> = {}
  for (const [origin, entry] of Object.entries(origins)) {
    if (isOriginExperience(entry)) valid[origin] = entry
  }
  return { version: EXPERIENCE_VERSION, origins: valid }
}

/** Mutable per-origin outcome counters with age-based expiry. */
export class BrowserExperienceState {
  private readonly origins = new Map<string, OriginExperience>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Record one open attempt; a failure only counts when it came from the site. */
  recordOpen(origin: string, ok: boolean): void {
    const at = this.now()
    const current = this.origins.get(origin) ?? { opens: 0, failures: 0, logins: 0, lastAt: at }
    this.origins.set(origin, {
      ...current,
      opens: current.opens + (ok ? 1 : 0),
      failures: current.failures + (ok ? 0 : 1),
      lastAt: at,
      ...ok ? {} : { failureAt: at },
    })
  }

  /** Record one successful user-driven login. */
  recordLogin(origin: string): void {
    const at = this.now()
    const current = this.origins.get(origin) ?? { opens: 0, failures: 0, logins: 0, lastAt: at }
    this.origins.set(origin, {
      ...current,
      logins: current.logins + 1,
      lastAt: at,
      loginAt: at,
    })
  }

  /** Origins with a login inside the expiry window, most recent first. */
  signedIn(): readonly PromptOrigin[] {
    const at = this.now()
    return [...this.origins]
      .filter(([, entry]) => entry.loginAt !== undefined && at - entry.loginAt <= EXPERIENCE_EXPIRE_MS)
      .sort(([, a], [, b]) => (b.loginAt ?? 0) - (a.loginAt ?? 0))
      .slice(0, MAX_PROMPT_ORIGINS)
      .map(([origin, entry]) => ({ origin, ...entry }))
  }

  /**
   * Origins whose opens keep failing: repeated failures, more failures than
   * successes, inside the expiry window. Most failed first.
   */
  failing(): readonly PromptOrigin[] {
    const at = this.now()
    return [...this.origins]
      .filter(([, entry]) => entry.failureAt !== undefined && at - entry.failureAt <= EXPERIENCE_EXPIRE_MS)
      .filter(([, entry]) => entry.failures >= MIN_FAILURES && entry.failures > entry.opens)
      .sort(([, a], [, b]) => b.failures - a.failures || (b.failureAt ?? 0) - (a.failureAt ?? 0))
      .slice(0, MAX_PROMPT_ORIGINS)
      .map(([origin, entry]) => ({ origin, ...entry }))
  }

  /** Snapshot for persistence, dropping expired origins and evicting by recency. */
  serialize(): PersistedExperience {
    const at = this.now()
    const retained = [...this.origins]
      .filter(([, entry]) => at - entry.lastAt <= EXPERIENCE_EXPIRE_MS)
      .sort(([, a], [, b]) => b.lastAt - a.lastAt)
      .slice(0, MAX_ORIGINS)
    return { version: EXPERIENCE_VERSION, origins: Object.fromEntries(retained) }
  }

  /** Merge a snapshot; an in-memory record wins when it is at least as fresh. */
  restore(origins: Readonly<Record<string, OriginExperience>>): void {
    for (const [origin, entry] of Object.entries(origins)) {
      const current = this.origins.get(origin)
      if (current !== undefined && current.lastAt >= entry.lastAt) continue
      this.origins.set(origin, { ...entry })
    }
  }
}
