/**
 * Quality-adaptive search ordering: per-provider scores from search outcomes
 * and follow-up fetch hits, exposed to the web seam as a ranker.
 * @module @dsh-mini/web-search-quality/service
 */

import type { WebSearchOutcome } from '@dsh-mini/web'

/** Score of a provider with no evidence yet; also the decay target. */
export const NEUTRAL_SCORE = 0.5

/** Exponential moving average weight for each new outcome. */
export const EWMA_ALPHA = 0.3

/** A successful search faster than this and non-empty scores a full point. */
export const FAST_SEARCH_MS = 2_000

/** Attribution window: a fetch hit credits a search no older than this. */
export const HIT_WINDOW_MS = 60_000

/** Half-life of the time decay pulling scores back toward neutral. */
export const DECAY_HALF_LIFE_MS = 30 * 60_000

/** Searches with fewer than this many samples keep the configured order. */
export const MIN_SAMPLES = 3

/** Minimum score lead over the current first candidate before reordering. */
export const REORDER_LEAD = 0.05

/** Recent searches retained per provider for hit attribution. */
const RECENT_SEARCHES = 5

/** Persisted-state format version; bump when the record shape changes. */
export const STATE_VERSION = 1

/** Persisted evidence for one provider. */
export interface PersistedProviderState {
  /** Score at {@link updatedAt}, before time decay. */
  readonly score: number
  readonly samples: number
  /** Epoch milliseconds of the last update; drives lazy decay after a restart. */
  readonly updatedAt: number
}

/** Versioned on-disk snapshot of provider evidence. */
export interface PersistedState {
  readonly version: typeof STATE_VERSION
  readonly providers: Readonly<Record<string, PersistedProviderState>>
}

/** Outcome values fed into the EWMA. */
const OUTCOME_VALUES = { fastHit: 1.0, success: 0.7, empty: 0.2, failure: 0 } as const

/** Attribution state for one provider's recent searches. */
interface RecentSearch {
  readonly at: number
  readonly urls: ReadonlySet<string>
}

interface ProviderScore {
  score: number
  samples: number
  updatedAt: number
}

/** Clamp to the valid score range. */
function clamp(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** Narrow one raw persisted record to the evidence shape. */
function isProviderState(value: unknown): value is PersistedProviderState {
  if (typeof value !== 'object' || value === null) return false
  const { score, samples, updatedAt } = value as Partial<PersistedProviderState>
  return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1
    && typeof samples === 'number' && Number.isSafeInteger(samples) && samples > 0
    && typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0
}

/**
 * Parse a persisted snapshot. An absent, malformed, or version-mismatched
 * document yields `undefined`; individual invalid entries are skipped so one
 * bad record does not discard the rest.
 */
export function parsePersistedState(text: string): PersistedState | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { version, providers } = parsed as Partial<PersistedState>
  if (version !== STATE_VERSION || typeof providers !== 'object' || providers === null) return undefined
  const valid: Record<string, PersistedProviderState> = {}
  for (const [providerId, entry] of Object.entries(providers)) {
    if (isProviderState(entry)) valid[providerId] = entry
  }
  return { version: STATE_VERSION, providers: valid }
}

/** Time-decay one score toward neutral for the elapsed milliseconds. */
function decay(score: number, elapsedMs: number): number {
  if (elapsedMs <= 0) return score
  const factor = 0.5 ** (elapsedMs / DECAY_HALF_LIFE_MS)
  return NEUTRAL_SCORE + (score - NEUTRAL_SCORE) * factor
}

/**
 * Outcome value for one successful search: fast non-empty results are a full
 * hit, ordinary success is strong, an empty result is weak.
 */
export function outcomeValue(outcome: Readonly<WebSearchOutcome>): number {
  if (outcome.sourceCount === 0) return OUTCOME_VALUES.empty
  return outcome.durationMs <= FAST_SEARCH_MS ? OUTCOME_VALUES.fastHit : OUTCOME_VALUES.success
}

