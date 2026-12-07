/**
 * Quality-adaptive search ordering plugin: observes search outcomes and
 * follow-up fetch hits, scores each search provider, and exposes the ordering
 * to the web seam. The seam stays the sole owner of provider selection.
 * @module @dsh-mini/web-search-quality
 */

import { Context, Service } from '@dsh-mini/cordis'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import type { WebSearchRanker } from '@dsh-mini/web'
import type {} from '@dsh-mini/web'
import { SearchQualityState } from './state.ts'

export {
  DECAY_HALF_LIFE_MS,
  EWMA_ALPHA,
  FAST_SEARCH_MS,
  HIT_WINDOW_MS,
  MIN_SAMPLES,
  NEUTRAL_SCORE,
  REORDER_LEAD,
  SearchQualityState,
  outcomeValue,
} from './state.ts'

declare module '@dsh-mini/cordis' {
  interface Context {
    searchQuality: SearchQualityService
  }
}

/** Ranker id registered with `ctx.web`. */
export const SEARCH_QUALITY_RANKER_ID = 'search-quality'

/** Expose per-provider scores and sample counts for diagnostics and tests. */
export interface QualitySnapshotEntry {
  readonly providerId: string
  readonly score: number
  readonly samples: number
}

/**
 * In-memory quality tracking for the search providers of this process. The
 * state is deliberately not persisted: scores re-learn within a few searches,
 * and a restart should reset to configured order, not replay stale evidence.
 */
export class SearchQualityService extends Service {
  static inject = ['web']

  private readonly state = new SearchQualityState()

  constructor(ctx: Context) {
    super(ctx, 'searchQuality')
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    const ranker: WebSearchRanker = {
      id: SEARCH_QUALITY_RANKER_ID,
      order: ids => this.state.order(ids),
    }
    ctx.web.registerSearchRanker(ranker)
    ctx.on('web/search-result', outcome => { this.state.recordSearch(outcome) })
    ctx.on('web/provider-fallback', fallback => {
      if (fallback.capability === 'search' && fallback.from !== undefined) {
        this.state.recordFallback(fallback.from)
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
  }
}

export default SearchQualityService
