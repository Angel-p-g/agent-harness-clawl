/**
 * Per-host web-fetch outcome counters: the durable half of fetch experience,
 * independent of any prompt or tool wiring.
 * @module @dsh-mini/web-fetch-experience/state
 */

/** Persisted-state format version; bump when the record shape changes. */
export const EXPERIENCE_VERSION = 1

/** Evidence older than this is forgotten, so a fixed site stops being flagged. */
export const EXPERIENCE_EXPIRE_MS = 30 * 24 * 60 * 60_000

/** Upper bound on remembered hosts; least recently seen are evicted first. */
export const MAX_HOSTS = 200

/** A host is only flagged after this many failures. */
export const MIN_FAILURES = 3

/** At most this many failing hosts enter the prompt. */
export const MAX_PROMPT_HOSTS = 5

/** One host's fetch outcomes. */
export interface HostExperience {
  readonly ok: number
  readonly fail: number
  /** Epoch milliseconds of the most recent fetch. */
  readonly lastAt: number
}

/** Versioned on-disk snapshot of host evidence. */
export interface PersistedExperience {
  readonly version: typeof EXPERIENCE_VERSION
  readonly hosts: Readonly<Record<string, HostExperience>>
}

/** One failing host selected for prompt guidance. */
export interface FailingHost extends HostExperience {
  readonly host: string
}

/** Bounded host identifier safe to place in a prompt line. */
export function boundHost(host: string): string {
  return host.replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 80)
}

/** Narrow one raw persisted record to the evidence shape. */
function isHostExperience(value: unknown): value is HostExperience {
  if (typeof value !== 'object' || value === null) return false
  const { ok, fail, lastAt } = value as Partial<HostExperience>
  return typeof ok === 'number' && Number.isSafeInteger(ok) && ok >= 0
    && typeof fail === 'number' && Number.isSafeInteger(fail) && fail >= 0
    && ok + fail > 0
    && typeof lastAt === 'number' && Number.isFinite(lastAt) && lastAt > 0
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
  const { version, hosts } = parsed as Partial<PersistedExperience>
  if (version !== EXPERIENCE_VERSION || typeof hosts !== 'object' || hosts === null) return undefined
  const valid: Record<string, HostExperience> = {}
  for (const [host, entry] of Object.entries(hosts)) {
    if (isHostExperience(entry)) valid[host] = entry
  }
  return { version: EXPERIENCE_VERSION, hosts: valid }
}

/** Mutable per-host outcome counters with age-based expiry. */
export class FetchExperienceState {
  private readonly hosts = new Map<string, HostExperience>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Record one web-fetch outcome for a host. */
  record(host: string, ok: boolean): void {
    const current = this.hosts.get(host)
    this.hosts.set(host, {
      ok: (current?.ok ?? 0) + (ok ? 1 : 0),
      fail: (current?.fail ?? 0) + (ok ? 0 : 1),
      lastAt: this.now(),
    })
  }

  /**
   * Counters as if one more failure just landed, when that failure would
   * start flagging the host. Lets same-turn correction apply before the
   * outcome is recorded.
   */
  flaggedByFailure(host: string): HostExperience | undefined {
    const current = this.hosts.get(host)
    const ok = current?.ok ?? 0
    const fail = (current?.fail ?? 0) + 1
    if (fail < MIN_FAILURES || fail <= ok) return undefined
    return { ok, fail, lastAt: this.now() }
  }

  /**
   * Hosts worth warning the model about: repeated failures, more failures
   * than successes, and seen within the expiry window. Most failed first.
   */
  failing(): readonly FailingHost[] {
    const at = this.now()
    return [...this.hosts]
      .filter(([, entry]) => at - entry.lastAt <= EXPERIENCE_EXPIRE_MS)
      .filter(([, entry]) => entry.fail >= MIN_FAILURES && entry.fail > entry.ok)
      .sort(([, a], [, b]) => b.fail - a.fail || b.lastAt - a.lastAt)
      .slice(0, MAX_PROMPT_HOSTS)
      .map(([host, entry]) => ({ host, ...entry }))
  }

  /** Snapshot for persistence, dropping expired hosts and evicting by recency. */
  serialize(): PersistedExperience {
    const at = this.now()
    const retained = [...this.hosts]
      .filter(([, entry]) => at - entry.lastAt <= EXPERIENCE_EXPIRE_MS)
      .sort(([, a], [, b]) => b.lastAt - a.lastAt)
      .slice(0, MAX_HOSTS)
    return { version: EXPERIENCE_VERSION, hosts: Object.fromEntries(retained) }
  }

  /** Merge a snapshot; an in-memory record wins when it is at least as fresh. */
  restore(hosts: Readonly<Record<string, HostExperience>>): void {
    for (const [host, entry] of Object.entries(hosts)) {
      const current = this.hosts.get(host)
      if (current !== undefined && current.lastAt >= entry.lastAt) continue
      this.hosts.set(host, { ...entry })
    }
  }
}
