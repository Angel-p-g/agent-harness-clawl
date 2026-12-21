import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import type { ToolExecution } from '@dsh-mini/tools'
import {
  executeWebImage,
  formatImageOutput,
  parseWebImageArgs,
  visionFromEnv,
} from '../packages/web/tool-web/src/image.ts'
import { upscalePngForVision } from '../packages/web/tool-web/src/image-upscale.ts'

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

test('web-image allows up to two follow-up reads with different prompts and reuses the downloaded bytes', async () => {
  let downloads = 0
  const prompts: string[] = []
  const agent = {}
  const deps = {
    fetch: async () => { downloads += 1; return pngResponse() },
    ocr: async () => '',
    vision: async (_image: unknown, prompt: string) => {
      prompts.push(prompt)
      return prompt === 'first' ? '分析过程被截断' : `最终答案 ${prompt}`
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
  assert.equal(second.text, '最终答案 second')
  const third = await executeWebImage(
    { url: 'https://img.example/chart.png', prompt: 'third' },
    exec(agent),
    deps,
  )
  assert.equal(third.text, '最终答案 third')
  assert.equal(downloads, 1)
  assert.deepEqual(prompts, ['first', 'second', 'third'])

  await assert.rejects(
    executeWebImage({ url: 'https://img.example/chart.png', prompt: 'fourth' }, exec(agent), deps),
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

test('web-image upgrades low-resolution variants immediately and reuses higher-resolution bytes', async () => {
  const agent = {}
  let downloads = 0
  const visionBytes: number[] = []
  const seenUrls: string[] = []
  const deps = {
    fetch: async (input: RequestInfo | URL) => {
      downloads += 1
      seenUrls.push(String(input))
      return new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png' } })
    },
    ocr: async () => '',
    vision: async (image: { data?: Uint8Array }, prompt: string) => {
      visionBytes.push(image.data?.byteLength ?? 0)
      return `answer ${prompt}`
    },
  }
  const first = await executeWebImage(
    { url: 'http://wx1.sinaimg.cn/middle/abc.jpg', prompt: 'middle' },
    exec(agent),
    deps,
  )
  assert.deepEqual(seenUrls, ['http://wx1.sinaimg.cn/original/abc.jpg'])
  assert.match(first.note ?? '', /高分辨率地址/u)
  const refreshed = await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/large/abc.jpg', prompt: 'large' },
    exec(agent),
    deps,
  )
  assert.equal(downloads, 1)
  assert.equal(visionBytes[1], PNG.byteLength)
  assert.equal(refreshed.text, 'answer large')
  const original = await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/original/abc.jpg', prompt: 'original' },
    exec(agent),
    deps,
  )
  assert.equal(original.text, 'answer original')
  await assert.rejects(
    executeWebImage({ url: 'https://wx1.sinaimg.cn/original/abc.jpg', prompt: 'extra' }, exec(agent), deps),
    /请勿重复抓取/u,
  )
})

test('web-image falls back to the original URL when upgraded variants fail and sends source headers', async () => {
  const seen: { url: string; headers: Headers }[] = []
  const result = await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/middle/abc.jpg' },
    exec({}),
    {
      fetch: async (input, init) => {
        const url = String(input)
        seen.push({ url, headers: new Headers(init?.headers) })
        if (url.includes('/original/') || url.includes('/large/')) return new Response('missing', { status: 404 })
        return pngResponse()
      },
      ocr: async () => '有效文字 '.repeat(30),
    },
  )
  assert.deepEqual(seen.map(call => call.url), [
    'https://wx1.sinaimg.cn/original/abc.jpg',
    'https://wx1.sinaimg.cn/large/abc.jpg',
    'https://wx1.sinaimg.cn/middle/abc.jpg',
  ])
  assert.equal(seen[0]?.headers.get('referer'), 'https://wx1.sinaimg.cn/')
  assert.match(seen[0]?.headers.get('user-agent') ?? '', /dsh-mini/u)
  assert.equal(result.method, 'ocr')
  assert.equal(result.note, undefined)
})

test('web-image canonicalizes signed transform variants without merging distinct images', async () => {
  const agent = {}
  let downloads = 0
  const deps = {
    fetch: async () => { downloads += 1; return pngResponse() },
    ocr: async () => '',
    vision: async (_image: unknown, prompt: string) => `answer ${prompt}`,
  }
  await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/middle/a.jpg?Expires=1&ssig=first', prompt: 'first' },
    exec(agent),
    deps,
  )
  await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/middle/a.jpg?Expires=2&ssig=second', prompt: 'second' },
    exec(agent),
    deps,
  )
  assert.equal(downloads, 1)
  await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/middle/b.jpg', prompt: 'distinct' },
    exec(agent),
    deps,
  )
  assert.equal(downloads, 2)
})

test('web-image surfaces a vision failure once instead of retrying or hiding it behind empty OCR', async () => {
  let visionCalls = 0
  await assert.rejects(
    executeWebImage(
      { url: 'https://img.example/truncated.png', prompt: '读榜单' },
      exec(),
      {
        fetch: async () => pngResponse(),
        ocr: async () => '',
        vision: async () => {
          visionCalls += 1
          throw new Error('视觉模型输出达到长度上限被截断，请用更短、更具体的问题重试一次')
        },
      },
    ),
    /视觉识别失败：.*长度上限.*更短、更具体/u,
  )
  assert.equal(visionCalls, 1)
})

