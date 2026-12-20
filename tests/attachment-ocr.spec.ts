import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  attachmentImageUrls,
  attachmentTextFromImages,
  attachedImageText,
  isAttachmentTimeout,
  isSufficientOcr,
  loadAttachmentImages,
  ocrCacheKey,
  visionAttachmentText,
} from '../apps/cli/src/attachment-ocr.ts'

/** A valid 1×1 PNG; OCR over it yields no legible text, which is fine here. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const IMAGE_URL = 'https://oss.example.test/coze/runner-preflight.png'
const GATEWAY = 'https://gateway.example.test/model/v1'
const PROMPT = `任务：读图。\n![附件 1](${IMAGE_URL})`

function pngResponse(): Response {
  return new Response(new Uint8Array(TINY_PNG), { status: 200, headers: { 'content-type': 'image/png' } })
}

function visionResponse(text: string): Response {
  return new Response(JSON.stringify({
    id: 'chatcmpl-1', object: 'chat.completion', model: 'default',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('attachmentImageUrls extracts markdown image URLs in order', () => {
  const urls = attachmentImageUrls(`a\n![附件 1](${IMAGE_URL})\nb\n![附件 2](https://x.example.test/b.png)`)
  assert.deepEqual(urls, [IMAGE_URL, 'https://x.example.test/b.png'])
})

test('a transient 5xx on the attachment download is retried once', async () => {
  const originalFetch = globalThis.fetch
  const requested: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    requested.push(url)
    if (url.includes('/chat/completions')) return visionResponse('')
    return requested.filter(entry => entry === IMAGE_URL).length === 1
      ? new Response('bad gateway', { status: 502 })
      : pngResponse()
  }) as typeof fetch
  try {
    const log: string[] = []
    const visionOptions = { baseurl: GATEWAY, key: 'test-key', model: 'default' }
    // Download succeeds on retry; OCR over the 1×1 PNG finds nothing and there
    // is no legible text, so the section is undefined — but no vision call.
    const result = await attachedImageText(PROMPT, visionOptions, line => log.push(line))
    // Download succeeds on retry; OCR over the 1×1 PNG is too thin, the vision
    // pre-pass returns no text, and neither failure is a download failure.
    assert.equal(result, undefined)
    assert.equal(requested.filter(entry => entry === IMAGE_URL).length, 2, 'exactly one retry')
    assert.ok(!log.some(line => line.startsWith('attachment read failed')), 'no download failure logged')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a dead attachment download falls back to vision read by URL', async () => {
  const originalFetch = globalThis.fetch
  const visionBodies: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as { messages: { content: { type: string; image_url?: { url: string } }[] }[] }
      visionBodies.push(body.messages[0]?.content.find(part => part.type === 'image_url')?.image_url?.url ?? '')
      return visionResponse('图中骰子总数为 5')
    }
    return new Response('bad gateway', { status: 502 })
  }) as typeof fetch
  try {
    const log: string[] = []
    const result = await attachedImageText(PROMPT, { baseurl: GATEWAY, key: 'test-key', model: 'default' }, line => log.push(line))
    assert.ok(log.some(line => line.includes('attachment read failed')), 'the download failure is logged')
    assert.ok(result?.includes('图中骰子总数为 5'), 'the vision transcription reaches the prompt section')
    assert.equal(visionBodies[0], IMAGE_URL, 'the gateway receives the original URL, not a data URL')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('when both the download and the vision fallback fail the section is undefined', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/chat/completions')) return new Response('model unavailable', { status: 503 })
    return new Response('bad gateway', { status: 502 })
  }) as typeof fetch
  try {
    const result = await attachedImageText(PROMPT, { baseurl: GATEWAY, key: 'test-key', model: 'default' }, () => {})
    assert.equal(result, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a download timeout stops waiting without aborting and drains the late response', async t => {
  const originalFetch = globalThis.fetch
  const late = Promise.withResolvers<Response>()
  let requestSignal: AbortSignal | null | undefined
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    requestSignal = init?.signal
    return await late.promise
  }) as typeof fetch
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const log: string[] = []
    const pending = loadAttachmentImages(PROMPT, line => log.push(line))
    await Promise.resolve()
    assert.equal(requestSignal ?? undefined, undefined, 'no timeout abort signal is passed')
    t.mock.timers.tick(20_000)
    assert.equal(await pending, undefined)
    assert.ok(log.some(line => line.includes('timed out after 20000ms')))
    const lateResponse = pngResponse()
    late.resolve(lateResponse)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(lateResponse.bodyUsed, true, 'late response body is still consumed')
  } finally {
    t.mock.timers.reset()
    globalThis.fetch = originalFetch
  }
})

test('a stalled vision request times out softly without aborting', async t => {
  const originalFetch = globalThis.fetch
  const late = Promise.withResolvers<Response>()
  let requestSignal: AbortSignal | null | undefined
  let visionStarted = false
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      visionStarted = true
      requestSignal = init?.signal
      return await late.promise
    }
    return pngResponse()
  }) as typeof fetch
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = visionAttachmentText(
      PROMPT,
      { baseurl: GATEWAY, key: 'test-key', model: 'default' },
      () => {},
    )
    for (let i = 0; i < 50 && !visionStarted; i += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(visionStarted, true, 'the vision request started')
    assert.equal(requestSignal ?? undefined, undefined, 'no timeout abort signal is passed')
    t.mock.timers.tick(25_000)
    await assert.rejects(pending, (error: unknown) =>
      isAttachmentTimeout(error) && /timed out after 25000ms/u.test(String(error)))
    const lateResponse = visionResponse('图中骰子总数为 5')
    late.resolve(lateResponse)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(lateResponse.bodyUsed, true, 'late response body is still consumed')
  } finally {
    t.mock.timers.reset()
    globalThis.fetch = originalFetch
  }
})

test('visionAttachmentText reuses a prepared download instead of fetching the image again', async () => {
  const originalFetch = globalThis.fetch
  let imageFetches = 0
  const visionBodies: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as { messages: { content: { type: string; image_url?: { url: string } }[] }[] }
      visionBodies.push(body.messages[0]?.content.find(part => part.type === 'image_url')?.image_url?.url ?? '')
      return visionResponse('图中骰子总数为 5')
    }
    imageFetches += 1
    assert.equal(init?.signal ?? undefined, undefined, 'download passes no abort signal')
    return pngResponse()
  }) as typeof fetch
  try {
    const prepared = loadAttachmentImages(PROMPT, () => {})
    const text = await visionAttachmentText(PROMPT, { baseurl: GATEWAY, key: 'test-key', model: 'default' }, () => {}, prepared)
    assert.ok(text.includes('图中骰子总数为 5'))
    assert.equal(imageFetches, 1, 'prepared download is reused')
    assert.ok(visionBodies[0]?.startsWith('data:image/png;base64,'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('isSufficientOcr uses the same visible-character bar as the vision pre-pass', () => {
  assert.equal(isSufficientOcr(undefined), false)
  assert.equal(isSufficientOcr('  \n\t '), false)
  assert.equal(isSufficientOcr('字'.repeat(59)), false)
  assert.equal(isSufficientOcr('字'.repeat(60)), true)
  // Whitespace does not count toward the bar.
  assert.equal(isSufficientOcr(`${'字'.repeat(60)}   \n`), true)
})

test('visionAttachmentText reads by URL when the download is dead', async () => {
  const originalFetch = globalThis.fetch
  const visionBodies: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as { messages: { content: { type: string; image_url?: { url: string } }[] }[] }
      visionBodies.push(body.messages[0]?.content.find(part => part.type === 'image_url')?.image_url?.url ?? '')
      return visionResponse('图中骰子总数为 5')
    }
    return new Response('bad gateway', { status: 502 })
  }) as typeof fetch
  try {
    const log: string[] = []
    const text = await visionAttachmentText(PROMPT, { baseurl: GATEWAY, key: 'test-key', model: 'default' }, line => log.push(line))
    assert.ok(text.includes('图中骰子总数为 5'))
    assert.equal(visionBodies[0], IMAGE_URL, 'the gateway receives the original URL, not a data URL')
    assert.ok(log.some(line => line.startsWith('attachment read failed')))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('visionAttachmentText throws on a prompt without attachments', async () => {
  await assert.rejects(
    () => visionAttachmentText('no images here', { baseurl: GATEWAY, key: 'test-key', model: 'default' }, () => {}),
    /no attachment images/,
  )
})

test('a transient 5xx on the vision call is retried and succeeds', async () => {
  const originalFetch = globalThis.fetch
  let visionAttempts = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      visionAttempts += 1
      return visionAttempts === 1
        ? new Response('bad gateway', { status: 502 })
        : visionResponse('图中骰子总数为 5')
    }
    return pngResponse()
  }) as typeof fetch
  try {
    const text = await visionAttachmentText(PROMPT, { baseurl: GATEWAY, key: 'test-key', model: 'default' }, () => {})
    assert.ok(text.includes('图中骰子总数为 5'))
    assert.equal(visionAttempts, 2, 'exactly one retry')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a 4xx from the vision route is not retried', async () => {
  const originalFetch = globalThis.fetch
  let visionAttempts = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      visionAttempts += 1
      return new Response('bad request', { status: 400 })
    }
    return pngResponse()
  }) as typeof fetch
  try {
    await assert.rejects(
      () => visionAttachmentText(PROMPT, { baseurl: GATEWAY, key: 'test-key', model: 'default' }, () => {}),
      /HTTP 400/,
    )
    assert.equal(visionAttempts, 1, 'no retry on a client error')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a cached vision result is reused without calling the gateway', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'dsh-vision-cache-'))
  const originalFetch = globalThis.fetch
  let visionCalls = 0
  let visionPrompt = ''
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      visionCalls += 1
      const body = JSON.parse(String(init?.body)) as { messages: { content: { type: string; text?: string }[] }[] }
      visionPrompt = body.messages[0]?.content.find(part => part.type === 'text')?.text ?? ''
      return visionResponse('图中骰子总数为 4')
    }
    return pngResponse()
  }) as typeof fetch
  try {
    const options = { baseurl: GATEWAY, key: 'test-key', model: 'default', cacheDir }
    const first = await visionAttachmentText(PROMPT, options, () => {})
    const second = await visionAttachmentText(PROMPT, options, () => {})
    assert.equal(first, '附件 1：\n图中骰子总数为 4')
    assert.equal(second, first)
    assert.equal(visionCalls, 1, 'the second call is served from the content cache')
    assert.match(visionPrompt, /倒影/u)
  } finally {
    globalThis.fetch = originalFetch
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('a cached OCR result is reused without running OCR or vision', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'dsh-ocr-cache-'))
  try {
    const cachedText = '缓存中的识别文字与数字 2026 '.repeat(5).trim()
    const image = { data: TINY_PNG, mediaType: 'image/png' as const, name: 'preflight.png' }
    await writeFile(path.join(cacheDir, `${ocrCacheKey(image.data)}.txt`), cachedText, 'utf8')
    const log: string[] = []
    const result = await attachmentTextFromImages(
      [image],
      { baseurl: GATEWAY, key: 'test-key', model: 'default' },
      line => log.push(line),
      cacheDir,
    )
    assert.equal(result, `附件 1：\n${cachedText}`)
    assert.deepEqual(log, [])
    assert.equal(ocrCacheKey(image.data), ocrCacheKey(Buffer.from(TINY_PNG)))
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
})
