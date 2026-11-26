/** Native in-process executor: runs model tool calls through the shared policy pipeline. @module */
import type { Context } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import { ToolExecutionPipeline, executeToolBatch, projectToolSchema } from '@dsh-mini/tools'
import type {
  ToolBatchInput, ToolBatchResult, ToolDefinition, ToolExecutor, ToolModelInput,
} from '@dsh-mini/tools'

export const name = 'tool-executor-native'
export const inject = ['tools']

export interface Config {
  maxParallelToolCalls: number
}

export const Config = z.object({
  maxParallelToolCalls: z.number().step(1).min(1).default(8),
})

/** Executor-owned invocation of the deployment's registered tools. */
class NativeToolExecutor implements ToolExecutor {
  private readonly pipeline: ToolExecutionPipeline

  constructor(ctx: Context, private readonly maxParallelToolCalls: number) {
    this.pipeline = new ToolExecutionPipeline(ctx)
  }

  describe(tools: readonly ToolDefinition[]): ToolModelInput {
    return { schemas: tools.map(tool => projectToolSchema(tool, true)) }
  }

  execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    return executeToolBatch(input, this.pipeline, () => this.maxParallelToolCalls)
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.tools.setExecutor(new NativeToolExecutor(ctx, config.maxParallelToolCalls))
}
