import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import type { ToolDefinition, ToolRunContext } from '@dsh-mini/tools'
import type { WebFetchResult } from '@dsh-mini/web'
import {
  applyWebExtractTool,
  detectNextPageUrl,
  extractBody,
  extractDates,
  extractMarkdown,
  extractPage,
  formatExtractOutput,
  parseExtractArgs,
  selectFollowLinks,
  visibleText,
} from '../packages/web/tool-web/src/index.ts'

const page = `<!doctype html>
<html><head><title>  Member
 index </title>
<script type="application/ld+json">{"@type":"ItemList","name":"members"}</script>
<script type="application/ld+json">not json</script>
</head><body>
<a href="/people/alice">Alice</a>
<a href="/people/alice#bio">Alice again</a>
<a href="/people/bob">Bob</a>
<a href="https://other.example/people/carol">Carol</a>
<a href="javascript:void(0)">ignore</a>
<a href="#top">ignore</a>
<table><tr><th>Name</th><th>Count</th></tr><tr><td>Alice</td><td>12</td></tr></table>
</body></html>`

test('extracts resolved, de-duplicated links, tables, and JSON-LD', () => {
  const extracted = extractPage(page, 'https://example.com/people')
  assert.equal(extracted.title, 'Member index')
  assert.deepEqual(extracted.links, [
    { url: 'https://example.com/people/alice', text: 'Alice' },
    { url: 'https://example.com/people/bob', text: 'Bob' },
    { url: 'https://other.example/people/carol', text: 'Carol' },
  ])
  assert.equal(extracted.linksTruncated, false)
  assert.deepEqual(extracted.tables, [[['Name', 'Count'], ['Alice', '12']]])
  assert.deepEqual(extracted.structured, [{ '@type': 'ItemList', name: 'members' }])
})

test('selects same-origin links matching the runtime filter', () => {
  const { links } = extractPage(page, 'https://example.com/people')
  assert.deepEqual(
    selectFollowLinks(links, 'https://example.com/people', 'people', 2).map(link => link.url),
    ['https://example.com/people/alice', 'https://example.com/people/bob'],
  )
  assert.deepEqual(
    selectFollowLinks(links, 'https://example.com/people', 'ALICE', 5).map(link => link.url),
    ['https://example.com/people/alice'],
  )
})

test('follow needs a filter and a bounded page count', () => {
  assert.throws(() => parseExtractArgs({ url: 'https://example.com', follow: true }), /link_filter/u)
  assert.throws(() => parseExtractArgs({ url: 'https://example.com', max_pages: 6 }), /max_pages/u)
  assert.throws(() => parseExtractArgs({ url: 'ftp://example.com' }), /HTTP\(S\)/u)
  assert.deepEqual(parseExtractArgs({ url: ' https://example.com ' }), {
    url: 'https://example.com',
    link_filter: '',
    row_filter: '',
    follow: false,
    max_pages: 3,
    paginate: false,
  })
})

test('visible text drops scripts and collapses whitespace', () => {
  assert.equal(
    visibleText({ kind: 'html', content: '<body><style>x</style><p>hello\n world</p><script>bad()</script></body>' }),
    'hello world',
  )
  assert.equal(visibleText({ kind: 'text', content: 'a\n b' }), 'a b')
})

test('renders structure and followed-page excerpts under the cap', () => {
  const text = formatExtractOutput({
    url: 'https://example.com/people',
    title: 'Member index',
    links: [{ url: 'https://example.com/people/alice', text: 'Alice' }],
    linksTruncated: false,
    tables: [[['Name', 'Count'], ['Alice', '12']]],
    structured: [{ '@type': 'ItemList' }],
    followed: [{ url: 'https://example.com/people/alice', statusCode: 200, excerpt: 'Alice profile' }],
  })
  assert.match(text, /\[Alice\]\(https:\/\/example\.com\/people\/alice\)/u)
  assert.match(text, /Alice \| 12/u)
  assert.match(text, /JSON-LD/u)
  assert.match(text, /Alice profile/u)
  assert.ok(formatExtractOutput({ url: 'https://e.test', links: [], linksTruncated: false, tables: [], structured: [], followed: [] }).length < 500)
})

