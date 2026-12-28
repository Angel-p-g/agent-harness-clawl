import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { createUserMessage } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import type { SessionEvent } from '@dsh-mini/session'
import { defineTool } from '@dsh-mini/tools'
import { bootProfile } from '../apps/cli/src/boot.ts'
import {
  ANSWER_GUARD_MESSAGE,
  INFERENCE_GUARD_MESSAGE,
  RESEARCH_GUARD_MESSAGE,
  createAnswerGuardCorrection,
  createInferenceGuardCorrection,
  createResearchGuardCorrection,
  findDeferredAnswer,
  findInferenceHedge,
  needsWebPageRead,
} from '../packages/core/agent-loop/src/answer-guard.ts'
import { isolateSessionDir } from './support/session-dir.ts'

test('answer guard recognizes deferred answers without mistaking ordinary advice', () => {
  assert.equal(findDeferredAnswer('建议调用 web-fetch 获取正文。'), '建议调用')
  assert.equal(findDeferredAnswer('还需要进一步验证。'), '需要进一步验证')
  assert.equal(findDeferredAnswer('未能获取相关信息。'), '未能获取相关信息')
  assert.equal(findDeferredAnswer('本次未能获取。'), '未能获取')
  assert.equal(findDeferredAnswer('我将调用 web-search 重新查询。'), '我将调用')
  assert.equal(findDeferredAnswer('请你自行搜索一下这个人物。'), '请你自行搜索')
  assert.equal(findDeferredAnswer('由于网站限制，无法获取该网页正文。'), undefined)
  assert.equal(findDeferredAnswer('你可以使用这个函数来计算平均值。'), undefined)
  assert.equal(findDeferredAnswer('这段代码里写着 `建议调用`，但只是示例。'), undefined)
  assert.equal(findDeferredAnswer('接下来打开设置页面。'), undefined)
  assert.equal(findDeferredAnswer('这个网站无法访问，可能是服务器故障。'), undefined)
})

test('a turn that already executed tools may report retrieval failure honestly', () => {
  assert.equal(findDeferredAnswer('由于网站限制，未能获取相关内容。', { toolsUsed: true }), undefined)
  assert.equal(findDeferredAnswer('多次搜索后仍然未能找到可靠来源。', { toolsUsed: true }), undefined)
  assert.equal(findDeferredAnswer('建议调用 web-fetch 获取正文。', { toolsUsed: true }), undefined)
  assert.equal(findDeferredAnswer('还需要进一步验证。', { toolsUsed: true }), undefined)
  assert.equal(findDeferredAnswer('我将调用 web-search 重新查询。', { toolsUsed: true }), '我将调用')
})

test('a substantive answer with a hedge reaches the user once tools ran', () => {
  const answer = [
    '根据已抓取的报道，GTA6 在迈阿密投放了线下广告牌。',
    '![宣传广告牌](https://example.com/billboard.jpg)',
    '更多现场图片需进一步验证，来源：[网易](https://www.163.com/dy/article/L61UV20F0552H31S.html)。',
  ].join('\n')
  assert.equal(findDeferredAnswer(answer, { toolsUsed: true }), undefined)
  assert.notEqual(findDeferredAnswer(answer), undefined, 'the same hedge is still lazy before any tool ran')
})

test('answer guard correction carries the exact order and its source', () => {
  const message = createAnswerGuardCorrection('建议调用')
  assert.equal(message.role, 'user')
  const text = message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  assert.ok(text.includes('请立刻执行你刚才提到的工具调用，不要直接回答用户'))
  assert.equal(message.source.kind, 'answer-guard')
  assert.match(ANSWER_GUARD_MESSAGE, /至少尝试两种不同来源/u)
})

