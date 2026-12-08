import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const binPath = fileURLToPath(new URL('../apps/cli/src/bin.ts', import.meta.url))
const projectRoot = fileURLToPath(new URL('..', import.meta.url))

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

interface CliRun {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', binPath, ...args], {
      cwd: projectRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
}

test('the CLI runs one prompt, persists the session, and resumes it', { timeout: 90_000 }, async (t) => {
  const model = await startFakeModel([
    textReply('pong from fake model'),
    textReply('second reply'),
  ])
  t.after(() => model.close())

  const home = mkdtempSync(join(tmpdir(), 'dsh-cli-home-'))
  const work = mkdtempSync(join(tmpdir(), 'dsh-cli-work-'))
  const patchDir = mkdtempSync(join(tmpdir(), 'dsh-cli-patch-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
    rmSync(patchDir, { recursive: true, force: true })
  })
  const patch = join(patchDir, 'cordis.patch.yml')
  writeFileSync(patch, [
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
    '# Keep the smoke test offline.',
    '- id: tool-web',
    '  config:',
    '    search: false',
    '    fetch: false',
    '    evidence: false',
    '    browser: false',
    '',
  ].join('\n'))

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: join(home, '.dsh'),
    ZHIPU_API_KEY: 'test-key',
    NO_COLOR: '1',
  }
  for (const key of [
    'DEEPSEEK_API_KEY',
    'ARK_API_KEY',
    'OPENAI_API_KEY',
    'TAVILY_API_KEY',
    'SERPER_API_KEY',
    'DSH_SESSION_DIR',
    'DSH_MEMORY_DIR',
  ]) delete env[key]

  const onceArgs = ['--cwd', work, '--patch', patch, '--provider', 'zhipu', '--model', 'glm-z1-flash']

  const first = await runCli([...onceArgs, '--once', 'ping'], env)
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /pong from fake model/u)
  assert.equal(model.requests.length, 1)
  assert.match(model.requests[0]!, /ping/u)

  const sessions = readdirSync(join(home, '.dsh', 'sessions'))
    .filter(name => name.endsWith('.jsonl'))
  assert.equal(sessions.length, 1, 'the CLI writes the session to the harness home')

  const list = await runCli(['--cwd', work, '--list-sessions'], env)
  assert.equal(list.code, 0, list.stderr)
  assert.match(list.stdout, /events/u)

  const second = await runCli([...onceArgs, '--continue', '--once', '再次'], env)
  assert.equal(second.code, 0, second.stderr)
  assert.match(second.stdout, /second reply/u)
  assert.equal(model.requests.length, 2)
  assert.match(model.requests[1]!, /pong from fake model/u, 'the resumed turn replays the stored history')
  assert.match(model.requests[1]!, /再次/u)
})
