/** Protocol-independent model capabilities and reasoning choices. */
import { ReasoningEffortId } from '@dsh-mini/llm'
import type { LlmModelReasoningInfo, LlmResolvedModelInfo } from '@dsh-mini/llm'
import type { SeedConnectionOptions } from './types.ts'

const OFF_REASONING_EFFORT = ReasoningEffortId('off')
const AUTO_REASONING_EFFORT = ReasoningEffortId('auto')
const ON_REASONING_EFFORT = ReasoningEffortId('on')

const REASONING_EFFORTS = [
  {
    id: OFF_REASONING_EFFORT,
    name: 'Off',
    description: 'Disable thinking for this request.',
  },
  {
    id: AUTO_REASONING_EFFORT,
    name: 'Auto',
    description: 'Let the model decide whether to think before answering.',
  },
  {
    id: ON_REASONING_EFFORT,
    name: 'On',
    description: 'Force thinking before the answer.',
  },
] as const

function reasoningInfo(connection: SeedConnectionOptions): LlmModelReasoningInfo {
  const defaultEffort = connection.thinking === 'disabled'
    ? OFF_REASONING_EFFORT
    : connection.thinking === 'auto'
      ? AUTO_REASONING_EFFORT
      : connection.thinking === 'enabled'
        ? ON_REASONING_EFFORT
        : undefined
  return {
    efforts: REASONING_EFFORTS,
    ...defaultEffort === undefined ? {} : { defaultEffort },
  }
}

/** Resolve model capabilities against one configuration generation.
 * @param connection - validated connection facts.
 * @param provider - registered provider id.
 * @param model - requested wire model id.
 * @returns effective model metadata for this operation.
 */
export function modelInfo(
  connection: SeedConnectionOptions,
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
