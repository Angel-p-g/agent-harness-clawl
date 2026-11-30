import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import type { ToolDefinition } from '@dsh-mini/tools'
import { applyWebFetchTool, applyWebSearchTool, fetchBodyTextLength, WEB_FETCH_MIN_CONTENT_CHARS } from '../packages/web/tool-web/src/index.ts'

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

  assert.deepEqual(tools.map(tool => tool.name), ['web-search', 'web-fetch'])
  assert.deepEqual(sections, ['tool:web-search', 'tool:web-fetch'])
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
