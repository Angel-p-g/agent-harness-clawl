import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import type { ToolDefinition, ToolRegistrationOptions, ToolRunContext } from '@dsh-mini/tools'
import type { WebFetchResult, WebSearchResult, WebSearchSource } from '@dsh-mini/web'
import {
  applyWebEvidenceTool,
  applyWebFetchTool,
  extractEvidenceExcerpt,
  formatEvidenceOutput,
} from '../packages/web/tool-web/src/index.ts'
import type { WebEvidenceOutput } from '../packages/web/tool-web/src/index.ts'

function searchResult(sources: readonly WebSearchSource[]): WebSearchResult {
  return { sources, truncated: false }
}

function page(url: string, content: string): WebFetchResult {
  return { url, statusCode: 200, body: { kind: 'text', content }, truncated: false }
}

function setup(options: {
  readonly search: (query: string) => Promise<WebSearchResult>
  readonly fetch: (url: string) => Promise<WebFetchResult>
  readonly searchReady?: () => Promise<boolean>
  readonly fetchReady?: () => Promise<boolean>
}): { tool: ToolDefinition; when: ToolRegistrationOptions['when'] } {
  const tools: ToolDefinition[] = []
  let when: ToolRegistrationOptions['when']
  const ctx = {
    systemPrompt: {
      getSectionOrder: () => 0,
      section: () => () => {},
    },
    tools: {
      get: () => undefined,
      register: (tool: ToolDefinition, options?: ToolRegistrationOptions) => {
        tools.push(tool)
        when = options?.when
        return () => {}
      },
    },
    web: {
      search: (request: { query: string }) => options.search(request.query),
      fetch: (request: { url: string }) => options.fetch(request.url),
      searchReady: options.searchReady ?? (async () => true),
      fetchReady: options.fetchReady ?? (async () => true),
    },
  } as unknown as Context
  applyWebEvidenceTool(ctx, 3, 3, 800, 30_000)
  const [tool] = tools
  assert.ok(tool !== undefined)
  return { tool, when }
}

function exec(agent?: object): ToolRunContext {
  return { signal: new AbortController().signal, agent } as unknown as ToolRunContext
}

const SOURCES: WebSearchSource[] = [
  { url: 'https://a.example/one', title: 'A', summary: 'alpha summary' },
  { url: 'https://b.example/two', title: 'B', summary: 'beta summary' },
]

test('searches, reads top pages, and returns query-focused cited excerpts', async () => {
  const fetched: string[] = []
  const { tool } = setup({
    search: async () => searchResult(SOURCES),
    fetch: async (url) => {
      fetched.push(url)
      const content = url.includes('/one')
        ? `${'intro '.repeat(80)}the alpha beta evidence is here ${'tail '.repeat(80)}`
        : `${'lead '.repeat(80)}beta and alpha appear later ${'end '.repeat(80)}`
      return page(url, content)
    },
  })

  const result = await tool.execute({ queries: ['alpha', 'beta'] }, exec()) as WebEvidenceOutput

  assert.deepEqual(fetched, ['https://a.example/one', 'https://b.example/two'])
  assert.equal(result.items.length, 2)
  assert.match(result.items[0]?.excerpt ?? '', /alpha beta/u)
  assert.ok((result.items[0]?.excerpt.length ?? 0) <= 800)

  const text = formatEvidenceOutput(result)
  assert.match(text, /\[A\]\(https:\/\/a\.example\/one\)/u)
  assert.match(text, /Evidence for: alpha; beta/u)
})

test('falls back to the search summary when a page cannot be fetched', async () => {
  const { tool } = setup({
    search: async () => searchResult([SOURCES[0] as WebSearchSource]),
    fetch: async () => { throw new Error('blocked') },
  })

  const result = await tool.execute({ queries: ['alpha'] }, exec()) as WebEvidenceOutput

  assert.equal(result.items.length, 1)
  assert.equal(result.items[0]?.url, 'https://a.example/one')
  assert.equal(result.items[0]?.snippetOnly, true)
  assert.match(result.items[0]?.excerpt ?? '', /alpha summary/u)
  assert.match(formatEvidenceOutput(result), /未验证：仅搜索摘要/u)
})