test('registers web-extract and reads only filtered same-origin follow pages', async () => {
  const tools: ToolDefinition[] = []
  const fetch = async (request: { url: string }): Promise<WebFetchResult> => {
    const pages: Record<string, string> = {
      'https://example.com/people': '<title>Index</title><a href="/people/alice">Alice</a><a href="/people/bob">Bob</a><a href="https://other.example/x">Out</a>',
      'https://example.com/people/alice': '<title>Alice</title><body><script>bad()</script>Alice profile</body>',
      'https://example.com/people/bob': '<title>Bob</title><body>Bob profile</body>',
    }
    return {
      url: request.url,
      statusCode: 200,
      body: { kind: 'html', content: pages[request.url] ?? '<body>missing</body>' },
      truncated: false,
    }
  }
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
    web: { fetch },
  } as unknown as Context

  applyWebExtractTool(ctx, 60_000, 30_000)
  const tool = tools.find(candidate => candidate.name === 'web-extract')
  assert.ok(tool)
  const value = await tool.execute(
    { url: 'https://example.com/people', follow: true, link_filter: 'people', max_pages: 2 },
    { signal: new AbortController().signal } as ToolRunContext,
  ) as {
    links: { url: string }[]
    followed: { url: string; title?: string; excerpt?: string }[]
  }
  assert.equal(value.links.length, 3)
  assert.deepEqual(value.followed.map(page => page.url), [
    'https://example.com/people/alice',
    'https://example.com/people/bob',
  ])
  assert.equal(value.followed[0]?.title, 'Alice')
  assert.equal(value.followed[0]?.excerpt, 'Alice profile')
})

test('extracts markdown links and pipe tables when the provider returns text', () => {
  const markdown = `# Member index

[Alice](/people/alice) and [Bob](/people/bob), see [site](https://other.example/x).

| Name | Count |
| --- | --- |
| Alice | 12 |
| Bob | 8 |
`
  const extracted = extractMarkdown(markdown, 'https://example.com/people')
  assert.equal(extracted.title, 'Member index')
  assert.deepEqual(extracted.links.map(link => link.url), [
    'https://example.com/people/alice',
    'https://example.com/people/bob',
    'https://other.example/x',
  ])
  assert.deepEqual(extracted.tables, [[['Name', 'Count'], ['Alice', '12'], ['Bob', '8']]])
  assert.deepEqual(extracted.structured, [])
  assert.deepEqual(extractBody({ kind: 'text', content: markdown }, 'https://example.com/people').links.length, 3)
})

test('keeps only matching table rows plus the header', () => {
  const filtered = extractMarkdown(`| Year | Winner |\n| --- | --- |\n| 2023 | A |\n| 2024 | B |\n`, 'https://e.test', '2024')
  assert.deepEqual(filtered.tables, [[['Year', 'Winner'], ['2024', 'B']]])
  const html = '<table><tr><th>Year</th><th>Winner</th></tr><tr><td>2023</td><td>A</td></tr><tr><td>2024</td><td>B</td></tr></table>'
  assert.deepEqual(extractPage(html, 'https://e.test', '2024').tables, [[['Year', 'Winner'], ['2024', 'B']]])
})

test('detects next-page links by text, rel, and numeric sibling URLs', () => {
  const textPage = extractPage('<a href="/list15_2.htm">下一页</a>', 'https://example.com/list15_1.htm')
  assert.equal(detectNextPageUrl(textPage.links, 'https://example.com/list15_1.htm'), 'https://example.com/list15_2.htm')

  const relPage = extractPage('<a rel="next" href="/news?page=4">more</a>', 'https://example.com/news?page=3')
  assert.equal(detectNextPageUrl(relPage.links, 'https://example.com/news?page=3'), 'https://example.com/news?page=4')

  const numeric = extractPage('<a href="list15_2.htm">2</a><a href="list15_3.htm">3</a>', 'https://example.com/list15_1.htm')
  assert.equal(detectNextPageUrl(numeric.links, 'https://example.com/list15_1.htm'), 'https://example.com/list15_2.htm')
})

