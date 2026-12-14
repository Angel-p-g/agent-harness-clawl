import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import type { ToolDefinition, ToolRunContext } from '@dsh-mini/tools'
import type { WebFetchResult } from '@dsh-mini/web'
import {
  applyWebEvidenceTool,
  applyWebExtractTool,
  applyWebFetchTool,
  applyWebSearchTool,
  classifyFetchPage,
  fetchBodyTextLength,
  fetchMetaFromResult,
  fetchMetaFromValue,
  WEB_FETCH_DUPLICATE_CONTENT_MESSAGE,
  WEB_FETCH_MIN_CONTENT_CHARS,
} from '../packages/web/tool-web/src/index.ts'

test('registers the web tools under kebab-case command names', () => {
  const tools: ToolDefinition[] = []
  const sections: string[] = []
  const ctx = {
    systemPrompt: {
      getSectionOrder: () => 0,
      section: (section: { name: string }) => {
        sections.push(section.name)
        return () => {}
      },
    },
    tools: {
      get: () => undefined,
      register: (tool: ToolDefinition) => {
        tools.push(tool)
        return () => {}
      },
    },
  } as unknown as Context

  applyWebSearchTool(ctx, 5, 10, 800, 30_000, true)
  applyWebFetchTool(ctx, 30_000, 200_000)
  applyWebEvidenceTool(ctx, 3, 3, 800, 30_000)
  applyWebExtractTool(ctx, 60_000, 30_000)

  assert.deepEqual(tools.map(tool => tool.name), ['web-search', 'web-fetch', 'web-evidence', 'web-extract'])
  assert.deepEqual(sections, ['tool:web-search', 'tool:web-fetch', 'tool:web-evidence', 'tool:web-extract'])
  const fetch = tools.find(tool => tool.name === 'web-fetch')
  assert.match(fetch?.description ?? '', /full page content/u)
  assert.match(fetch?.description ?? '', /verify facts/u)
  assert.match(fetch?.description ?? '', /multiple times in the same assistant turn/u)
  assert.equal(
    (fetch?.parameters as { properties?: Record<string, { type?: string }> } | undefined)?.properties?.max_chars?.type,
    'integer',
  )
  assert.match(
    (fetch?.parameters as { properties?: Record<string, { description?: string }> } | undefined)
      ?.properties?.max_chars?.description ?? '',
    /defaults to 4000/u,
  )
})

test('measures effective plain text instead of markup volume', () => {
  const shell = '<html><head><script>' + 'x'.repeat(5000) + '</script></head>'
    + '<body><h1>App shell</h1><div id="app"></div></body></html>'
  assert.ok(fetchBodyTextLength({ kind: 'html', content: shell }) < WEB_FETCH_MIN_CONTENT_CHARS)

  const padded = `<p>${'正'.repeat(299)}</p>`
  assert.equal(fetchBodyTextLength({ kind: 'html', content: padded }), 299)
  assert.equal(fetchBodyTextLength({ kind: 'html', content: `<p>${'正'.repeat(300)}</p>` }), 300)
  assert.equal(fetchBodyTextLength({ kind: 'text', content: '正文'.repeat(150) }), 300)
  assert.equal(fetchBodyTextLength({ kind: 'html', content: '&nbsp;'.repeat(500) }), 0)
})

function page(
  content: string,
  options: { kind?: 'html' | 'text'; statusCode?: number } = {},
): WebFetchResult {
  return {
    url: 'https://page.example/article',
    statusCode: options.statusCode ?? 200,
    body: { kind: options.kind ?? 'html', content },
    truncated: false,
  }
}

test('classifies page kinds without discarding the body', () => {
  assert.equal(classifyFetchPage(page('<form><input type="password"></form>')), 'login')
  assert.equal(classifyFetchPage(page('<p>请完成安全验证</p>')), 'captcha')
  assert.equal(classifyFetchPage(page('<p>Service unavailable</p>', { statusCode: 503 })), 'error')
  assert.equal(classifyFetchPage(page(`<article>${'正文'.repeat(200)}</article>`)), 'article')

  const table = [
    '| name | value |',
    '|---|---|',
    ...Array.from({ length: 6 }, (_, index) => `| row ${index} | value ${index} |`),
  ].join('\n')
  assert.equal(classifyFetchPage(page(table, { kind: 'text' })), 'table')
})

test('carries the page kind through fetch meta and replay validation', () => {
  const meta = fetchMetaFromValue(page('<p>请完成安全验证</p>'), 200_000) as Record<string, unknown>
  assert.equal(meta.pageKind, 'captcha')
  assert.equal(fetchMetaFromResult(meta)?.pageKind, 'captcha')
  assert.equal(fetchMetaFromResult({ url: 'https://page.example', statusCode: 200, truncated: false, pageKind: 'bogus' })?.pageKind, undefined)
})

function captureFetchTool(fetch: (request: { url: string }) => Promise<WebFetchResult>): ToolDefinition {
  const tools: ToolDefinition[] = []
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
  applyWebFetchTool(ctx, 30_000, 200_000)
  const [tool] = tools
  assert.ok(tool !== undefined)
  return tool
}

test('rejects a different URL that returns already-read content', async () => {
  const body = '正文内容'.repeat(100)
  const tool = captureFetchTool(async request => ({
    url: request.url,
    statusCode: 200,
    body: { kind: 'text', content: body },
    truncated: false,
  }))
  const exec = (agent: object): ToolRunContext => ({ agent, signal: new AbortController().signal }) as unknown as ToolRunContext
  const agent = {}

  await tool.execute({ url: 'https://a.example/one' }, exec(agent))
  await assert.rejects(tool.execute({ url: 'https://b.example/two' }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_DUPLICATE_CONTENT_MESSAGE)
    return true
  })
  await tool.execute({ url: 'https://b.example/two' }, exec({}))
})