test('does not fetch binary document URLs and keeps their search summary', async () => {
  const fetched: string[] = []
  const sources: WebSearchSource[] = [
    { url: 'https://file.cdn.example/report.PDF?token=1', title: 'Report', summary: 'pdf summary' },
    ...SOURCES,
  ]
  const { tool } = setup({
    search: async () => searchResult(sources),
    fetch: async (url) => {
      fetched.push(url)
      return page(url, `${'intro '.repeat(80)}alpha evidence ${'tail '.repeat(80)}`)
    },
  })

  const result = await tool.execute({ queries: ['alpha'] }, exec()) as WebEvidenceOutput

  assert.deepEqual(fetched, ['https://a.example/one', 'https://b.example/two'])
  assert.equal(result.items.length, 3)
  assert.equal(result.items[0]?.url, 'https://file.cdn.example/report.PDF?token=1')
  assert.match(result.items[0]?.excerpt ?? '', /pdf summary/u)
})

test('does not fetch raw-data or explicit-download URLs and keeps their search summary', async () => {
  const fetched: string[] = []
  const sources: WebSearchSource[] = [
    { url: 'https://data.example/test/metadata.jsonl?download=true', title: 'Data', summary: 'data summary' },
    { url: 'https://files.example/export?download=true', title: 'Export', summary: 'export summary' },
    ...SOURCES,
  ]
  const { tool } = setup({
    search: async () => searchResult(sources),
    fetch: async (url) => {
      fetched.push(url)
      return page(url, `${'intro '.repeat(80)}alpha evidence ${'tail '.repeat(80)}`)
    },
  })

  const result = await tool.execute({ queries: ['alpha'] }, exec()) as WebEvidenceOutput

  assert.deepEqual(fetched, ['https://a.example/one'])
  assert.equal(result.items.length, 3)
  assert.match(result.items[0]?.excerpt ?? '', /data summary/u)
  assert.match(result.items[1]?.excerpt ?? '', /export summary/u)
})

test('falls back to the search summary when a page is a login wall', async () => {
  const { tool } = setup({
    search: async () => searchResult([SOURCES[0] as WebSearchSource]),
    fetch: async url => page(url, '请先登录，登录后查看完整内容。'.repeat(40)),
  })

  const result = await tool.execute({ queries: ['alpha'] }, exec()) as WebEvidenceOutput

  assert.equal(result.items.length, 1)
  assert.match(result.items[0]?.excerpt ?? '', /alpha summary/u)
})

test('falls back to the search summary when page text is character-obfuscated', async () => {
  const garbled = '冒说，我则毫甚吊取稼呈掸能，吠亥格事，怀有溅狮岸笑挟景菊用！敛也稠种和寄，芍絮如匆咐祖魁矢蚊巨腺糯方火甘决，表淡上堂化曾征扼洼，实逛靶东仿井汞狐法娶粟判股是淮鼓碘，斋酪凹寸谁鸯涤晋理的资炬。这不翠耗族法坚馏挂痪藐，归蝌怕祥饶，瞳沈凯婿坯聂，玄权让淡铆栖纳莽取酪烁镐吉寞。更多回答卵摩得颇甩氧像仰含一鸦，限路夜免褂，铆痪铭卤还建瓮赚涵我。衷顷，具杉惧服范堤，紫各碧也面沧染掰燥属案，玖警抄退彩坦摸一眉？耘咕埂到底玫师津管诈还瘩孵受每匾？纱不吝鳄号恍里榔焦会寓滑遍历豆缨玫调。'
  const { tool } = setup({
    search: async () => searchResult([SOURCES[0] as WebSearchSource]),
    fetch: async url => page(url, garbled),
  })

  const result = await tool.execute({ queries: ['alpha'] }, exec()) as WebEvidenceOutput

  assert.equal(result.items.length, 1)
  assert.equal(result.items[0]?.snippetOnly, true)
  assert.match(result.items[0]?.excerpt ?? '', /alpha summary/u)
})

