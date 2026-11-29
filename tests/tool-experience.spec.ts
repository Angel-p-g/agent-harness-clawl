import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { assembleContextFor } from '@dsh-mini/agent'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import type { ToolExecutionResult } from '@dsh-mini/tools'
import {
  EXPERIENCE_DISCLAIMER,
  EXPERIENCE_MAX_PROMPT_TOKENS,
  EXPERIENCE_SECTION,
  MAX_ADVICE_CHARS,
  MAX_TURN_CORRECTIONS,
  boundAdvice,
  estimateTokens,
  renderExperiencePrompt,
} from '@dsh-mini/tool-experience'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

function correctionCount(result: Readonly<ToolExecutionResult> | undefined): number {
  return (result?.additionalContexts ?? [])
    .filter(message => message.source.kind === 'tool-experience')
    .length
}

test('renders a bounded advisory prompt and caps advice length', () => {
  const records = Array.from({ length: 8 }, (_, index) => ({
    tool: `tool-${index}`,
    errorType: 'SOME_ERROR',
    advice: '这是一条用于测试的简短建议。',
    successes: 0,
    failures: 6,
    recentFailures: 5,
    recentAttempts: 5,
  }))
  const text = renderExperiencePrompt(records)
  assert.match(text, new RegExp(EXPERIENCE_DISCLAIMER, 'u'))
  assert.match(text, /仅供参考/u)
  assert.ok(estimateTokens(text) <= EXPERIENCE_MAX_PROMPT_TOKENS, 'prompt must stay within the token budget')
  assert.ok(text.split('\n').length <= 5, 'at most four tool lines are injected')
  assert.equal([...boundAdvice('a'.repeat(80))].length, MAX_ADVICE_CHARS)
  assert.equal([...boundAdvice('短建议')].length, 3)
})

test('records failures, bounds same-turn corrections, and injects the prompt section', async (t) => {
  const previousApiKey = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'tvly-test'
  const restoreSessionDir = isolateSessionDir()
  const root = await mkdtemp(join(process.cwd(), '.dsh-tool-experience-'))
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  t.after(async () => {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await rm(root, { recursive: true, force: true })
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  })

  const handle = await ctx.agents.create({
    sessionId: SessionId(`dsh-${randomUUID()}`),
    agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
    meta: { cwd: process.cwd() },
  })
  const session = handle.agent.session
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({
    agent: handle.agent,
    modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
    signal,
  })
  try {
    const call = async (name: string, args: object): Promise<Readonly<ToolExecutionResult> | undefined> => {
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

    const fresh = ctx.systemPrompt.assemble(assembleContextFor(handle.agent))
    assert.equal((await fresh).sections.find(section => section.name === EXPERIENCE_SECTION)?.text, '')

    session.append('turn/start', { turn: 1 })
    const first = await call('read', { file_path: '/' })
    const second = await call('read', { file_path: '/' })
    const third = await call('read', { file_path: '/' })
    assert.equal(correctionCount(first), 1)
    assert.equal(correctionCount(second), 0, 'the same tool and code are corrected once per turn')
    assert.equal(correctionCount(third), 0)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    for (let index = 0; index < 3; index++) {
      const result = await call('write', { file_path: join(root, `ok-${index}.txt`), content: 'ok' })
      assert.equal(result?.isError, false)
    }

    const recordsAfterTurnOne = ctx.toolExperience.snapshot(session)
    const readRecord = recordsAfterTurnOne.find(record => record.tool === 'read')
    assert.equal(readRecord?.failures, 3)
    assert.equal(readRecord?.successes, 0)
    assert.equal(readRecord?.errorType, 'FS_SANDBOX_DENIED')
    assert.ok([...(readRecord?.advice ?? '')].length <= MAX_ADVICE_CHARS)
    assert.match(ctx.toolExperience.promptText(session), /仅供参考/u)

    session.append('turn/start', { turn: 2 })
    const readAgain = await call('read', { file_path: '/' })
    const writeOutside = await call('write', { file_path: '/dsh-tool-experience-denied.txt', content: 'x' })
    const readMissing = await call('read', { file_path: join(root, 'missing.txt') })
    assert.equal(correctionCount(readAgain), 1)
    assert.equal(correctionCount(writeOutside), 1)
    assert.equal(correctionCount(readMissing), 0, 'corrections stop at the per-turn budget')
    assert.equal(
      correctionCount(readAgain) + correctionCount(writeOutside) + correctionCount(readMissing),
      MAX_TURN_CORRECTIONS,
    )

    const writeRecord = ctx.toolExperience.snapshot(session).find(record => record.tool === 'write')
    assert.equal(writeRecord?.successes, 3)
    assert.equal(writeRecord?.failures, 1)
    const text = ctx.toolExperience.promptText(session)
    assert.match(text, /- read：/u)
    assert.doesNotMatch(text, /- write：/u, 'tools with a healthy success rate stay out of the prompt')
    assert.ok(estimateTokens(text) <= EXPERIENCE_MAX_PROMPT_TOKENS)

    const assembly = await ctx.systemPrompt.assemble(assembleContextFor(handle.agent))
    const injected = assembly.sections.find(section => section.name === EXPERIENCE_SECTION)
    assert.equal(injected?.text, text)
    assert.match(injected?.text ?? '', /FS_NOT_FOUND/u)
    assert.match(injected?.text ?? '', /仅供参考/u)
  } finally {
    toolSet.dispose()
    await handle.dispose()
  }
})
