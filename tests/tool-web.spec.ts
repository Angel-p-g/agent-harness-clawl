import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import type { ToolDefinition, ToolRunContext } from '@dsh-mini/tools'
import { WebError } from '@dsh-mini/web'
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
  fetchStartChar,
  parseFetchArgs,
  WEB_FETCH_BLOCKED_MESSAGE,
  WEB_FETCH_DUPLICATE_CONTENT_MESSAGE,
  WEB_FETCH_DUPLICATE_MESSAGE,
  WEB_FETCH_HOST_RETRY_MESSAGE,
  WEB_FETCH_MIN_CONTENT_CHARS,
  WEB_FETCH_QUOTA_MESSAGE,
  WEB_FETCH_TIMEOUT_MESSAGE,
  WEB_FETCH_UNREACHABLE_PREFIX,
  formatFetchOutput,
  isApiEndpointUrl,
  markPageRead,
} from '../packages/web/tool-web/src/index.ts'
import { hasSufficientContent } from '../packages/web/tool-web/src/fetch.ts'
import { relaxSearchQuery } from '../packages/web/tool-web/src/search.ts'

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
  assert.match(
    (fetch?.parameters as { properties?: Record<string, { description?: string }> } | undefined)
      ?.properties?.start_char?.description ?? '',
    /start_char value from a truncation footer/u,
  )
})