test('research guard detects cited answers with no page read behind them', () => {
  const read = { searchSucceeded: true, readUrls: new Set<string>() }
  assert.equal(needsWebPageRead('见[来源](https://example.com/article)。', read), true)
  assert.equal(needsWebPageRead('见 https://example.com/article 。', read), true)
  assert.equal(needsWebPageRead('这是基于搜索摘要的结论。', read), false)
  assert.equal(needsWebPageRead('见 `https://example.com/article`。', read), false)
  assert.equal(needsWebPageRead('见 https://example.com/article 。', {
    ...read, readUrls: new Set(['https://example.com/article']),
  }), false)
  assert.equal(needsWebPageRead('见 https://example.com/article 。', {
    ...read, searchSucceeded: false,
  }), false)
})

test('research guard allows citing a URL whose fetch failed', () => {
  const progress = {
    searchSucceeded: true,
    readUrls: new Set(['https://example.com/read']),
    failedUrls: new Set(['https://example.com/failed']),
  }
  assert.equal(needsWebPageRead(
    '见 https://example.com/failed ，正文不可用。',
    progress,
  ), false)
  assert.equal(needsWebPageRead(
    '[已读](https://example.com/read) 与 [失败](https://example.com/failed)',
    progress,
  ), false)
  assert.equal(needsWebPageRead(
    '[失败](https://example.com/failed) 与 [未尝试](https://example.com/untried)',
    progress,
  ), true)
})

test('research guard checks every cited URL, not just whether any page was read', () => {
  const progress = {
    searchSucceeded: true,
    readUrls: new Set(['https://example.com/read']),
  }
  assert.equal(needsWebPageRead(
    '[已读](https://example.com/read) 与 [摘要](https://example.com/snippet)',
    progress,
  ), true)
  assert.equal(needsWebPageRead(
    '见 https://example.com/read#section 。',
    progress,
  ), false)
})

test('research guard correction carries the exact order and its source', () => {
  const message = createResearchGuardCorrection()
  const text = message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  assert.ok(text.includes('当前会话中没有成功读取这些链接的正文'))
  assert.equal(message.source.kind, 'research-guard')
  assert.match(RESEARCH_GUARD_MESSAGE, /不要仅凭搜索摘要引用页面/u)
})

test('inference guard recognizes the self-labeled hedge and nothing looser', () => {
  assert.equal(findInferenceHedge('最高赞回答属于历史领域（推断（置信度：中））。'), '推断（置信度：中')
  assert.equal(findInferenceHedge('所在地约为成都（推断（置信度:低））。'), '推断（置信度:低')
  assert.equal(findInferenceHedge('据推断，他是一名历史学者。'), undefined)
  assert.equal(findInferenceHedge('置信度：中'), undefined)
  assert.equal(findInferenceHedge('代码里写着 `推断（置信度：中）` 但只是示例。'), undefined)
})

test('inference guard correction carries the exact order and its source', () => {
  const message = createInferenceGuardCorrection()
  const text = message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  assert.ok(text.includes('请立刻再做一轮定向取证'))
  assert.ok(text.includes('立即基于已读内容作答并保留推断标注'))
  assert.equal(message.source.kind, 'inference-guard')
  assert.match(INFERENCE_GUARD_MESSAGE, /按来源原词作答/u)
})

function textReply(text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    '',
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n')
}

function toolReply(name: string, args: string): string {
  return [
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name, arguments: args },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n')
}

interface FakeModel {
  readonly port: number
  readonly requests: string[]
  close(): Promise<void>
}

async function startFakeModel(replies: readonly string[]): Promise<FakeModel> {
  const requests: string[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk as Buffer))
    request.on('end', () => {
      requests.push(Buffer.concat(chunks).toString('utf8'))
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)]!
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(reply)
    })
  })
  const port: number = await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
  return {
    port,
    requests,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()) }),
  }
}

