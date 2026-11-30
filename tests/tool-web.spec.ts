import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import type { ToolDefinition } from '@dsh-mini/tools'
import { applyWebFetchTool, applyWebSearchTool } from '../packages/web/tool-web/src/index.ts'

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
})