test('multi-query web-search keeps results from successful siblings when another query fails', async () => {
  const tools: ToolDefinition[] = []
  const signals: AbortSignal[] = []
  let releaseSlow: ((result: { content?: string; sources: { url: string; title: string }[]; truncated: boolean }) => void) | undefined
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
      search: async (request: { query: string }, signal: AbortSignal) => {
        signals.push(signal)
        if (request.query === 'bad') throw new WebError('bad query', 'WEB_PROVIDER_ERROR')
        return await new Promise<{ content?: string; sources: { url: string; title: string }[]; truncated: boolean }>((resolve) => {
          releaseSlow = resolve
        })
      },
    },
  } as unknown as Context
  applyWebSearchTool(ctx, 5, 10, 800, 30_000, true)
  const tool = tools.find(candidate => candidate.name === 'web-search')
  assert.ok(tool)

  const pending = tool.execute(
    { queries: ['bad', 'slow'] },
    { signal: new AbortController().signal } as ToolRunContext,
  )
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(signals.length, 2)
  assert.equal(signals.some(signal => signal.aborted), false)
  assert.ok(releaseSlow !== undefined)
  releaseSlow({ content: 'slow answer', sources: [{ url: 'https://ok.example', title: 'OK' }], truncated: false })
  const result = await pending as { content?: string; sources: { url: string }[] }
  assert.deepEqual(result.sources.map(source => source.url), ['https://ok.example'])
  assert.match(result.content ?? '', /### slow\n\nslow answer/u)

  const failingTools: ToolDefinition[] = []
  const failingCtx = {
    systemPrompt: {
      getSectionOrder: () => 0,
      section: () => () => {},
    },
    tools: {
      get: () => undefined,
      register: (tool: ToolDefinition) => {
        failingTools.push(tool)
        return () => {}
      },
    },
    web: {
      search: async (request: { query: string }) => {
        throw new WebError(`${request.query} failed`, 'WEB_PROVIDER_ERROR')
      },
    },
  } as unknown as Context
  applyWebSearchTool(failingCtx, 5, 10, 800, 30_000, true)
  const failingTool = failingTools.find(candidate => candidate.name === 'web-search')
  assert.ok(failingTool)
  await assert.rejects(
    failingTool.execute({ queries: ['first', 'second'] }, { signal: new AbortController().signal } as ToolRunContext),
    /first failed/u,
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

function captureFetchTool(fetch: (request: { url: string }, signal?: AbortSignal, accept?: (result: WebFetchResult) => boolean) => Promise<WebFetchResult>): ToolDefinition {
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

test('continues a truncated page with start_char from the cached result', async () => {
  let fetches = 0
  const content = `OPENING_MARKER${'甲'.repeat(600)}UNIQUE_LATER_MARKER${'乙'.repeat(600)}`
  const tool = captureFetchTool(async request => {
    fetches += 1
    return {
      url: request.url,
      statusCode: 200,
      body: { kind: 'text', content },
      truncated: false,
    }
  })
  const exec = (agent: object): ToolRunContext => ({ agent, signal: new AbortController().signal }) as unknown as ToolRunContext
  const agent = {}
  const url = 'https://long.example/article'

  const first = await tool.execute({ url, max_chars: 800 }, exec(agent)) as WebFetchResult
  const firstText = formatFetchOutput(first, 800)
  assert.ok(firstText.length <= 800)
  const match = /start_char=(\d+)/u.exec(firstText)
  assert.ok(match !== null, `expected a continuation offset in: ${firstText}`)
  const offset = Number(match[1])
  assert.ok(offset > 0)
  assert.ok(!firstText.includes('UNIQUE_LATER_MARKER'))

  const second = await tool.execute({ url, max_chars: 800, start_char: offset }, exec(agent)) as WebFetchResult
  assert.equal(fetches, 1, 'continuation serves the cached page instead of refetching')
  const secondText = formatFetchOutput(second, 800, offset)
  assert.ok(secondText.includes('UNIQUE_LATER_MARKER'))
  assert.ok(!secondText.includes('OPENING_MARKER'))
  assert.ok(secondText.length <= 800)

  await assert.rejects(tool.execute({ url, start_char: content.length + 100 }, exec(agent)), /超出正文范围/u)
  await assert.rejects(tool.execute({ url }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_DUPLICATE_MESSAGE)
    return true
  })
})

test('serves a page first read by web-evidence from cache once, including fragment continuations', async () => {
  let fetches = 0
  const content = `EVIDENCE_START${'甲'.repeat(600)}EVIDENCE_LATER${'乙'.repeat(600)}`
  const cached: WebFetchResult = {
    url: 'https://long.example/page',
    statusCode: 200,
    body: { kind: 'text', content },
    truncated: false,
  }
  const tool = captureFetchTool(async () => {
    fetches += 1
    throw new Error('cached evidence page must not be refetched')
  })
  const exec = (agent: object): ToolRunContext => ({ agent, signal: new AbortController().signal }) as unknown as ToolRunContext
  const agent = {}
  const url = 'https://long.example/page'
  markPageRead(agent, url, cached)

  const first = await tool.execute({ url: `${url}#section`, max_chars: 800 }, exec(agent)) as WebFetchResult
  assert.equal(fetches, 0)
  assert.equal(first.body.content, content)
  const firstText = formatFetchOutput(first, 800)
  const match = /start_char=(\d+)/u.exec(firstText)
  assert.ok(match !== null, `expected a continuation offset in: ${firstText}`)
  const offset = Number(match[1])

  const second = await tool.execute({ url, max_chars: 800, start_char: offset }, exec(agent)) as WebFetchResult
  assert.equal(fetches, 0)
  assert.ok(formatFetchOutput(second, 800, offset).includes('EVIDENCE_LATER'))

  await assert.rejects(tool.execute({ url }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_DUPLICATE_MESSAGE)
    return true
  })
})

test('validates start_char arguments and keeps replay offsets bounded', () => {
  assert.equal(fetchStartChar({ start_char: 42 }), 42)
  assert.equal(fetchStartChar({ start_char: -1 }), 0)
  assert.equal(fetchStartChar(undefined), 0)
  assert.equal(parseFetchArgs({ url: 'https://x.example', start_char: 12 }).startChar, 12)
  assert.throws(() => parseFetchArgs({ url: 'https://x.example', start_char: -1 }), /start_char/u)
  assert.throws(() => parseFetchArgs({ url: 'https://x.example', start_char: 1.5 }), /start_char/u)
})

test('strips site navigation and footers from rendered page text and length checks', () => {
  const html = `<body><nav>${'首页 新闻 体育 财经 娱乐 '.repeat(20)}</nav>`
    + `<main><article><p>${'真正的正文内容。'.repeat(40)}</p></article></main>`
    + '<footer>版权所有 联系我们</footer></body>'
  const rendered = formatFetchOutput(page(html), 20_000)
  assert.ok(rendered.includes('真正的正文内容'))
  assert.ok(!rendered.includes('首页 新闻'))
  assert.ok(!rendered.includes('版权所有'))
  const shellOnly = `<body><nav>${'首页 菜单 '.repeat(100)}</nav><div id="app"></div></body>`
  assert.ok(fetchBodyTextLength({ kind: 'html', content: shellOnly }) < WEB_FETCH_MIN_CONTENT_CHARS)
  const wrapper = '<body><div class="header"><div class="headerContent">'
    + Array.from({ length: 40 }, (_, index) => `<a href="/menu-${index}.htm">栏目${index}</a>`).join(' ')
    + '</div></div><div class="main"><h1>本科生通知</h1>'
    + '通知列表正文</div></body>'
  const wrapped = formatFetchOutput(page(wrapper), 20_000)
  assert.ok(!wrapped.includes('栏目0'))
  assert.ok(wrapped.includes('本科生通知'))
})

test('fetch failure messages classify the cause and state the next action', () => {
  assert.match(WEB_FETCH_TIMEOUT_MESSAGE, /\[超时\].*不要重试同一 URL 或该域名下的其他页面/u)
  assert.match(WEB_FETCH_QUOTA_MESSAGE, /\[额度或频率受限\].*停止重复抓取/u)
  assert.match(WEB_FETCH_BLOCKED_MESSAGE, /\[登录墙\/反爬或访问受限\].*不要绕过登录、验证码或权限限制/u)
  assert.match(formatFetchOutput(page('<form><input type="password"></form>'), 20_000), /login wall.*switch to another public source/u)
  assert.match(formatFetchOutput(page('<p>请完成安全验证</p>'), 20_000), /verification wall.*switch to another public source/u)
})

test('maps timeout, quota, and blocked fetch chains to neutral no-retry hints', async () => {
  const run = async (leaf: WebError | WebError[]): Promise<string> => {
    const leaves = Array.isArray(leaf) ? leaf : [leaf]
    const tool = captureFetchTool(async () => {
      throw new WebError('all fetch providers failed', 'WEB_PROVIDER_ERROR', {
        cause: new AggregateError(leaves, 'all fetch providers failed'),
        fallbackable: false,
      })
    })
    try {
      await tool.execute({ url: 'https://blocked.example/page' }, { signal: new AbortController().signal } as ToolRunContext)
    } catch (error) {
      return (error as Error).message
    }
    throw new Error('expected fetch to fail')
  }
  assert.equal(await run(new WebError('timed out', 'WEB_FETCH_TIMEOUT')), WEB_FETCH_TIMEOUT_MESSAGE)
  assert.equal(await run(new WebError('Firecrawl error (HTTP 402): credits exhausted', 'WEB_PROVIDER_ERROR')), WEB_FETCH_QUOTA_MESSAGE)
  assert.equal(await run(new WebError('Jina Reader error (HTTP 403): forbidden', 'WEB_PROVIDER_ERROR')), WEB_FETCH_BLOCKED_MESSAGE)
  const mixed = await run([
    new WebError('Firecrawl error (HTTP 402): credits exhausted', 'WEB_PROVIDER_ERROR'),
    new WebError('unsupported content type: application/octet-stream', 'WEB_UNSUPPORTED_CONTENT_TYPE'),
  ])
  assert.notEqual(mixed, WEB_FETCH_QUOTA_MESSAGE)
  assert.match(mixed, new RegExp(WEB_FETCH_UNREACHABLE_PREFIX, 'u'))
  assert.match(mixed, /unsupported content type/u)
  assert.equal(await run([
    new WebError('provider A error (HTTP 429): rate limit', 'WEB_PROVIDER_ERROR'),
    new WebError('provider B error (HTTP 402): credits exhausted', 'WEB_PROVIDER_ERROR'),
  ]), WEB_FETCH_QUOTA_MESSAGE)
})

test('a successful same-host read or cached serve clears a stale failed-host block', async () => {
  let fetches = 0
  const tool = captureFetchTool(async (request) => {
    fetches += 1
    if (request.url.endsWith('/fail')) throw new WebError('timed out', 'WEB_FETCH_TIMEOUT')
    return {
      url: request.url,
      statusCode: 200,
      body: { kind: 'text', content: `FRESH_${fetches}${'甲'.repeat(400)}` },
      truncated: false,
    }
  })
  const exec = (agent: object): ToolRunContext => ({ agent, signal: new AbortController().signal }) as unknown as ToolRunContext
  const agent = {}
  await assert.rejects(tool.execute({ url: 'https://dove.example/fail' }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_TIMEOUT_MESSAGE)
    return true
  })
  await assert.rejects(tool.execute({ url: 'https://dove.example/other' }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_HOST_RETRY_MESSAGE)
    return true
  })
  const cached: WebFetchResult = {
    url: 'https://dove.example/cached',
    statusCode: 200,
    body: { kind: 'text', content: `CACHED_${'乙'.repeat(400)}` },
    truncated: false,
  }
  markPageRead(agent, cached.url, cached)
  const afterCache = await tool.execute({ url: 'https://dove.example/after-cache' }, exec(agent)) as WebFetchResult
  assert.equal(afterCache.statusCode, 200)

  const cacheOnly = {}
  markPageRead(cacheOnly, cached.url, cached)
  const failingAgain = captureFetchTool(async (request) => {
    if (request.url.endsWith('/fail2')) throw new WebError('timed out', 'WEB_FETCH_TIMEOUT')
    return {
      url: request.url,
      statusCode: 200,
      body: { kind: 'text', content: `ANOTHER_${'丙'.repeat(400)}` },
      truncated: false,
    }
  })
  await assert.rejects(failingAgain.execute({ url: 'https://dove.example/fail2' }, exec(cacheOnly)), /超时/u)
  await failingAgain.execute({ url: cached.url }, exec(cacheOnly))
  const fresh = await failingAgain.execute({ url: 'https://dove.example/after-cache' }, exec(cacheOnly)) as WebFetchResult
  assert.equal(fresh.statusCode, 200)
})

