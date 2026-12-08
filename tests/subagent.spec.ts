import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { createUserMessage } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import type { SessionEvent } from '@dsh-mini/session'
import { defineTool } from '@dsh-mini/tools'
import {
  MAX_FINDINGS,
  MAX_SUBAGENT_DEPTH,
  SUBAGENT_POLICY_TEXT,
  SUBMIT_EVIDENCE_NAME,
  normalizeEvidence,
  renderEvidence,
} from '@dsh-mini/subagent'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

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
            id: `call_${randomUUID()}`,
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

function assistantTexts(events: readonly SessionEvent[]): string[] {
  const texts: string[] = []
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    texts.push(event.data.message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(''))
  }
  return texts
}

function toolResultTexts(events: readonly SessionEvent[], toolName: string): string[] {
  const callIds = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call' && event.data.name === toolName) callIds.add(event.data.callId)
  }
  const texts: string[] = []
  for (const event of events) {
    if (event.type !== 'tool/result' || !callIds.has(event.data.message.toolCallId)) continue
    texts.push(event.data.message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(''))
  }
  return texts
}

async function runTurn(
  model: FakeModel,
  t: test.TestContext,
  setup?: (ctx: Context) => void,
): Promise<{ events: SessionEvent[]; sessionId: SessionId }> {
  const home = mkdtempSync(join(tmpdir(), 'dsh-subagent-'))
  const patchDir = mkdtempSync(join(tmpdir(), 'dsh-subagent-patch-'))
  writeFileSync(join(patchDir, 'cordis.patch.yml'), [
    '- id: llm-zhipu',
    '  config:',
    '    provider: zhipu',
    '    providerName: Zhipu GLM',
    '    apiKeyEnv: ZHIPU_API_KEY',
    `    baseURL: http://127.0.0.1:${model.port}/v1`,
    '    maxTokens: 4096',
    '    defaultContextWindow: 128000',
    '    models:',
    '      - id: glm-z1-flash',
    '        name: GLM-Z1-Flash',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
    '# The test supplies a fake web-search; keep the real web tools out.',
    '- id: tool-web',
    '  config:',
    '    search: false',
    '    fetch: false',
    '    evidence: false',
    '    browser: false',
    '',
  ].join('\n'))

  const previousHome = process.env.DSH_HOME
  const previousZhipu = process.env.ZHIPU_API_KEY
  const previousTavily = process.env.TAVILY_API_KEY
  process.env.DSH_HOME = home
  process.env.ZHIPU_API_KEY = 'test-key'
  process.env.TAVILY_API_KEY = 'tvly-test'
  const restoreSessionDir = isolateSessionDir()
  const { ctx } = await bootProfile({ profile: 'headless', home: false, patches: [join(patchDir, 'cordis.patch.yml')] })
  t.after(async () => {
    await ctx.fiber.dispose()
    restoreSessionDir()
    rmSync(home, { recursive: true, force: true })
    rmSync(patchDir, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousZhipu === undefined) delete process.env.ZHIPU_API_KEY
    else process.env.ZHIPU_API_KEY = previousZhipu
    if (previousTavily === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousTavily
  })
  setup?.(ctx)

  const sessionId = SessionId(`dsh-${randomUUID()}`)
  const handle = await ctx.agents.create({
    sessionId,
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
        content: [{ type: 'text', text: '核实 alpha 的来源' }],
        source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
    } finally {
      off()
    }
  } finally {
    await handle.dispose()
  }
  return { events, sessionId }
}

test('validates evidence bounds and renders findings with sources', () => {
  assert.deepEqual(normalizeEvidence({
    summary: '  Alpha 是示例项目。 ',
    findings: [{ claim: ' Alpha 是示例项目 ', source: ' https://example.com/a ' }],
    gaps: [' 版本未核实 ', '   '],
  }), {
    summary: 'Alpha 是示例项目。',
    findings: [{ claim: 'Alpha 是示例项目', source: 'https://example.com/a' }],
    gaps: ['版本未核实'],
  })
  assert.throws(() => normalizeEvidence({ summary: '  ', findings: [] }), /summary/u)
  assert.throws(
    () => normalizeEvidence({ summary: 'x', findings: [{ claim: 'c', source: '  ' }] }),
    /source/u,
  )
  assert.throws(
    () => normalizeEvidence({
      summary: 'x',
      findings: Array.from({ length: MAX_FINDINGS + 1 }, () => ({ claim: 'c', source: 's' })),
    }),
    /at most/u,
  )
  const rendered = renderEvidence({
    summary: '结论',
    findings: [{ claim: '事实', source: 'https://example.com/f' }],
    gaps: ['缺口'],
  }, '取证：')
  assert.match(rendered, /事实/u)
  assert.match(rendered, /来源：https:\/\/example\.com\/f/u)
  assert.match(rendered, /缺口：/u)
  assert.equal(MAX_SUBAGENT_DEPTH, 1)
})

test('the subagent tool runs a restricted child and returns sourced findings', async (t) => {
  const model = await startFakeModel([
    toolReply('subagent', JSON.stringify({ task: '核实 alpha 是什么项目，给出官方来源' })),
    toolReply('web-search', JSON.stringify({ queries: ['alpha project'] })),
    toolReply(SUBMIT_EVIDENCE_NAME, JSON.stringify({
      summary: 'Alpha 是一个示例项目。',
      findings: [{ claim: 'Alpha 是一个示例项目', source: 'https://example.com/alpha' }],
      gaps: ['未核实首次发布时间'],
    })),
    textReply('已核实：Alpha 是示例项目，来源 https://example.com/alpha 。'),
  ])
  t.after(() => model.close())

  const { events } = await runTurn(model, t, (ctx) => {
    ctx.tools.register(defineTool({
      name: 'web-search',
      description: 'fake web search',
      parameters: {
        queries: { type: 'array', required: true, items: { type: 'string' } },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'fake search ok' }],
      },
      execute: async () => ({ ok: true }),
    }))
  })

  assert.equal(model.requests.length, 4, 'parent delegate, child search, child submit, parent answer')
  const child = model.requests[1]!
  assert.ok(child.includes(SUBAGENT_POLICY_TEXT.split('\n')[0]!), 'the child receives its evidence policy')
  assert.ok(child.includes(`"name":"${SUBMIT_EVIDENCE_NAME}"`), 'the child can submit evidence')
  assert.ok(child.includes('"name":"web-search"'), 'the child keeps the web tool')
  assert.ok(!child.includes('"name":"plan"'), 'the child cannot plan')
  assert.ok(!child.includes('"name":"write"'), 'the child cannot write files')

  const toolText = toolResultTexts(events, 'subagent').join('\n')
  assert.match(toolText, /Alpha 是一个示例项目/u)
  assert.match(toolText, /https:\/\/example\.com\/alpha/u)
  assert.match(toolText, /未核实首次发布时间/u)
  assert.match(assistantTexts(events).at(-1) ?? '', /已核实/u)
})

test('a child that answers without submitting is returned as unsubmitted text', async (t) => {
  const model = await startFakeModel([
    toolReply('subagent', JSON.stringify({ task: '核实 beta 的来源' })),
    textReply('没有找到可核实的来源。'),
    textReply('子 Agent 未找到来源。'),
  ])
  t.after(() => model.close())

  const { events } = await runTurn(model, t)

  assert.equal(model.requests.length, 3)
  const toolText = toolResultTexts(events, 'subagent').join('\n')
  assert.match(toolText, /未提交结构化证据/u)
  assert.match(toolText, /没有找到可核实的来源/u)
  assert.match(assistantTexts(events).at(-1) ?? '', /未找到来源/u)
})
