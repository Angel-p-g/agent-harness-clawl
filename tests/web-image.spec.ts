import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolExecution } from '@dsh-mini/tools'
import {
  executeWebImage,
  formatImageOutput,
  parseWebImageArgs,
  visionFromEnv,
} from '../packages/web/tool-web/src/image.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

function pngResponse(): Response {
  return new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png' } })
}

function exec(agent?: object): ToolExecution {
  return { signal: new AbortController().signal, agent } as unknown as ToolExecution
}

test('web-image downloads an image and returns sufficient local OCR without calling vision', async () => {
  let visionCalls = 0
  const result = await executeWebImage(
    { url: 'https://img.example/chart.png' },
    exec({}),
    {
      fetch: async () => pngResponse(),
      ocr: async () => '图表文字与数字 '.repeat(20),
      vision: async () => { visionCalls += 1; return 'should not be used' },
    },
  )
  assert.equal(result.method, 'ocr')
  assert.match(result.text, /图表文字/u)
  assert.equal(visionCalls, 0)
})

test('web-image uses vision when OCR is thin or a visual prompt is given', async () => {
  let receivedData = false
  const thin = await executeWebImage(
    { url: 'https://img.example/dice.png' },
    exec(),
    {
      fetch: async () => pngResponse(),
      ocr: async () => '噪声',
      vision: async (image) => { receivedData = image.data !== undefined; return '骰子总数为 5' },
    },
  )
  assert.equal(thin.method, 'vision')
  assert.equal(thin.text, '骰子总数为 5')
  assert.equal(receivedData, true)

  const prompted = await executeWebImage(
    { url: 'https://img.example/chart.png', prompt: '最高柱是多少？' },
    exec(),
    {
      fetch: async () => pngResponse(),
      ocr: async () => '1 2 3 '.repeat(50),
      vision: async (_image, prompt) => `回答：${prompt}`,
    },
  )
  assert.equal(prompted.method, 'vision')
  assert.match(prompted.text, /最高柱是多少/u)
})