test('API endpoint failures neither poison the host nor inherit its block', async () => {
  const hits: string[] = []
  const tool = captureFetchTool(async (request) => {
    hits.push(request.url)
    if (request.url === 'https://site.example/api/v1/list' || request.url.endsWith('/fail')) {
      throw new WebError('timed out', 'WEB_FETCH_TIMEOUT')
    }
    return {
      url: request.url,
      statusCode: 200,
      body: { kind: 'text', content: `BODY_${hits.length}${'丁'.repeat(400)}` },
      truncated: false,
    }
  })
  const exec = (agent: object): ToolRunContext => ({ agent, signal: new AbortController().signal }) as unknown as ToolRunContext
  const agent = {}
  await assert.rejects(
    tool.execute({ url: 'https://site.example/api/v1/list' }, exec(agent)),
    (error: unknown) => { assert.equal((error as Error).message, WEB_FETCH_TIMEOUT_MESSAGE); return true },
  )
  const page = await tool.execute({ url: 'https://site.example/page' }, exec(agent)) as WebFetchResult
  assert.equal(page.statusCode, 200, 'an API failure must not poison the host for pages')
  await assert.rejects(
    tool.execute({ url: 'https://site.example/fail' }, exec(agent)),
    (error: unknown) => { assert.equal((error as Error).message, WEB_FETCH_TIMEOUT_MESSAGE); return true },
  )
  await assert.rejects(tool.execute({ url: 'https://site.example/other' }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_HOST_RETRY_MESSAGE)
    return true
  })
  const api = await tool.execute({ url: 'https://site.example/api/v2/detail' }, exec(agent)) as WebFetchResult
  assert.equal(api.statusCode, 200, 'an API endpoint bypasses a page-failure host block')
  assert.deepEqual(hits, [
    'https://site.example/api/v1/list',
    'https://site.example/page',
    'https://site.example/fail',
    'https://site.example/api/v2/detail',
  ])
})

