import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { BENCH_MODE_PREAMBLE, WEB_CALL_BUDGET, WRAPUP_AFTER_MS, attachmentToolDenial, benchPatch, collectOutputs, parseBenchArgs, redact, selectBenchAnswer, snapshotTree, webToolCountsAgainstBudget, webToolGuardMessage } from '../apps/cli/src/bench.ts'
import { attachmentImageUrls } from '../apps/cli/src/attachment-ocr.ts'

const projectRoot = resolve(import.meta.dirname, '..')
const tsxCli = join(projectRoot, 'node_modules/tsx/dist/cli.mjs')
const cliBin = join(projectRoot, 'apps/cli/src/bin.ts')

test('parseBenchArgs accepts the runner invocation and keeps the prompt verbatim', () => {
  const prompt = '第一行\n第二行 "引号"  空格'
  const options = parseBenchArgs(['--baseurl', 'http://127.0.0.1:1/v1', '--key', 'k', 'prompt', prompt])
  assert.deepEqual(options, {
    baseurl: 'http://127.0.0.1:1/v1',
    key: 'k',
    prompt,
    model: process.env.DSH_BENCH_MODEL ?? 'default',
  })
})

test('the bench preamble carries answer-contract and failure-routing rules', () => {
  assert.match(BENCH_MODE_PREAMBLE, /第一行直接给出题目要求的最小答案/u)
  assert.match(BENCH_MODE_PREAMBLE, /推断（置信度：中\/低）/u)
  assert.match(BENCH_MODE_PREAMBLE, /抓取失败先归类再换路径/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要重试同一失败页面或同域名其他页面/u)
  assert.match(BENCH_MODE_PREAMBLE, /start_char=<偏移>/u)
  assert.match(BENCH_MODE_PREAMBLE, /图片、榜单图、图表或截图链接改用 web-image/u)
  assert.match(BENCH_MODE_PREAMBLE, /page=true/u)
  assert.match(BENCH_MODE_PREAMBLE, /只返回.*只输出该答案本身/u)
  assert.match(BENCH_MODE_PREAMBLE, /已读正文或视觉读数已覆盖题干所求时立即作答/u)
  assert.match(BENCH_MODE_PREAMBLE, /视觉读数最多两次/u)
  assert.match(BENCH_MODE_PREAMBLE, /视觉读数只是估读/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要默默取多数或丢弃候选/u)
  assert.match(BENCH_MODE_PREAMBLE, /题干求证的内容本身是图像/u)
  assert.match(BENCH_MODE_PREAMBLE, /用 web-image 读取目标图片本身/u)
  assert.match(BENCH_MODE_PREAMBLE, /同时检索备用图源/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要串行等待一张大图耗尽取证窗口/u)
  assert.match(BENCH_MODE_PREAMBLE, /先找把全部行汇总在一张页面/u)
  assert.match(BENCH_MODE_PREAMBLE, /按 \| 分列逐行解析/u)
  assert.match(BENCH_MODE_PREAMBLE, /绝不要整表放弃或只交出前几行/u)
  assert.match(BENCH_MODE_PREAMBLE, /先保住行再补列/u)
  assert.match(BENCH_MODE_PREAMBLE, /换一个含该列的来源/u)
  assert.match(BENCH_MODE_PREAMBLE, /统计门户的默认页面只有全国或汇总数值/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要拿汇总值静默顶替/u)
  assert.match(BENCH_MODE_PREAMBLE, /先检索最独特、最可检索的那个子条件/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要先凭单一条件定下候选再为它凑证/u)
  assert.match(BENCH_MODE_PREAMBLE, /先补一轮消歧检索/u)
  assert.match(BENCH_MODE_PREAMBLE, /指标 \+ 排行\/统计/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要把默认排序列表页里可见的最大值当作全局最高/u)
  assert.match(BENCH_MODE_PREAMBLE, /一个统计站查不到就换其他统计站/u)
  assert.match(BENCH_MODE_PREAMBLE, /排序列表与统计页通常只有标题和指标值/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要只凭标题推断/u)
  assert.match(BENCH_MODE_PREAMBLE, /简介自述只反映兴趣画像/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要由简介或账号定位推断作答/u)
  assert.match(BENCH_MODE_PREAMBLE, /问的是哪个对象、哪个字段、什么粒度与格式/u)
  assert.match(BENCH_MODE_PREAMBLE, /保留来源中的原始名称/u)
  assert.match(BENCH_MODE_PREAMBLE, /唯一标识符（数字 ID、注册名、编号）作为新检索词/u)
  assert.match(BENCH_MODE_PREAMBLE, /最终答案等于清单条数/u)
  assert.match(BENCH_MODE_PREAMBLE, /按发布主体分组计数/u)
  assert.match(BENCH_MODE_PREAMBLE, /该单位自行发布 M 条/u)
  assert.match(BENCH_MODE_PREAMBLE, /IP属地、注册地、常住地等相似字段是不同字段/u)
  assert.match(BENCH_MODE_PREAMBLE, /未读到<目标字段>/u)
  assert.match(BENCH_MODE_PREAMBLE, /主页直链/u)
  assert.match(BENCH_MODE_PREAMBLE, /站内搜索页通常需要登录/u)
  assert.match(BENCH_MODE_PREAMBLE, /专有名词的中文写法/u)
  assert.match(BENCH_MODE_PREAMBLE, /不要由外文或拼音自行转写/u)
  assert.doesNotMatch(BENCH_MODE_PREAMBLE, /vidiq|playboard|noxinfluencer|抖音号|DOI/u)
  assert.doesNotMatch(BENCH_MODE_PREAMBLE, /检索预算充足/u)
})

