import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { SessionId } from '@dsh-mini/session'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { parseArgs } from '../apps/cli/src/args.ts'
import { displayWidth, stripAnsi, truncate } from '../apps/cli/src/format.ts'
import { createEditorTheme, createMarkdownTheme, createPalette } from '../apps/cli/src/theme.ts'
import { REASONING_PREVIEW_CHARS, ReasoningView, ToolView, BannerView } from '../apps/cli/src/tui.ts'
import { isolateSessionDir } from './support/session-dir.ts'

test('parseArgs defaults to the headless profile', () => {
  const options = parseArgs([])
  assert.equal(options.profile, 'headless')
  assert.equal(options.dumpConfig, false)
  assert.deepEqual(options.patches, [])
})

test('parseArgs accepts a positional profile and provider route', () => {
  const options = parseArgs(['custom', '--provider', 'seed', '--model', 'doubao-seed-1-6-250615'])
  assert.equal(options.profile, 'custom')
  assert.equal(options.provider, 'seed')
  assert.equal(options.model, 'doubao-seed-1-6-250615')
})

test('parseArgs accepts session resume modes', () => {
  assert.equal(parseArgs(['--continue']).continue, true)
  assert.equal(parseArgs(['-c']).continue, true)
  assert.equal(parseArgs(['--resume', 'dsh-123']).resume, 'dsh-123')
  assert.equal(parseArgs(['--list-sessions']).listSessions, true)
  assert.throws(() => parseArgs(['--continue', '--resume', 'dsh-123']), /mutually exclusive/u)
  assert.throws(() => parseArgs(['--list-sessions', '--continue']), /mutually exclusive/u)
})

test('truncate keeps ANSI styling and respects the column budget', () => {
  const styled = '\x1b[38;5;245mhello world\x1b[0m'
  const clipped = truncate(styled, 6)
  assert.equal(displayWidth(clipped), 6)
  assert.ok(stripAnsi(clipped).endsWith('…'))
  assert.ok(clipped.startsWith('\x1b[38;5;245m'))
})

test('pi-tui themes resolve through the shared palette', () => {
  const palette = createPalette('truecolor')
  assert.ok(!palette.user('x').includes('\x1b[48;'))
  assert.ok(palette.code('x').includes('\x1b[48;'))
  const markdown = createMarkdownTheme(palette)
  assert.equal(markdown.code('x'), palette.code('x'))
  assert.equal(markdown.link('x'), palette.link('x'))
  assert.equal(markdown.listBullet('x'), palette.muted('x'))
  const editor = createEditorTheme(palette)
  assert.equal(editor.borderColor('x'), palette.faint('x'))
  assert.equal(editor.selectList.selectedText('x'), palette.text('x'))

  const plain = createMarkdownTheme(createPalette('none'))
  assert.equal(plain.code('x'), 'x')
  assert.equal(plain.link('x'), 'x')
  assert.deepEqual(plain.highlightCode?.('const x = 1', 'ts'), ['const x = 1'])
  const highlighted = markdown.highlightCode?.('const x = 1', 'ts')
  assert.ok(highlighted?.some(line => line.includes('\x1b[')))
})

test('reasoning streams dim above the answer and stays visible', () => {
  const palette = createPalette('none')
  const view = new ReasoningView(palette, false)
  view.push('先分析问题')
  assert.equal(view.empty, false)

  const streaming = view.render(30).map(stripAnsi)
  assert.match(streaming[0]!, /^ {2}├─ 🤔 \[思考\]\s*$/u)
  assert.ok(streaming[1]!.includes('│ 先分析问题▍'))

  view.finish()
  const settled = view.render(30).map(stripAnsi)
  assert.match(settled[0]!, /^ {2}├─ 🤔 \[思考\]\s*$/u)
  assert.ok(settled[1]!.includes('│ 先分析问题'))
  assert.ok(!settled.join('\n').includes('▍'))
})

test('long reasoning renders only a preview and reports the omitted text', () => {
  const palette = createPalette('none')
  const view = new ReasoningView(palette, false)
  view.push('想'.repeat(REASONING_PREVIEW_CHARS + 500))
  view.finish()

  const text = view.render(60).map(stripAnsi).join('\n')
  assert.ok(text.includes('│ … 已省略 500 字'))
  assert.equal(text.split('想').length - 1, REASONING_PREVIEW_CHARS)
})

