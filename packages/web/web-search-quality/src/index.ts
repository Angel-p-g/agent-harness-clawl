/**
 * Quality-adaptive search ordering plugin: observes search outcomes and
 * follow-up fetch hits, scores each search provider, and exposes the ordering
 * to the web seam. The seam stays the sole owner of provider selection.
 * @module @dsh-mini/web-search-quality
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context, Service } from '@dsh-mini/cordis'
import { resolveDshHome } from '@dsh-mini/home-paths'
import z from '@dsh-mini/schemastery'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import type { WebSearchRanker } from '@dsh-mini/web'
import type {} from '@dsh-mini/web'
import { parsePersistedState, SearchQualityState } from './state.ts'

export {
  DECAY_HALF_LIFE_MS,
  EWMA_ALPHA,
  FAST_SEARCH_MS,
  HIT_WINDOW_MS,
  MIN_SAMPLES,
  NEUTRAL_SCORE,
  REORDER_LEAD,
  STATE_VERSION,
  SearchQualityState,
  outcomeValue,
  parsePersistedState,
} from './state.ts'
export type { PersistedProviderState, PersistedState } from './state.ts'

declare module '@dsh-mini/cordis' {
  interface Context {
    searchQuality: SearchQualityService
  }
}

/** Ranker id registered with `ctx.web`. */
export const SEARCH_QUALITY_RANKER_ID = 'search-quality'

/** File inside the harness home holding the learned provider scores. */
export const STATE_FILE_NAME = 'web-search-quality.json'

/** Plugin config. */
export interface Config {
  /** JSON snapshot of learned scores. Defaults to `<harness home>/web-search-quality.json` (`~/.dsh` unless `$DSH_HOME` is set). */
  statePath?: string
}

/** Expose per-provider scores and sample counts for diagnostics and tests. */
export interface QualitySnapshotEntry {
  readonly providerId: string
  readonly score: number
  readonly samples: number
}

/**
 * Quality tracking for the search providers of this process, persisted across
 * restarts in the harness home. Scores keep their last-update timestamp, so
 * downtime is absorbed by the usual time decay: recent evidence still decides
 * the next ordering, while stale evidence fades back toward neutral. Disk
 * access is best-effort — a corrupt snapshot or unwritable home starts from
 * neutral scores instead of failing the search.
 */
export class SearchQualityService extends Service {
  static inject = ['web']
  static Config: z<Config> = z.object({
    statePath: z.string(),
  })

  private readonly state = new SearchQualityState()
  private readonly statePath: string

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'searchQuality')
    this.statePath = config.statePath ?? join(resolveDshHome(undefined, process.env), STATE_FILE_NAME)
  }

  protected async [Service.init](): Promise<void> {
    this.load()
    const ctx = this.ctx
    const ranker: WebSearchRanker = {
      id: SEARCH_QUALITY_RANKER_ID,
      order: ids => this.state.order(ids),
    }
    ctx.web.registerSearchRanker(ranker)
    ctx.on('web/search-result', outcome => {
      this.state.recordSearch(outcome)
      this.save()
    })
    ctx.on('web/provider-fallback', fallback => {
      if (fallback.capability === 'search' && fallback.from !== undefined) {
        this.state.recordFallback(fallback.from)
        this.save()
      }
    })
    ctx.on('tools/result', (exec, result) => { this.observeFetch(exec, result) })
  }

  /** Current score and sample count per observed provider. */
  snapshot(): readonly QualitySnapshotEntry[] {
    return this.state.ids().map(providerId => ({
      providerId,
      score: this.state.scoreOf(providerId),
      samples: this.state.samplesOf(providerId),
    }))
  }

  /** Ordering the ranker would produce for the given candidate ids. */
  order(ids: readonly string[]): readonly string[] {
    return this.state.order(ids)
  }

  private observeFetch(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void {
    if (exec.name !== 'web-fetch') return
    const url = (exec.arguments as { url?: unknown } | undefined)?.url
    if (typeof url !== 'string') return
    this.state.recordFetchHit(url, !result.isError)
    this.save()
  }

  private load(): void {
    let text: string
    try {
      text = readFileSync(this.statePath, 'utf8')
    } catch {
      return
    }
    const persisted = parsePersistedState(text)
    if (persisted !== undefined) this.state.restore(persisted.providers)
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true })
      const temp = `${this.statePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(this.state.serialize())}\n`, 'utf8')
      renameSync(temp, this.statePath)
    } catch {
      // Best-effort: an unwritable home must not fail the search.
    }
  }
}

export default SearchQualityService