async function runTurn(port: number, t: test.TestContext, setup?: (ctx: Context) => void, extraPatch?: string): Promise<SessionEvent[]> {
  const restoreSessions = isolateSessionDir()
  const patchDir = await mkdtemp(join(tmpdir(), 'dsh-answer-guard-'))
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
    '# The research-guard test registers fake web tools with these names.',
    '- id: tool-web',
    '  config:',
    '    search: false',
    '    fetch: false',
    '    evidence: false',
    '    browser: false',
    '',
    ...(extraPatch === undefined ? [] : [extraPatch, '']),
  ].join('\n'))

  const previousZhipu = process.env.ZHIPU_API_KEY
  const previousTavily = process.env.TAVILY_API_KEY
  process.env.ZHIPU_API_KEY = 'test-key'
  process.env.TAVILY_API_KEY = 'tvly-test'
  const { ctx } = await bootProfile({ profile: 'headless', home: false, patches: [patchFile] })
  setup?.(ctx)
  t.after(async () => {
    await ctx.fiber.dispose()
    restoreSessions()
    await rm(patchDir, { recursive: true, force: true })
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
        content: [{ type: 'text', text: '查一下这个人物是谁' }],
        source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
    } finally {
      off()
    }
  } finally {
    await handle.dispose()
  }
  return events
}

function assistantTexts(events: readonly SessionEvent[]): string[] {
  return events
    .filter(event => event.type === 'assistant/message')
    .map(event => event.data.message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(''))
}

test('a cited answer without a page read is withheld until evidence is gathered', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    textReply('见[来源](https://example.com/article)。'),
    toolReply('web-evidence', JSON.stringify({ queries: ['alpha'] })),
    textReply('已读取正文后的正式回答。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    const fake = (name: string) => defineTool({
      name,
      description: `fake ${name}`,
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake web result' }],
        presentationMeta: () => ({ pageUrls: ['https://example.com/article'] }),
      },
      execute: async () => ({ ok: true }),
    })
    ctx.tools.register(fake('web-search'))
    ctx.tools.register(fake('web-evidence'))
  })

  assert.equal(model.requests.length, 4, 'the cited snippet answer must be sent back once')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 1)

  const corrections = events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'research-guard',
  )
  assert.equal(corrections.length, 1)

  const calls = events.filter(
    (event): event is Extract<SessionEvent, { type: 'tool/call' }> => event.type === 'tool/call',
  )
  assert.deepEqual(calls.map(call => call.data.name), ['web-search', 'web-evidence'])
  assert.match(assistantTexts(events).at(-1) ?? '', /已读取正文后的正式回答/u)
})

test('a fetched error page does not count as reading the cited URL', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    toolReply('web-fetch', JSON.stringify({ url: 'https://example.com/missing' })),
    textReply('见[来源](https://example.com/missing)。'),
    textReply('该来源不可用，无法确认相关内容。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web-search',
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake search result' }],
      },
      execute: async () => ({ ok: true }),
    }))
    ctx.tools.register(defineTool({
      name: 'web-fetch',
      description: 'fake web-fetch',
      parameters: { url: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake 404 page' }],
        presentationMeta: args => ({
          url: (args as { url: string }).url,
          statusCode: 404,
          truncated: false,
          pageKind: 'error',
        }),
      },
      execute: async () => ({ ok: true }),
    }))
  })

  assert.equal(model.requests.length, 4, 'the 404-backed answer must be sent back once')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 1)
  assert.equal(events.filter(
    event => event.type === 'user/message' && event.data.source.kind === 'research-guard',
  ).length, 1)
  assert.match(assistantTexts(events).at(-1) ?? '', /该来源不可用/u)
})

test('a failed fetch lets the answer name the unreadable source', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    toolReply('web-fetch', JSON.stringify({ url: 'https://example.com/blocked' })),
    textReply('由于网站限制，无法获取该网页正文，来源：https://example.com/blocked 。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web-search',
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake search result' }],
      },
      execute: async () => ({ ok: true }),
    }))
    ctx.tools.register(defineTool({
      name: 'web-fetch',
      description: 'fake web-fetch',
      parameters: { url: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'unreachable' }],
      },
      execute: async () => { throw new Error('fake fetch failure') },
    }))
  })

  assert.equal(model.requests.length, 3, 'the disclosed failed source must not trigger a correction')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 0)
  assert.equal(events.filter(
    event => event.type === 'user/message' && event.data.source.kind === 'research-guard',
  ).length, 0)
  assert.match(assistantTexts(events).at(-1) ?? '', /https:\/\/example\.com\/blocked/u)
})