test('web-image lists page image candidates with captions when given an HTML page URL', async () => {
  const html = '<html><body><header><img src="/logo.png" alt="Site"></header>'
    + '<main><figure><img src="../images/compare_acc.png" alt="accuracy chart">'
    + '<figcaption>Accuracy with L2 regularization or weight decay</figcaption></figure>'
    + '<img data-src="/images/other.png" alt="Other chart"></main></body></html>'
  const result = await executeWebImage(
    { url: 'https://www.fast.ai/posts/2018-07-02-adam-weight-decay.html', page: true },
    exec({}),
    {
      fetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    },
  )
  assert.equal(result.method, 'page')
  assert.match(result.text, /https:\/\/www\.fast\.ai\/images\/compare_acc\.png/u)
  assert.match(result.text, /Accuracy with L2 regularization or weight decay/u)
  assert.match(result.text, /https:\/\/www\.fast\.ai\/images\/other\.png/u)
  const rendered = formatImageOutput(result)
  assert.match(rendered, /^External web content/u)
  assert.match(rendered, /# Page image candidates/u)

  const agent = {}
  const deps = {
    fetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
  }
  await executeWebImage({ url: 'https://www.fast.ai/page', page: true }, exec(agent), deps)
  await assert.rejects(
    executeWebImage({ url: 'https://www.fast.ai/page', page: true }, exec(agent), deps),
    /已列出过候选图片链接/u,
  )
  await assert.rejects(
    executeWebImage({ url: 'https://img.example/chart.png', page: true }, exec({}), {
      fetch: async () => pngResponse(),
    }),
    /不是 HTML 页面/u,
  )
})

test('web-image validates arguments and renders the method header', () => {
  assert.deepEqual(parseWebImageArgs({ url: ' https://img.example/a.png ' }), { url: 'https://img.example/a.png' })
  assert.deepEqual(parseWebImageArgs({ url: 'https://page.example/a', page: true }), { url: 'https://page.example/a', page: true })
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
  const body = JSON.parse(String(calls[0]?.init.body)) as {
    max_tokens?: number
    temperature?: number
    messages?: { role?: string; content?: unknown }[]
  }
  assert.equal(body.messages?.[0]?.role, 'system')
  assert.equal(body.max_tokens, 4096)
  assert.equal(body.temperature, 0)
  assert.match(String(calls[0]?.init.body), /data:image\/png;base64,/u)
  assert.equal(visionFromEnv({} as NodeJS.ProcessEnv, fetchImpl), undefined)

  const reasoningOnly = visionFromEnv({
    DSH_VISION_BASE_URL: 'https://gateway.example/v1',
    DSH_VISION_MODEL: 'default',
    OPENAI_API_KEY: 'runner-secret',
  } as NodeJS.ProcessEnv, (async () => new Response(JSON.stringify({
    choices: [{ message: { content: '', reasoning_content: '很长的内部推理，但还没有给出最终答案' } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch)
  assert.ok(reasoningOnly)
  await assert.rejects(
    reasoningOnly({ url: 'https://img.example/a.png' }, '读图'),
    /未返回最终回答/u,
  )
})


test('web-image page candidates collapse size variants and keep the higher-resolution URL', async () => {
  const html = '<html><body>'
    + '<img src="/middle/abc.jpg" alt="low res">'
    + '<img src="/large/abc.jpg" alt="high res">'
    + '</body></html>'
  const result = await executeWebImage(
    { url: 'https://wx1.sinaimg.cn/page', page: true },
    exec({}),
    { fetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }) },
  )
  assert.match(result.text, /https:\/\/wx1\.sinaimg\.cn\/large\/abc\.jpg/u)
  assert.ok(!result.text.includes('/middle/abc.jpg'))
  assert.match(result.text, /high res/u)
})

test('web-image reports a failed vision call in the OCR fallback note', async () => {
  const result = await executeWebImage(
    { url: 'https://img.example/chart-fallback.png', prompt: '哪条曲线更高？' },
    exec(),
    {
      fetch: async () => pngResponse(),
      ocr: async () => '坐标轴刻度 '.repeat(20),
      vision: async () => { throw new Error('视觉模型请求超时') },
    },
  )
  assert.equal(result.method, 'ocr')
  assert.match(result.note ?? '', /视觉模型未能读取.*请求超时.*不要猜测/u)
})

test('upscalePngForVision enlarges small RGB charts and ignores tiny icons', () => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)])
  }
  const width = 64
  const height = 64
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.alloc(height * (width * 3 + 1))
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1)
    rows[row] = 0
    for (let x = 0; x < width; x += 1) {
      const pixel = row + 1 + x * 3
      rows[pixel] = x * 4
      rows[pixel + 1] = y * 4
      rows[pixel + 2] = 128
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  const upscaled = upscalePngForVision(png)
  assert.ok(upscaled !== undefined)
  assert.equal(upscaled.scale, 3)
  const output = Buffer.from(upscaled.data)
  assert.equal(output.readUInt32BE(16), width * 3)
  assert.equal(output.readUInt32BE(20), height * 3)
  assert.equal(upscalePngForVision(PNG), undefined)
})