test('finds next-page anchors past the returned link cap', () => {
  const filler = Array.from({ length: 90 }, (_, index) => `<a href="/item/${index}">Item ${index}</a>`).join('')
  const html = `${filler}<div class="pagebox"><span>1</span><a href="/scroll-news/news2.html">2</a></div>`
  const extracted = extractPage(html, 'https://www.chinanews.com.cn/scroll-news/news1.html')
  assert.equal(extracted.links.length, 80)
  assert.equal(extracted.linksTruncated, true)
  assert.equal(extracted.nextPageUrl, 'https://www.chinanews.com.cn/scroll-news/news2.html')

  const textFiller = Array.from({ length: 90 }, (_, index) => `[Item ${index}](https://example.com/item/${index})`).join('\n')
  const markdown = `${textFiller}\n[下一页](https://example.com/list15_2.htm)`
  const fromMarkdown = extractMarkdown(markdown, 'https://example.com/list15_1.htm')
  assert.equal(fromMarkdown.links.length, 80)
  assert.equal(fromMarkdown.nextPageUrl, 'https://example.com/list15_2.htm')
})

test('extracts dates and validates date range arguments', () => {
  assert.deepEqual(extractDates('2025年1月2日 / 2024-12-31 / 2025/02/03'), ['2024-12-31', '2025-01-02', '2025-02-03'])
  assert.equal(parseExtractArgs({ url: 'https://example.com', paginate: true, date_from: '2025-01-01' }).date_from, '2025-01-01')
  assert.throws(() => parseExtractArgs({ url: 'https://example.com', date_to: '2025/01/01' }), /YYYY-MM-DD/u)
})

test('paginates old-style lists, merges tables, and stops before pages older than date_from', async () => {
  const tools: ToolDefinition[] = []
  const fetched: string[] = []
  const pages: Record<string, string> = {
    'https://example.com/list15_1.htm': '<title>Updates</title><a href="list15_2.htm">下一页</a>'
      + '<table><tr><th>Date</th><th>Title</th></tr><tr><td>2025-12-20</td><td>Current update</td></tr></table>',
    'https://example.com/list15_2.htm': '<a href="list15_3.htm">下一页</a>'
      + '<table><tr><th>Date</th><th>Title</th></tr><tr><td>2024-12-01</td><td>Old update</td></tr></table>',
    'https://example.com/list15_3.htm': '<table><tr><th>Date</th><th>Title</th></tr><tr><td>2023-01-01</td><td>Too old</td></tr></table>',
  }
  const ctx = {
    systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
    tools: {
      get: () => undefined,
      register: (tool: ToolDefinition) => { tools.push(tool); return () => {} },
    },
    web: {
      fetch: async (request: { url: string }): Promise<WebFetchResult> => {
        fetched.push(request.url)
        return {
          url: request.url,
          statusCode: 200,
          body: { kind: 'html', content: pages[request.url] ?? '<body>missing</body>' },
          truncated: false,
        }
      },
    },
  } as unknown as Context
  applyWebExtractTool(ctx, 60_000, 30_000)
  const tool = tools.find(candidate => candidate.name === 'web-extract')
  assert.ok(tool)

  const value = await tool.execute(
    { url: 'https://example.com/list15_1.htm', paginate: true, max_pages: 5, date_from: '2025-01-01', date_to: '2025-12-31' },
    { signal: new AbortController().signal } as ToolRunContext,
  ) as { tables: string[][][]; followed: { url: string }[] }

  assert.deepEqual(fetched, [
    'https://example.com/list15_1.htm',
    'https://example.com/list15_2.htm',
  ])
  assert.equal(value.followed.length, 1)
  assert.deepEqual(value.tables, [[['Date', 'Title'], ['2025-12-20', 'Current update']]])
})