test('the bench patch carries the agent-loop wrap-up instant aligned with the web-call guard', () => {
  const options = { baseurl: 'http://127.0.0.1:1/v1', key: 'k', prompt: 'q', model: 'm' } as const
  const wrapupAtMs = 1_000_000
  const patch = benchPatch({ ...options }, wrapupAtMs)
  const expected = `"webWrapupAtMs":${wrapupAtMs + WRAPUP_AFTER_MS}`
  assert.ok(patch.includes(expected), `missing "${expected}" in patch:\n${patch}`)
  assert.ok(patch.includes('"historyCharBudget":100000'), 'the agent-loop row must restate the profile fields it replaces')
})

test('cached start_char continuations do not consume the web-call budget', () => {
  assert.equal(webToolCountsAgainstBudget('web-fetch', { url: 'https://x.example', start_char: 4000 }), false)
  assert.equal(webToolCountsAgainstBudget('web-fetch', { url: 'https://x.example' }), true)
  assert.equal(webToolCountsAgainstBudget('web-fetch', { url: 'https://x.example', start_char: 0 }), true)
  assert.equal(webToolCountsAgainstBudget('web-image', { url: 'https://x.example', page: true }), true)
})

test('the web-tool guard stops new calls early enough for the runner deadline', () => {
  assert.ok(WRAPUP_AFTER_MS <= 105_000, 'a full provider chain must still fit before the 180 s runner kill')
  assert.equal(webToolGuardMessage(WRAPUP_AFTER_MS - 1, 0), undefined)
  assert.match(webToolGuardMessage(WRAPUP_AFTER_MS, 0) ?? '', /已停止接受新的联网工具调用/u)
  assert.equal(webToolGuardMessage(0, WEB_CALL_BUDGET - 1), undefined)
  assert.match(webToolGuardMessage(0, WEB_CALL_BUDGET) ?? '', /联网检索预算已用完/u)
})

test('attachmentImageUrls lists markdown image attachments in prompt order', () => {
  const prompt = '找线索\n![附件 1](https://host/a.png?ticket=x)\n![附件 2](https://host/b.png?ticket=y)\n'
  assert.deepEqual(attachmentImageUrls(prompt), [
    'https://host/a.png?ticket=x',
    'https://host/b.png?ticket=y',
  ])
  assert.deepEqual(attachmentImageUrls('没有附件'), [])
})

test('parseBenchArgs leaves ordinary CLI runs alone', () => {
  assert.equal(parseBenchArgs([]), undefined)
  assert.equal(parseBenchArgs(['--once', 'hi']), undefined)
  assert.equal(parseBenchArgs(['--baseurl', 'http://x/v1']), undefined)
  assert.throws(
    () => parseBenchArgs(['--baseurl', 'http://x/v1', '--key', 'k', 'prompt', 'q', '--verbose']),
    /does not accept/u,
  )
})