test('tool calls format arguments and summarize the result size', () => {
  const palette = createPalette('none')
  const view = new ToolView({
    name: 'web-search',
    step: 1,
    args: '{"queries":["北京天气"]}',
    startedAt: 0,
  }, palette)

  const running = view.render(80).map(stripAnsi)
  assert.match(running[0]!, /^ {2}├─ ⚙ \[Step 1\] 调用 web-search\(query="北京天气"\)\s*$/u)
  assert.ok(!running.join('\n').includes('{'))

  view.finish('done', 388, undefined, 3307)
  const done = view.render(80).map(stripAnsi)
  assert.match(done[1]!, /^ {2}└─ ✅ 返回 3307 字 · 388 ms\s*$/u)
})

test('banner pairs the figlet wordmark with a boxed mascot', () => {
  const palette = createPalette('none')
  const wide = new BannerView(palette).render(100).map(stripAnsi)
  const text = wide.join('\n')
  assert.match(text, /██████╗/u)
  assert.match(text, /agent-harness/u)
  assert.ok(wide.some(line => line.includes('╭')))
  assert.ok(wide.some(line => line.includes('@\\___')))

  const narrow = new BannerView(palette).render(20).map(stripAnsi).join('\n')
  assert.match(narrow, /DSH/u)
  assert.match(narrow, /agent-harness/u)
  assert.ok(!narrow.includes('@\\___'))
})

test('bootProfile starts every plugin and resolves agent tools', async () => {
  const previousApiKey = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'tvly-test'
  const restoreSessionDir = isolateSessionDir()
  try {
    const { ctx, entries } = await bootProfile({ profile: 'headless', home: false })
    try {
      for (const service of ['agents', 'sessions', 'sessionProjections', 'systemPrompt', 'tools', 'llm']) {
        assert.ok(ctx.get(service) !== undefined, `${service} should be registered`)
      }
      for (const entry of ctx.loader.entries()) {
        const fiber = entry.fiber as { _error?: unknown } | undefined
        assert.equal(fiber?._error, undefined, `${entry.options.name} should not fail`)
      }
      assert.ok(entries.some(entry => entry.id === 'tool-executor-native'))
      assert.equal(ctx.llm.listProviders().find(provider => provider.id === 'zhipu')?.name, 'Zhipu GLM')

      const prompt = await ctx.systemPrompt.assemble()
      const prefix = prompt.sections.find(section => section.name === 'deployment:persona-prefix')?.text ?? ''
      const suffix = prompt.sections.find(section => section.name === 'deployment:persona-suffix')?.text ?? ''
      assert.match(prefix, /one-sentence summary/u)
      assert.match(suffix, /Simplified\s+Chinese/u)
      assert.match(suffix, /Web research hard rule/u)
      assert.match(suffix, /SAME\s+assistant\s+turn/u)
      assert.match(suffix, /web-fetch/u)
      assert.match(suffix, /never\s+infer\s+facts\s+from\s+snippets/u)
      assert.match(suffix, /由于网站限制，无法获取\s+该网页正文/u)
      assert.match(suffix, /do not fabricate/u)
      assert.match(suffix, /Search-budget rule/u)
      assert.match(suffix, /runtime budget or deadline notice/u)
      assert.match(suffix, /continue with start_char from a truncation footer/u)
      assert.match(suffix, /use web-image on the image URL/u)
      assert.match(suffix, /output only that\s+value with no prose/u)
      assert.match(suffix, /Before the final answer/u)
      assert.match(suffix, /建议补充查询/u)
      assert.match(suffix, /make the call\s+yourself/u)
      assert.match(suffix, /Failure-routing rule/u)
      assert.match(suffix, /Never retry the same failed URL/u)
      assert.match(suffix, /answer contract/u)
      assert.match(suffix, /推断（置信度：中）/u)
      assert.match(suffix, /Escape hatch/u)
      assert.match(suffix, /认输机制/u)
      assert.match(suffix, /未能找到该信息的明确来源/u)
      assert.match(suffix, /web-fetch blocks re-reading a page it already fetched/u)
      assert.match(suffix, /Keep internal reasoning to 3-5 sentences/u)

      const handle = await ctx.agents.create({
        sessionId: SessionId(`dsh-${randomUUID()}`),
        agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
        meta: { cwd: process.cwd() },
      })
      try {
        const set = await ctx.tools.resolve({
          agent: handle.agent,
          modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
          signal: new AbortController().signal,
        })
        const names = [...set.view(handle.agent).keys()]
        assert.ok(names.includes('read'))
        assert.ok(names.includes('write'))
        assert.ok(names.includes('edit'))
        assert.ok(names.includes('web-fetch'))
        assert.ok(!names.includes('web_fetch'))
        set.dispose()
      } finally {
        await handle.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    restoreSessionDir()
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  }
})