test('isApiEndpointUrl recognizes API paths and api hosts only', () => {
  assert.equal(isApiEndpointUrl('https://www.zhihu.com/api/v4/members/x/answers'), true)
  assert.equal(isApiEndpointUrl('https://api.github.com/repos/a/b'), true)
  assert.equal(isApiEndpointUrl('https://www.zhihu.com/question/123'), false)
  assert.equal(isApiEndpointUrl('https://www.zhihu.com/apiary-guide'), false)
  assert.equal(isApiEndpointUrl('not a url'), false)
})

test('resolves relative image and link URLs against the fetched page URL', () => {
  const result: WebFetchResult = {
    url: 'https://www.fast.ai/posts/2018-07-02-adam-weight-decay.html',
    statusCode: 200,
    body: {
      kind: 'html',
      content: '<article><p><a href="../docs/start.html">start</a></p>'
        + '<figure><p><img src="../images/compare_acc.png" alt="accuracy chart"></p>'
        + '<figcaption>Accuracy with L2 regularization or weight decay</figcaption></figure>'
        + `<p>${'正文内容。'.repeat(80)}</p></article>`,
    },
    truncated: false,
  }
  const output = formatFetchOutput(result, 20_000)
  assert.match(output, /!\[accuracy chart\]\(https:\/\/www\.fast\.ai\/images\/compare_acc\.png\)/u)
  assert.match(output, /\[start\]\(https:\/\/www\.fast\.ai\/docs\/start\.html\)/u)
  assert.ok(!output.includes('../images/compare_acc.png'))
})