test('web-image upgrades HTTP URLs under a proxy and drains redirects', async () => {
  const proxyNames = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'] as const
  const previous = Object.fromEntries(proxyNames.map(name => [name, process.env[name]]))
  for (const name of proxyNames) delete process.env[name]
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9'
  try {
    let redirectCancelled = false
    const redirectResponse = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]))
        controller.close()
      },
      cancel() {
        redirectCancelled = true
      },
    }), { status: 302, headers: { location: 'http://cdn.example/image.png' } })
    const seen: string[] = []
    const result = await executeWebImage(
      { url: 'http://img.example/start.png' },
      exec(),
      {
        fetch: async (input) => {
          seen.push(String(input))
          return seen.length === 1 ? redirectResponse : pngResponse()
        },
        ocr: async () => '有效文字 '.repeat(30),
      },
    )
    assert.deepEqual(seen, ['https://img.example/start.png', 'https://cdn.example/image.png'])
    assert.equal(redirectCancelled, false)
    assert.equal(redirectResponse.bodyUsed, true)
    assert.equal(result.method, 'ocr')
  } finally {
    for (const name of proxyNames) {
      const value = previous[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('web-image drains a non-OK response body instead of cancelling it', async () => {
  let cancelled = false
  let pulls = 0
  const response = new Response(new ReadableStream({
    pull(controller) {
      pulls += 1
      if (pulls <= 2) controller.enqueue(new Uint8Array([1]))
      else controller.close()
    },
    cancel() {
      cancelled = true
    },
  }), { status: 404 })

  await assert.rejects(
    executeWebImage(
      { url: 'https://img.example/missing.png' },
      exec(),
      { fetch: async () => response, ocr: async () => '' },
    ),
    /不要重复抓取同一 URL/u,
  )
  assert.equal(cancelled, false)
  assert.equal(response.bodyUsed, true)
  assert.equal(pulls, 3)
})

test('web-image falls back to vision by URL when the local download fails', async () => {
  let seenUrl = ''
  const result = await executeWebImage(
    { url: 'https://img.example/protected.png' },
    exec(),
    {
      fetch: async () => new Response('forbidden', { status: 403 }),
      ocr: async () => '',
      vision: async (image) => { seenUrl = image.url; return '远程识别文字' },
    },
  )
  assert.equal(result.method, 'vision')
  assert.equal(seenUrl, 'https://img.example/protected.png')
})

test('web-image fails neutrally without vision and refuses duplicate URLs', async () => {
  await assert.rejects(
    executeWebImage(
      { url: 'https://img.example/missing.png' },
      exec(),
      { fetch: async () => new Response('not found', { status: 404 }), ocr: async () => '' },
    ),
    /不要重复抓取同一 URL/u,
  )
  const agent = {}
  await executeWebImage(
    { url: 'https://img.example/once.png' },
    exec(agent),
    { fetch: async () => pngResponse(), ocr: async () => '有效文字 '.repeat(30) },
  )
  await assert.rejects(
    executeWebImage(
      { url: 'https://img.example/once.png' },
      exec(agent),
      { fetch: async () => pngResponse(), ocr: async () => '有效文字 '.repeat(30) },
    ),
    /请勿重复抓取/u,
  )
})

test('web-image allows one retry with a different prompt and reuses the downloaded bytes', async () => {
  let downloads = 0
  const prompts: string[] = []
  const agent = {}
  const deps = {
    fetch: async () => { downloads += 1; return pngResponse() },
    ocr: async () => '',
    vision: async (_image: unknown, prompt: string) => {
      prompts.push(prompt)
      return prompt === 'first' ? '分析过程被截断' : '最终答案 B'
    },
  }
  const first = await executeWebImage(
    { url: 'https://img.example/chart.png', prompt: 'first' },
    exec(agent),
    deps,
  )
  assert.equal(first.text, '分析过程被截断')
  const second = await executeWebImage(
    { url: 'https://img.example/chart.png#fragment', prompt: 'second' },
    exec(agent),
    deps,
  )
  assert.equal(second.text, '最终答案 B')
  assert.equal(downloads, 1)
  assert.deepEqual(prompts, ['first', 'second'])

  await assert.rejects(
    executeWebImage({ url: 'https://img.example/chart.png', prompt: 'third' }, exec(agent), deps),
    /请勿重复抓取/u,
  )
  const sameAgent = {}
  await executeWebImage(
    { url: 'https://img.example/same.png', prompt: 'same' },
    exec(sameAgent),
    deps,
  )
  await assert.rejects(
    executeWebImage({ url: 'https://img.example/same.png', prompt: 'same' }, exec(sameAgent), deps),
    /请勿重复抓取/u,
  )
})

test('web-image validates arguments and renders the method header', () => {
  assert.deepEqual(parseWebImageArgs({ url: ' https://img.example/a.png ' }), { url: 'https://img.example/a.png' })
  assert.throws(() => parseWebImageArgs({ url: 'file:///etc/passwd' }), /HTTP\(S\)/u)
  assert.throws(() => parseWebImageArgs({ url: 'https://user:pass@img.example/a.png' }), /credentials/u)
  const rendered = formatImageOutput({ url: 'https://img.example/a.png', method: 'ocr', text: '文字', note: '可能不完整' })
  assert.match(rendered, /^External web content/u)
  assert.match(rendered, /# Image \(ocr\)/u)
  assert.match(rendered, /可能不完整/u)
})

test('visionFromEnv uses the explicit route with OPENAI_API_KEY and sends a data URL', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return new Response(JSON.stringify({
      choices: [{ message: { content: '视觉识别结果' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const vision = visionFromEnv({
    DSH_VISION_BASE_URL: 'https://gateway.example/v1',
    DSH_VISION_MODEL: 'default',
    OPENAI_API_KEY: 'runner-secret',
  } as NodeJS.ProcessEnv, fetchImpl)
  assert.ok(vision)
  const text = await vision({ data: new Uint8Array(PNG), mediaType: 'image/png', url: 'https://img.example/a.png' }, '读图')
  assert.equal(text, '视觉识别结果')
  assert.equal(calls[0]?.url, 'https://gateway.example/v1/chat/completions')
  assert.equal(new Headers(calls[0]?.init.headers).get('authorization'), 'Bearer runner-secret')
  assert.match(String(calls[0]?.init.body), /data:image\/png;base64,/u)
  assert.equal(visionFromEnv({} as NodeJS.ProcessEnv, fetchImpl), undefined)
})
