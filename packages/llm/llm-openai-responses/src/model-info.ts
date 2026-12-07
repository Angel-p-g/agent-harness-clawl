/** Protocol-independent model capabilities and reasoning choices. */
import { ReasoningEffortId } from '@dsh-mini/llm'
import type { LlmModelReasoningInfo, LlmResolvedModelInfo } from '@dsh-mini/llm'
import type { ResponsesConnectionOptions } from './types.ts'

const OFF_REASONING_EFFORT = ReasoningEffortId('off')
const LOW_REASONING_EFFORT = ReasoningEffortId('low')
const MEDIUM_REASONING_EFFORT = ReasoningEffortId('medium')
const HIGH_REASONING_EFFORT = ReasoningEffortId('high')

const REASONING_EFFORTS = [
  {
    id: OFF_REASONING_EFFORT,
    name: 'Off',
    description: 'Disable reasoning for this request.',
  },
  {
    id: LOW_REASONING_EFFORT,
    name: 'Low',
    description: 'Brief reasoning before the answer.',
  },
  {
    id: MEDIUM_REASONING_EFFORT,
    name: 'Medium',
    description: 'Balanced reasoning before the answer.',
  },
  {
    id: HIGH_REASONING_EFFORT,
    name: 'High',
    description: 'Thorough reasoning before the answer.',
  },
] as const

function reasoningInfo(connection: ResponsesConnectionOptions): LlmModelReasoningInfo {
  return {
    efforts: REASONING_EFFORTS,
    ...connection.reasoningEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(connection.reasoningEffort) },
  }
}

/** Resolve model capabilities against one configuration generation.
 * @param connection - validated connection facts.
 * @param provider - registered provider id.
 * @param model - requested wire model id.
 * @returns effective model metadata for this operation.
 */
export function modelInfo(
  connection: ResponsesConnectionOptions,
  provider: string,
  model: string,
): LlmResolvedModelInfo {
  const configured = connection.models.find(entry => entry.id === model)
  return {
    ...configured === undefined
      ? { provider, id: model, name: model }
      : {
        provider,
        id: configured.id,
        name: configured.name ?? configured.id,
        ...configured.description === undefined ? {} : { description: configured.description },
      },
    // The serializer is text-only; images and files are projected to text upstream.
    inputModalities: ['text' as const],
    context: { contextWindow: configured?.contextWindow ?? connection.defaultContextWindow },
    defaultMaxTokens: configured?.maxTokens ?? connection.maxTokens,
    reasoning: reasoningInfo(connection),
  }
}