test('a sign-in wall lets the answer name the unreadable source', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    toolReply('web-fetch', JSON.stringify({ url: 'https://example.com/walled' })),
    textReply('由于网站限制，无法获取该网页正文，来源：https://example.com/walled 。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web-search',
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake search result' }],
      },
      execute: async () => ({ ok: true }),
    }))
    ctx.tools.register(defineTool({
      name: 'web-fetch',
      description: 'fake web-fetch',
      parameters: { url: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'please sign in' }],
        presentationMeta: args => ({
          url: (args as { url: string }).url,
          statusCode: 200,
          truncated: false,
          pageKind: 'login',
        }),
      },
      execute: async () => ({ ok: true }),
    }))
  })

  assert.equal(model.requests.length, 3, 'the disclosed sign-in wall must not trigger a correction')
  assert.equal(events.filter(
    event => event.type === 'user/message' && event.data.source.kind === 'research-guard',
  ).length, 0)
  assert.match(assistantTexts(events).at(-1) ?? '', /https:\/\/example\.com\/walled/u)
})

test('inline reasoning is not scanned as the final answer', async (t) => {
  const model = await startFakeModel([
    textReply('<think>我将调用 web-search 重新查询。</think>基于已有信息，答案是 42。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t)

  assert.equal(model.requests.length, 1, 'the promise inside reasoning must not trigger the answer guard')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 0)
  assert.match(assistantTexts(events).at(-1) ?? '', /答案是 42/u)
})

test('a deferred answer is withheld and the model is forced to act', async (t) => {
  const model = await startFakeModel([
    textReply('建议调用 web-fetch 获取正文，需要进一步验证。'),
    toolReply('read', JSON.stringify({ path: '/nonexistent-dsh-answer-guard' })),
    textReply('已实际调用工具后的正式回答。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t)

  assert.equal(model.requests.length, 3, 'the loop must run three model steps')
  const attempts = events.filter(event => event.type === 'assistant/attempt')
  assert.equal(attempts.length, 1, 'the withheld answer is recorded only as an attempt')

  const texts = assistantTexts(events)
  assert.ok(texts.length >= 1)
  assert.ok(texts.every(text => !text.includes('建议调用') && !text.includes('需要进一步')))
  assert.match(texts.at(-1)!, /已实际调用工具后的正式回答/u)

  const corrections = events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'answer-guard',
  )
  assert.equal(corrections.length, 1)
  const correctionText = corrections[0]!.data.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  assert.match(correctionText, /请立刻执行你刚才提到的工具调用，不要直接回答用户/u)

  const calls = events.filter(
    (event): event is Extract<SessionEvent, { type: 'tool/call' }> => event.type === 'tool/call',
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.data.name, 'read')

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.deepEqual(end?.data.reason, { kind: 'completed' })
})

test('a turn that executed tools may end with an honest failure report', async (t) => {
  const model = await startFakeModel([
    toolReply('read', JSON.stringify({ path: '/nonexistent-dsh-honest-failure' })),
    textReply('由于网站限制，未能获取相关内容。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t)

  assert.equal(model.requests.length, 2, 'the honest answer must not trigger a correction')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 0)

  const texts = assistantTexts(events).filter(text => text !== '')
  assert.equal(texts.length, 1)
  assert.match(texts[0]!, /未能获取相关内容/u)

  const corrections = events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'answer-guard',
  )
  assert.equal(corrections.length, 0)

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.deepEqual(end?.data.reason, { kind: 'completed' })
})

test('an unrepentant deferred answer fails the turn instead of reaching the user', async (t) => {
  const model = await startFakeModel([
    textReply('建议调用 web-fetch 获取正文。'),
    textReply('需要进一步验证这个人物。'),
    textReply('未能获取相关信息。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t)

  assert.equal(model.requests.length, 3, 'two corrections are attempted before giving up')
  assert.equal(events.filter(event => event.type === 'assistant/message').length, 0)
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 3)
  assert.ok(assistantTexts(events).every(text => !text.includes('建议调用')))

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.equal(end?.data.reason.kind, 'error')
  assert.equal(end?.data.reason.error.code, 'ANSWER_GUARD_EXHAUSTED')
  assert.match(end?.data.reason.error.message ?? '', /模型多次只给出/u)
})

test('an unrepentant cited answer is admitted after the corrections run out', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    textReply('结论见[来源](https://example.com/article)（仅摘要，未读正文）。'),
    textReply('结论见[来源](https://example.com/article)（仅摘要，未读正文）。'),
    textReply('结论见[来源](https://example.com/article)（仅摘要，未读正文）。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web-search',
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake web result' }],
        presentationMeta: () => ({ pageUrls: [] }),
      },
      execute: async () => ({ ok: true }),
    }))
  })

  assert.equal(model.requests.length, 4, 'two corrections are attempted before admitting the answer')
  const corrections = events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'research-guard',
  )
  assert.equal(corrections.length, 2)
  assert.match(assistantTexts(events).at(-1) ?? '', /仅摘要，未读正文/u, 'the hedged answer reaches the user')

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed', 'the guard fails open instead of erroring the turn')
})

