import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createUserMessage } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import type { SessionEvent } from '@dsh-mini/session'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

const CONTENT_FILTER_NOTICE = '[提示] 当前模型的安全策略拦截了本次回答（可能涉及敏感词），请修改问题或切换模型。'

test('a provider safety stop keeps the partial answer and closes the turn gracefully', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end([
      'data: {"choices":[{"delta":{"content":"这是被拦截前的半截回答。"}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"sensitive"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'))
  })
  const port: number = await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })

  const restoreSessions = isolateSessionDir()
  const patchDir = await mkdtemp(join(tmpdir(), 'dsh-test-patch-'))
  const patchFile = join(patchDir, 'cordis.patch.yml')
  await writeFile(patchFile, [
    '- id: llm-zhipu',
    '  config:',
    '    provider: zhipu',
    '    providerName: Zhipu GLM',
    '    apiKeyEnv: ZHIPU_API_KEY',
    `    baseURL: http://127.0.0.1:${port}/v1`,
    '    maxTokens: 4096',
    '    defaultContextWindow: 128000',
    '    models:',
    '      - id: glm-z1-flash',
    '        name: GLM-Z1-Flash',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
  ].join('\n'))

  const previousZhipu = process.env.ZHIPU_API_KEY
  const previousTavily = process.env.TAVILY_API_KEY
  process.env.ZHIPU_API_KEY = 'test-key'
  process.env.TAVILY_API_KEY = 'tvly-test'
  const { ctx } = await bootProfile({ profile: 'headless', home: false, patches: [patchFile] })
  t.after(async () => {
    await ctx.fiber.dispose()
    restoreSessions()
    await rm(patchDir, { recursive: true, force: true })
    await new Promise<void>((resolve) => { server.close(() => resolve()) })
    if (previousZhipu === undefined) delete process.env.ZHIPU_API_KEY
    else process.env.ZHIPU_API_KEY = previousZhipu
    if (previousTavily === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousTavily
  })

  const handle = await ctx.agents.create({
    sessionId: SessionId(`dsh-${randomUUID()}`),
    agentOptions: { provider: 'zhipu', model: 'glm-z1-flash' },
    meta: { cwd: process.cwd() },
  })
  const events: SessionEvent[] = []
  try {
    const off = ctx.on('session/event', (session, event) => {
      if (session === handle.agent.session) events.push(event)
    })
    try {
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: '测试敏感词拦截' }],
        source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
    } finally {
      off()
    }

    const messages = events.filter(event => event.type === 'assistant/message')
    assert.equal(messages.length, 1, 'the partial answer must be persisted as an assistant message')
    const text = messages[0]!.data.message.content
      .filter(block => block.type === 'text')
      .map(block => (block as { text: string }).text)
      .join('')
    assert.equal(text, '这是被拦截前的半截回答。')

    const end = events.at(-1)
    assert.equal(end?.type, 'turn/end')
    assert.deepEqual(end?.data.reason, {
      kind: 'content-filter',
      failure: { message: CONTENT_FILTER_NOTICE, code: 'CONTENT_FILTER' },
    })
    assert.ok(!events.some(event => event.type === 'assistant/attempt'), 'the turn must not be recorded as an attempt failure')
  } finally {
    await handle.dispose()
  }
})
