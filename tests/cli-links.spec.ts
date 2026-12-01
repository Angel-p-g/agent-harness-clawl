import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Markdown, resetCapabilitiesCache, setCapabilityOverrides } from '@earendil-works/pi-tui'
import { browserCommand, clipboardCommands, copyToClipboard, extractUrls, resolveLinkTarget, withVisibleLinkUrls } from '../apps/cli/src/links.ts'
import { createMarkdownTheme, createPalette } from '../apps/cli/src/theme.ts'

test('extracts cited URLs in first-seen order and trims prose punctuation', () => {
  const text = [
    '据[游民星空报道](https://www.gamersky.com/news/202611/1.shtml)，另有 https://example.com/a?x=1。',
    '重复链接 https://www.gamersky.com/news/202611/1.shtml，以及（https://example.com/wiki/Foo_(bar)）。',
    '括号包裹 (https://example.com/wrapped)和正文，还有一个 https://example.com/tail)。',
    '代码里的 `https://example.com/code` 也会被识别。',
  ].join('\n')

  assert.deepEqual(extractUrls(text), [
    'https://www.gamersky.com/news/202611/1.shtml',
    'https://example.com/a?x=1',
    'https://example.com/wiki/Foo_(bar)',
    'https://example.com/wrapped',
    'https://example.com/tail',
    'https://example.com/code',
  ])
})

test('forces a visible URL after each Markdown link outside code', () => {
  const source = [
    '见[游民星空报道](https://www.gamersky.com/news/202611/1.shtml)和 <https://example.com/auto>。',
    '![图](https://example.com/image.png) 与 [已有链接](https://example.com/auto)。',
    '行内 `[代码](https://example.com/code)` 保持不变。',
    '```md',
    '[围栏](https://example.com/fenced)',
    '```',
  ].join('\n')

  const rendered = withVisibleLinkUrls(source)
  assert.match(rendered, /\[游民星空报道\]\(https:\/\/www\.gamersky\.com\/news\/202611\/1\.shtml\) \(<https:\/\/www\.gamersky\.com\/news\/202611\/1\.shtml>\) 和/u)
  assert.ok(rendered.includes('![图](https://example.com/image.png)'))
  assert.ok(!rendered.includes('https://example.com/auto> <https://example.com/auto>'))
  assert.ok(rendered.includes('`[代码](https://example.com/code)`'))
  assert.ok(rendered.includes('[围栏](https://example.com/fenced)'))
  assert.ok(!rendered.includes('<https://example.com/fenced>'))
})

test('a link whose label contains inline code still shows its URL', () => {
  const url = 'https://m.douyin.com/share/user/MS4wLjABAAAAthNk8HdGhwqzVYL-Rkhl-bO-jDtC45qHImGJ341ZnI8'
  const rendered = withVisibleLinkUrls(`- **主账号**：[抖音号 \`taoagou\`](${url})`)
  assert.match(rendered, /\(<https:\/\/m\.douyin\.com\/share\/user\/[^>]+>\)/u)
})

test('fenced code containing link syntax stays untouched when other links exist', () => {
  const url = 'https://example.com/real'
  const rendered = withVisibleLinkUrls(`看[真链接](${url})：

\`\`\`
[假链接](https://example.com/fake)
\`\`\``)
  assert.match(rendered, /\(<https:\/\/example\.com\/real>\)/u)
  assert.ok(rendered.includes('[假链接](https://example.com/fake)'))
  assert.ok(!rendered.includes('<https://example.com/fake>'))
})

test('keeps the URL visible when pi-tui emits an OSC 8 hyperlink', () => {
  setCapabilityOverrides({ hyperlinks: true })
  try {
    const markdown = new Markdown(
      '[游民星空报道](https://www.gamersky.com/news/202611/1.shtml)',
      0,
      0,
      createMarkdownTheme(createPalette('none')),
      undefined,
      { transform: withVisibleLinkUrls },
    )
    const rendered = markdown.render(80).join('\n')
    assert.match(rendered, /游民星空报道/u)
    assert.match(rendered, /https:\/\/www\.gamersky\.com\/news\/202611\/1\.shtml/u)
  } finally {
    setCapabilityOverrides({})
    resetCapabilitiesCache()
  }
})