/** Mutable scoring and attribution state for a set of search providers. */
export class SearchQualityState {
  private readonly scores = new Map<string, ProviderScore>()
  private readonly recent = new Map<string, RecentSearch[]>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Record one successful search from a provider. */
  recordSearch(outcome: Readonly<WebSearchOutcome>): void {
    this.update(outcome.providerId, outcomeValue(outcome))
    const entry = { at: this.now(), urls: new Set(outcome.urls) }
    const recent = this.recent.get(outcome.providerId) ?? []
    recent.push(entry)
    if (recent.length > RECENT_SEARCHES) recent.shift()
    this.recent.set(outcome.providerId, recent)
  }

  /** Record one provider failure that made the seam fall back away from it. */
  recordFallback(providerId: string): void {
    this.update(providerId, OUTCOME_VALUES.failure)
    this.recent.delete(providerId)
  }

  /**
   * Attribute one web-fetch outcome to the provider whose recent search
   * results contained the URL — a fetch hit is the strongest evidence that a
   * backend's results were usable; a miss means it served junk.
   */
  recordFetchHit(url: string, ok: boolean): void {
    const at = this.now()
    for (const [providerId, searches] of this.recent) {
      if (!searches.some(search => at - search.at <= HIT_WINDOW_MS && search.urls.has(url))) continue
      this.update(providerId, ok ? OUTCOME_VALUES.fastHit : OUTCOME_VALUES.failure)
    }
  }

  /** Current decayed score for one provider. */
  scoreOf(providerId: string): number {
    const entry = this.scores.get(providerId)
    if (entry === undefined) return NEUTRAL_SCORE
    return decay(entry.score, this.now() - entry.updatedAt)
  }

  /** Sample count for one provider. */
  samplesOf(providerId: string): number {
    return this.scores.get(providerId)?.samples ?? 0
  }

  /**
   * Order candidates by score. Providers with too few samples keep their
   * configured positions; a reorder only happens when the best candidate
   * leads the configured first by {@link REORDER_LEAD} (hysteresis).
   */
  order(ids: readonly string[]): readonly string[] {
    const eligible = ids.filter(id => this.samplesOf(id) >= MIN_SAMPLES)
    if (eligible.length === 0) return ids
    const best = eligible.reduce((a, b) => this.scoreOf(b) > this.scoreOf(a) ? b : a)
    if (best === ids[0]) return ids
    if (this.scoreOf(best) - this.scoreOf(ids[0]!) < REORDER_LEAD) return ids
    return [...ids].sort((a, b) => this.scoreOf(b) - this.scoreOf(a))
  }

  /** Provider ids with any recorded evidence. */
  ids(): readonly string[] {
    return [...new Set([...this.scores.keys(), ...this.recent.keys()])]
  }

  /** Snapshot of provider evidence for persistence; recent URL sets stay in memory. */
  serialize(): PersistedState {
    const providers: Record<string, PersistedProviderState> = {}
    for (const [providerId, { score, samples, updatedAt }] of this.scores) {
      providers[providerId] = { score, samples, updatedAt }
    }
    return { version: STATE_VERSION, providers }
  }

  /**
   * Merge a persisted snapshot into memory. An in-memory entry wins when it is
   * at least as fresh; scores keep their stored `updatedAt`, so the usual lazy
   * decay accounts for the downtime on the next read.
   */
  restore(providers: Readonly<Record<string, PersistedProviderState>>): void {
    for (const [providerId, entry] of Object.entries(providers)) {
      const current = this.scores.get(providerId)
      if (current !== undefined && current.updatedAt >= entry.updatedAt) continue
      this.scores.set(providerId, { ...entry })
    }
  }

  private update(providerId: string, value: number): void {
    const entry = this.scores.get(providerId) ?? { score: NEUTRAL_SCORE, samples: 0, updatedAt: this.now() }
    entry.score = clamp(decay(entry.score, this.now() - entry.updatedAt) * (1 - EWMA_ALPHA) + value * EWMA_ALPHA)
    entry.samples += 1
    entry.updatedAt = this.now()
    this.scores.set(providerId, entry)
  }
}