test('a hedged answer is bounced into one targeted evidence round, then admitted', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    textReply('最高赞回答属于历史领域（推断（置信度：中））。'),
    textReply('最高赞回答属于历史领域（推断（置信度：中））。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web-search',
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake web result' }],
        presentationMeta: () => ({ pageUrls: [] }),
      },
      execute: async () => ({ ok: true }),
    }))
  })

  assert.equal(model.requests.length, 3, 'the hedged answer is bounced exactly once')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 1)
  const corrections = events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'inference-guard',
  )
  assert.equal(corrections.length, 1)
  assert.match(assistantTexts(events).at(-1) ?? '', /推断（置信度：中）/u, 'the repeated hedge is admitted fail-open')

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed')
})

test('a hedged answer with no web search behind it reaches the user directly', async (t) => {
  const model = await startFakeModel([
    textReply('附件中的骰子总数为 17（推断（置信度：低））。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t)

  assert.equal(model.requests.length, 1, 'no search ran, so the hedge is not bounced')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 0)
  assert.equal(events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'inference-guard',
  ).length, 0)
  assert.match(assistantTexts(events).at(-1) ?? '', /推断（置信度：低）/u)

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed')
})

test('a hedged answer after the wrap-up instant is admitted without an evidence round', async (t) => {
  const model = await startFakeModel([
    toolReply('web-search', JSON.stringify({ queries: ['alpha'] })),
    textReply('最高赞回答属于历史领域（推断（置信度：中））。'),
  ])
  t.after(() => model.close())

  const events = await runTurn(model.port, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web-search',
      parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake web result' }],
        presentationMeta: () => ({ pageUrls: [] }),
      },
      execute: async () => ({ ok: true }),
    }))
  }, [
    '- id: agent-loop',
    '  config:',
    `    webWrapupAtMs: ${Date.now() - 1000}`,
  ].join('\n'))

  assert.equal(model.requests.length, 2, 'the wrap-up instant closes the evidence window: no bounce')
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 0)
  assert.equal(events.filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> =>
      event.type === 'user/message' && event.data.source.kind === 'inference-guard',
  ).length, 0)
  assert.match(assistantTexts(events).at(-1) ?? '', /推断（置信度：中）/u)

  const end = events.at(-1)
  assert.equal(end?.type, 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed')
})
