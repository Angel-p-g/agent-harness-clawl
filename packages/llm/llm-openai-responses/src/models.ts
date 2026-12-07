/** Advisory Responses model catalog; deployments override it through config. */

import type { ResponsesCatalogModel } from './types.ts'

export const DEFAULT_MODELS: ResponsesCatalogModel[] = [
  { id: 'gpt-5.1', name: 'GPT-5.1', contextWindow: 400_000, maxTokens: 128_000 },
  { id: 'gpt-5.1-mini', name: 'GPT-5.1 Mini', contextWindow: 400_000, maxTokens: 128_000 },
  { id: 'gpt-5', name: 'GPT-5', contextWindow: 400_000, maxTokens: 128_000 },
  { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1_047_576, maxTokens: 32_768 },
]