test('attachmentToolDenial blocks web tools from re-reading attachment image URLs', () => {
  const attachments = new Set(['https://host/a.png?ticket=x'])
  assert.match(
    attachmentToolDenial('web-image', { url: 'https://host/a.png?ticket=x' }, attachments) ?? '',
    /任务附件图片/u,
  )
  assert.match(
    attachmentToolDenial('web-image', { url: 'https://host/a.png?ticket=x' }, attachments) ?? '',
    /attachment-vision/u,
    'the denial redirects to the always-registered vision tool',
  )
  assert.equal(attachmentToolDenial('web-image', { url: 'https://host/b.png' }, attachments), undefined)
  assert.equal(attachmentToolDenial('web-search', { queries: ['x'] }, attachments), undefined)
})

test('redact removes the per-task credential from every artifact', () => {
  assert.equal(redact('header: Bearer secret-123 end', 'secret-123'), 'header: Bearer *** end')
  assert.equal(redact('nothing to hide', ''), 'nothing to hide')
})

test('collectOutputs describes created files and reports changes relative to the task directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bench-outputs-'))
  try {
    await writeFile(join(root, 'existing.txt'), 'before')
    const before = await snapshotTree(root)
    await writeFile(join(root, 'answer.txt'), '19 与 23 的求和结果是 42。')
    await writeFile(join(root, 'existing.txt'), 'after')
    const outputs = await collectOutputs(root, before, 'secret')
    assert.deepEqual(outputs.map(output => output.path), ['answer.txt', 'existing.txt'])
    assert.match(outputs[0]!.content, /求和结果是 42/u)
    assert.match(outputs[1]!.content, /after/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

interface FakeModel {
  readonly port: number
  close(): Promise<void>
}

function startFakeModel(): Promise<FakeModel> {
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      const reply = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '42' } }] })}`,
        '',
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
        '',
        'data: [DONE]',
        '',
      ].join('\n')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(reply)
    })
  })
  return new Promise<FakeModel>((resolvePort, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolvePort({
        port: (server.address() as { port: number }).port,
        close: () => new Promise<void>(done => { server.close(() => done()) }),
      })
    })
  })
}

function runNode(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, args, { cwd, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('close', code => resolveRun({ code: code ?? -1, stdout, stderr }))
  })
}

test('selectBenchAnswer never lets the platform receive a blank answer', () => {
  assert.equal(selectBenchAnswer(['', '42'], [], undefined), '42')
  assert.equal(selectBenchAnswer(['首个回答'], ['后被截断'], undefined), '首个回答')
  assert.equal(selectBenchAnswer(['', '  '], ['草稿：答案是 42'], undefined), '草稿：答案是 42')
  assert.equal(selectBenchAnswer(['', ' '], ['', '  '], undefined), '未能得出答案')
  assert.throws(() => selectBenchAnswer([], [], new Error('boom')), /boom/u)
})

test('the bench entry completes one prompt and emits a tagged, credential-free result', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-bench-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-bench-task-'))
  const model = await startFakeModel()
  t.after(async () => {
    await model.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  })
  const key = 'test-key-never-print'
  const { code, stdout, stderr } = await runNode([
    tsxCli, '--tsconfig', join(projectRoot, 'tsconfig.json'), cliBin,
    '--baseurl', `http://127.0.0.1:${model.port}/v1`,
    '--key', key,
    'prompt', '求 19 与 23 的和。',
  ], cwd, { ...process.env, HOME: home, NO_COLOR: '1' })

  assert.equal(code, 0, stderr)
  assert.ok(!stdout.includes(key))
  assert.ok(!stderr.includes(key))
  const match = /<hb_result>\n([\s\S]*?)\n<\/hb_result>/u.exec(stdout)
  assert.ok(match !== null, `missing tagged result in: ${stdout}`)
  const result = JSON.parse(match[1]!) as { answer: string; outputs: unknown[]; trace: string }
  assert.equal(result.answer, '42')
  assert.deepEqual(result.outputs, [])
  assert.ok(result.trace.startsWith('/'), 'trace path must be absolute')
  assert.equal(result.trace, join(cwd, 'dsh_trace.jsonl'))
  const lines = (await readFile(result.trace, 'utf8')).trim().split('\n')
  assert.ok(lines.length >= 2)
  const trace = lines.map(line => JSON.parse(line) as { seq: number; turn: number; role: string })
  assert.deepEqual(trace.map(record => record.seq), trace.map((_record, index) => index))
  assert.equal(trace[0]!.role, 'user')
  assert.ok(trace.some(record => record.role === 'assistant'))
  assert.ok(!(await readFile(result.trace, 'utf8')).includes(key))
})