test('selects the platform browser command without a shell', () => {
  const url = 'https://example.com/a?x=1&y=2'
  assert.deepEqual(browserCommand('darwin', url), { command: 'open', args: [url] })
  assert.deepEqual(browserCommand('linux', url), { command: 'xdg-open', args: [url] })

  const windows = browserCommand('win32', url)
  assert.equal(windows.command, 'cmd.exe')
  assert.deepEqual(windows.args.slice(0, 5), ['/d', '/s', '/c', 'start', '""'])
  assert.equal(windows.args[5], `"${url}"`)
  assert.equal(windows.windowsVerbatimArguments, true)

  assert.throws(() => browserCommand('linux', 'file:///etc/passwd'), /HTTP\(S\)/u)
  assert.throws(() => browserCommand('linux', 'javascript:alert(1)'), /HTTP\(S\)/u)
})

test('resolves /open and /copy targets against the turn links', () => {
  const urls = ['https://example.com/one', 'https://example.com/two']
  assert.deepEqual(resolveLinkTarget('', []), { kind: 'empty' })
  assert.deepEqual(resolveLinkTarget('anything', []), { kind: 'empty' })
  assert.deepEqual(resolveLinkTarget('', urls), { kind: 'list' })
  assert.deepEqual(resolveLinkTarget('1', urls), { kind: 'url', url: 'https://example.com/one', index: 1 })
  assert.deepEqual(resolveLinkTarget('2', urls), { kind: 'url', url: 'https://example.com/two', index: 2 })
  assert.deepEqual(resolveLinkTarget('last', urls), { kind: 'url', url: 'https://example.com/two', index: 2 })
  assert.deepEqual(resolveLinkTarget('0', urls), { kind: 'usage' })
  assert.deepEqual(resolveLinkTarget('99', urls), { kind: 'usage' })
  assert.deepEqual(resolveLinkTarget('first', urls), { kind: 'usage' })
})

test('selects native clipboard writers per platform', () => {
  assert.deepEqual(clipboardCommands('darwin'), [{ command: 'pbcopy', args: [] }])
  assert.deepEqual(clipboardCommands('win32'), [{ command: 'clip', args: [] }])
  assert.deepEqual(clipboardCommands('linux'), [
    { command: 'wl-copy', args: [] },
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] },
  ])
})

test('copies selection text through the first available native writer', { skip: process.platform !== 'linux' }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-clip-'))
  const destination = join(directory, 'clipboard.txt')
  writeFileSync(join(directory, 'wl-copy'), `#!/usr/bin/env bash\ncat > '${destination}'\n`, { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = `${directory}:${previousPath ?? ''}`
  try {
    assert.equal(await copyToClipboard('完整 URL https://example.com/a'), true)
    assert.equal(readFileSync(destination, 'utf8'), '完整 URL https://example.com/a')
  } finally {
    process.env.PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the wordmark uses a purple truecolor gradient and degrades cleanly', () => {
  const palette = createPalette('truecolor')
  const top = palette.logo('DSH', 0, 2)
  const bottom = palette.logo('DSH', 1, 2)
  assert.match(top, /\x1b\[38;2;\d+;\d+;\d+m/u)
  assert.notEqual(top, bottom)
  assert.match(createPalette('256').logo('DSH', 0, 1), /\x1b\[38;5;\d+m/u)
  assert.match(createPalette('16').logo('DSH', 0, 1), /\x1b\[(?:35|95)m/u)
  assert.equal(createPalette('none').logo('DSH', 0, 2), 'DSH')
})
