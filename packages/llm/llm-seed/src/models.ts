/** Default Doubao Seed model catalog. */
import type { SeedCatalogModel } from './types.ts'

/** Context window of the official Seed chat models. */
const SEED_CONTEXT_WINDOW = 262_144

/** Advisory default entry; deployments replace it with their Ark endpoint or model id. */
export const DEFAULT_MODELS: SeedCatalogModel[] = [
  {
    id: 'doubao-seed-1-6-250615',
    name: 'Doubao Seed 1.6',
    contextWindow: SEED_CONTEXT_WINDOW,
    maxTokens: 32_768,
  },
]