test('serves a URL web-evidence read once from cache, then rejects re-reading it', async () => {
  const tools: ToolDefinition[] = []
  let fetchCalls = 0
  const ctx = {
    systemPrompt: {
      getSectionOrder: () => 0,
      section: () => () => {},
    },
    tools: {
      get: () => undefined,
      register: (tool: ToolDefinition) => {
        tools.push(tool)
        return () => {}
      },
    },
    web: {
      search: async () => searchResult([SOURCES[0] as WebSearchSource]),
      fetch: async (request: { url: string }) => {
        fetchCalls += 1
        return page(request.url, `${'alpha evidence '.repeat(40)}tail`)
      },
      searchReady: async () => true,
      fetchReady: async () => true,
    },
  } as unknown as Context
  applyWebFetchTool(ctx, 30_000, 200_000)
  applyWebEvidenceTool(ctx, 3, 3, 800, 30_000)

  const agent = {}
  const evidence = tools.find(tool => tool.name === 'web-evidence')
  const fetch = tools.find(tool => tool.name === 'web-fetch')
  assert.ok(evidence !== undefined && fetch !== undefined)

  await evidence.execute({ queries: ['alpha'] }, exec(agent))
  assert.equal(fetchCalls, 1)
  const cached = await fetch.execute({ url: 'https://a.example/one#section' }, exec(agent))
  assert.ok(cached !== undefined)
  assert.equal(fetchCalls, 1, 'cached evidence body must not hit the network again')
  await assert.rejects(
    fetch.execute({ url: 'https://a.example/one' }, exec(agent)),
    /请勿重复抓取/u,
  )
})

test('rethrows the first search failure when every query fails', async () => {
  const { tool } = setup({
    search: async () => { throw new Error('search exploded') },
    fetch: async url => page(url, 'unused'),
  })

  await assert.rejects(tool.execute({ queries: ['alpha'] }, exec()), /search exploded/u)
})

test('is admitted only when both search and fetch are ready', async () => {
  const activation = { modelSelection: { provider: 'tavily' }, signal: new AbortController().signal }
  const { when: ready } = setup({
    search: async () => searchResult([]),
    fetch: async url => page(url, 'unused'),
  })
  const { when: searchOnly } = setup({
    search: async () => searchResult([]),
    fetch: async url => page(url, 'unused'),
    fetchReady: async () => false,
  })

  assert.equal(await ready?.(activation as never), true)
  assert.equal(await searchOnly?.(activation as never), false)
})

test('selects the window covering the most query terms and bounds its length', () => {
  const text = `${'filler '.repeat(200)}NEEDLE in the middle ${'padding '.repeat(200)}`
  const excerpt = extractEvidenceExcerpt(text, ['needle'], 200)

  assert.ok(excerpt.includes('NEEDLE'))
  assert.ok(excerpt.length <= 200)
  assert.ok(excerpt.startsWith('…') || excerpt.endsWith('…'))

  const comparison = `alpha ${'x'.repeat(300)} beta alpha ${'y'.repeat(300)}`
  const comparisonExcerpt = extractEvidenceExcerpt(comparison, ['alpha', 'beta'], 140)
  assert.match(comparisonExcerpt, /alpha/u)
  assert.match(comparisonExcerpt, /beta/u)

  const cjk = `${'前言'.repeat(200)}目标信息出现在这里${'结尾'.repeat(200)}`
  assert.match(extractEvidenceExcerpt(cjk, ['目标信息'], 120), /目标信息/u)
  assert.match(extractEvidenceExcerpt('short page', ['missing'], 800), /^short page$/u)
})
