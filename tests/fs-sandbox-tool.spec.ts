import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

function textOf(result: { content: readonly { type: string; text?: string }[] } | undefined): string {
  return (result?.content ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('\n')
}

test('the base bundle confines fs tools to the read roots and workspace', async () => {
  const previousApiKey = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'tvly-test'
  const root = await mkdtemp(join(process.cwd(), '.dsh-sandbox-tool-'))
  const restoreSessionDir = isolateSessionDir()
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  try {
    assert.equal(ctx.fs.sandboxMode, 'workspace-write')
    assert.ok(ctx.get('sandboxPolicy') !== undefined)

    const handle = await ctx.agents.create({
      sessionId: SessionId(`dsh-${randomUUID()}`),
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
      meta: { cwd: process.cwd() },
    })
    try {
      const signal = new AbortController().signal
      const toolSet = await ctx.tools.resolve({
        agent: handle.agent,
        modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
        signal,
      })
      try {
        const call = async (name: string, args: object) => {
          const batch = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: ToolCallId(`call_${name}_${randomUUID()}`),
              name,
              arguments: JSON.stringify(args),
            }],
            signal,
            agent: handle.agent,
            toolSet,
          })
          return batch.results[0]?.result
        }

        const readOutside = await call('read', { file_path: '/' })
        assert.equal(readOutside?.isError, true)
        assert.match(textOf(readOutside), /sandbox: file access denied/u)

        const writeOutside = await call('write', { file_path: '/dsh-sandbox-denied.txt', content: 'x' })
        assert.equal(writeOutside?.isError, true)
        assert.match(textOf(writeOutside), /sandbox: file access denied/u)
        assert.match(textOf(writeOutside), /escalation available/u)

        const target = join(root, 'written.txt')
        const writeInside = await call('write', { file_path: target, content: 'inside' })
        assert.equal(writeInside?.isError, false)
        assert.equal(await readFile(target, 'utf8'), 'inside')
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await rm(root, { recursive: true, force: true })
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  }
})