test('surfaces pagination controls before long page content and resolves their URLs', () => {
  const html = `<div class="content"><p>${'正文内容。'.repeat(500)}</p></div>`
    + '<div id="wp_paging_w27"><ul class="wp_paging">'
    + '<span class="per_page">每页 6 记录</span>'
    + '<span class="all_count">总共 924 记录</span>'
    + '<a class="next" href="/cs/list2.htm">下一页</a>'
    + '<a class="last" href="/cs/list154.htm">尾页</a>'
    + '<span class="pages">页码 1/154</span>'
    + '</ul></div>'
  const output = formatFetchOutput(page(html), 1200)
  assert.match(output, /\[页面导航\].*924/u)
  assert.match(output, /1\/154/u)
  assert.match(output, /https:\/\/page\.example\/cs\/list2\.htm/u)
  assert.match(output, /https:\/\/page\.example\/cs\/list154\.htm/u)
  assert.ok(output.indexOf('[页面导航]') < output.indexOf('正文内容'))
})

test('rejects short cookie-consent interstitials while keeping ordinary pages', () => {
  const consent = 'Before you continue to YouTube\nWe use cookies and similar technologies to improve your experience.\nAccept all\nReject all\nManage cookie preferences\n'.repeat(4)
  assert.equal(hasSufficientContent(page(consent, { kind: 'text' })), false)
  assert.equal(hasSufficientContent(page('<html><body><p>Before you continue to our site. Accept all cookies. We use cookies.</p></body></html>')), false)
  const article = `We use cookies in this research. ${'正文内容。'.repeat(200)}`
  assert.equal(hasSufficientContent(page(article, { kind: 'text' })), true)
})

test('retries an alternate provider when another URL returns a duplicate template body', async () => {
  const duplicate = 'SAME_TEMPLATE_' + '模板内容'.repeat(120)
  const fresh = 'FRESH_CONTENT_' + '新正文'.repeat(120)
  const rejectedDuplicate: boolean[] = []
  const tool = captureFetchTool(async (request, _signal, accept) => {
    if (request.url.endsWith('/one')) {
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: duplicate }, truncated: false }
    }
    if (request.url.endsWith('/two')) {
      const candidate: WebFetchResult = {
        url: request.url, statusCode: 200, body: { kind: 'text', content: duplicate }, truncated: false,
      }
      rejectedDuplicate.push(accept?.(candidate) ?? true)
      throw new WebError('all fetch providers failed', 'WEB_PROVIDER_ERROR', {
        cause: new AggregateError([
          new WebError('provider returned insufficient content', 'WEB_FETCH_INSUFFICIENT_CONTENT'),
        ], 'all fetch providers failed'),
        fallbackable: false,
      })
    }
    const duplicateCandidate: WebFetchResult = {
      url: request.url, statusCode: 200, body: { kind: 'text', content: duplicate }, truncated: false,
    }
    assert.equal(accept?.(duplicateCandidate), false)
    const freshCandidate: WebFetchResult = {
      url: request.url, statusCode: 200, body: { kind: 'text', content: fresh }, truncated: false,
    }
    assert.equal(accept?.(freshCandidate), true)
    return freshCandidate
  })
  const exec = (agent: object): ToolRunContext => ({ agent, signal: new AbortController().signal }) as unknown as ToolRunContext
  const agent = {}
  await tool.execute({ url: 'https://a.example/one' }, exec(agent))
  await assert.rejects(tool.execute({ url: 'https://b.example/two' }, exec(agent)), (error: unknown) => {
    assert.equal((error as Error).message, WEB_FETCH_DUPLICATE_CONTENT_MESSAGE)
    return true
  })
  assert.deepEqual(rejectedDuplicate, [false])
  const fallback = await tool.execute({ url: 'https://b.example/three' }, exec(agent)) as WebFetchResult
  assert.equal(fallback.body.content, fresh)
})

test('web-search relaxes a zero-result query once and falls back to the result', async () => {
  const queries: string[] = []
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
    web: {
      search: async (request: { query: string }) => {
        queries.push(request.query)
        if (request.query === '"foo🌸"') return { sources: [], truncated: false }
        return { sources: [{ url: 'https://ok.example/recovered', title: 'Recovered' }], truncated: false }
      },
    },
  } as unknown as Context
  applyWebSearchTool(ctx, 5, 10, 800, 30_000, true)
  const tool = tools.find(candidate => candidate.name === 'web-search')
  assert.ok(tool)
  const result = await tool.execute(
    { queries: ['"foo🌸"'] },
    { signal: new AbortController().signal } as ToolRunContext,
  ) as { sources: { url: string }[] }
  assert.deepEqual(queries, ['"foo🌸"', 'foo'])
  assert.deepEqual(result.sources.map(source => source.url), ['https://ok.example/recovered'])
  assert.equal(relaxSearchQuery('plain query'), undefined)
  assert.equal(relaxSearchQuery('site:a.example "quoted" 🌸'), 'quoted')
})
