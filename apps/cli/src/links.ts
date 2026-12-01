/** Link extraction, terminal rendering, and OS browser launch helpers. @module */
import { spawn } from 'node:child_process'

/** Markdown link or image, with an optional title. */
const LINK_PATTERN = /(!?)\[([^\]]*)\]\((?:<([^>]*)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(?:\s+["'][^"']*["'])?\)/gu
const URL_START = /https?:\/\//giu
const URL_STOP = /[\s<>"'`，。；：！？、（）【】《》〈〉「」『』“”‘’…—]/u
const FENCED_CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/gu
const INLINE_CODE = /(`[^`\n]*`)/gu
const TRAILING_PUNCTUATION = /[.,;:!?，。；：！？]+$/u
const NO_SPACE_AFTER = /[\s，。；：！？、,.!?;:）)\]】》」』”’]/u

/** Strip punctuation that belongs to prose rather than the URL itself. */
function trimUrlTail(value: string): string {
  let url = value.replace(TRAILING_PUNCTUATION, '')
  while (url.endsWith(')')) {
    const opens = url.match(/\(/gu)?.length ?? 0
    const closes = url.match(/\)/gu)?.length ?? 0
    if (closes <= opens) break
    url = url.slice(0, -1)
  }
  while (url.endsWith('）')) {
    const opens = url.match(/（/gu)?.length ?? 0
    const closes = url.match(/）/gu)?.length ?? 0
    if (closes <= opens) break
    url = url.slice(0, -1)
  }
  return url
}

/**
 * Extract every HTTP(S) URL from assistant text, preserving first-seen order
 * and discarding trailing Markdown/prose punctuation. This is intentionally
 * derived from what the user can see: it works with ordinary Markdown links,
 * autolinks, and bare URLs without asking the model for a hidden side channel.
 *
 * @param text - one assistant answer or a concatenation of answers.
 * @returns unique normalized URLs.
 */
export function extractUrls(text: string): string[] {
  const seen = new Set<string>()
  const urls: string[] = []
  const starts = new RegExp(URL_START.source, URL_START.flags)
  let match: RegExpExecArray | null
  while ((match = starts.exec(text)) !== null) {
    const start = match.index
    let end = start
    let depth = 0
    while (end < text.length) {
      const char = text[end]!
      if (char === '(') {
        depth++
        end++
        continue
      }
      if (char === ')') {
        if (depth === 0) break
        depth--
        end++
        continue
      }
      if (URL_STOP.test(char)) break
      end++
    }
    starts.lastIndex = Math.max(end, start + match[0].length)
    const candidate = trimUrlTail(text.slice(start, end))
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    if (seen.has(parsed.href)) continue
    seen.add(parsed.href)
    urls.push(parsed.href)
  }
  return urls
}

/**
 * Apply a transform outside fenced and inline code spans. Code spans are
 * masked with placeholders instead of splitting the text into segments: a
 * Markdown link whose label contains inline code (`[抖音号 `taoagou`](url)`)
 * spans a code boundary, and segment-wise splitting would skip it entirely.
 */
function transformProse(markdown: string, transform: (text: string) => string): string {
  const spans: string[] = []
  const masked = markdown.replace(FENCED_CODE, match => {
    spans.push(match)
    return `\u0000${spans.length - 1}\u0000`
  }).replace(INLINE_CODE, match => {
    spans.push(match)
    return `\u0000${spans.length - 1}\u0000`
  })
  return transform(masked).replace(/\u0000(\d+)\u0000/gu, (_match, index) => spans[Number(index)] ?? '')
}

/**
 * Make every HTTP(S) Markdown link print its full URL after the label. pi-tui
 * renders links as OSC 8 hyperlinks and hides the `(url)` when the terminal
 * advertises hyperlink support; appending an autolink keeps the URL visible
 * and selectable while the original label remains clickable. Images, code,
 * bare URLs, and links whose label already contains the URL are left alone.
 *
 * @param markdown - assistant Markdown before pi-tui parses it.
 * @returns Markdown with duplicated visible URL autolinks.
 */
export function withVisibleLinkUrls(markdown: string): string {
  return transformProse(markdown, text => text.replace(LINK_PATTERN, (match, image: string, label: string, angleHref: string | undefined, plainHref: string | undefined, offset: number, whole: string) => {
    if (image === '!') return match
    const href = (angleHref ?? plainHref ?? '').trim()
    if (!/^https?:\/\//iu.test(href) || label.includes(href)) return match
    const next = whole[offset + match.length] ?? ''
    return `${match} (<${href}>)${next === '' || NO_SPACE_AFTER.test(next) ? '' : ' '}`
  }))
}

/** One executable invocation with arguments. */
export interface CommandInvocation {
  readonly command: string
  readonly args: string[]
  readonly windowsVerbatimArguments?: true
}

/**
 * Resolve the platform's default-browser command without opening it. Windows
 * uses `start` through `cmd.exe`; the URL is explicitly quoted because `&` is
 * common in query strings and is a command separator to an unquoted cmd.
 *
 * @param platform - target platform, injectable for tests.
 * @param url - an HTTP(S) URL.
 * @returns the executable and arguments.
 */
export function browserCommand(platform: NodeJS.Platform, url: string): CommandInvocation {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('only HTTP(S) URLs can be opened')
  }
  if (platform === 'darwin') return { command: 'open', args: [parsed.href] }
  if (platform === 'win32') {
    const quoted = `"${parsed.href.replace(/"/gu, '%22')}"`
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', 'start', '""', quoted],
      windowsVerbatimArguments: true,
    }
  }
  return { command: 'xdg-open', args: [parsed.href] }
}

/**
 * Open a URL in the platform's default browser without waiting for it. The
 * child is detached so the TUI keeps running after the browser launches.
 *
 * @param url - an HTTP(S) URL.
 * @param platform - target platform, injectable for tests.
 * @returns a promise that settles once the launcher process has spawned.
 */
export async function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const command = browserCommand(platform, url)
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      detached: true,
      stdio: 'ignore',
      ...command.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {},
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/** Resolution of a `/open` or `/copy` argument against the turn's links. */
export type LinkTarget =
  | { kind: 'empty' }
  | { kind: 'list' }
  | { kind: 'url'; readonly url: string; readonly index: number }
  | { kind: 'usage' }

/**
 * Resolve a slash-command argument against the links referenced this turn.
 * Both `/open` and `/copy` share the numbering: an empty argument lists the
 * links, `<n>` selects the nth (1-based), and `last` selects the final one.
 *
 * @param argument - the trimmed text after the command name.
 * @param urls - links extracted from this turn's answers, in listed order.
 * @returns which action the caller should take.
 */
export function resolveLinkTarget(argument: string, urls: readonly string[]): LinkTarget {
  if (urls.length === 0) return { kind: 'empty' }
  if (argument.length === 0) return { kind: 'list' }
  if (argument === 'last') return { kind: 'url', url: urls.at(-1)!, index: urls.length }
  const url = /^\d+$/u.test(argument) ? urls[Number.parseInt(argument, 10) - 1] : undefined
  if (url === undefined) return { kind: 'usage' }
  return { kind: 'url', url, index: Number.parseInt(argument, 10) }
}

/**
 * Clipboard writers to try in order. Linux has no single default; Wayland and
 * X11 expose different tools, so the first available executable wins.
 *
 * @param platform - target platform, injectable for tests.
 * @returns candidate commands that read text from stdin.
 */
export function clipboardCommands(platform: NodeJS.Platform): CommandInvocation[] {
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }]
  if (platform === 'win32') return [{ command: 'clip', args: [] }]
  return [
    { command: 'wl-copy', args: [] },
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] },
  ]
}

/**
 * Copy text with the first available native clipboard writer. Callers can
 * fall back to an OSC 52 write when every candidate is missing or fails.
 *
 * @param text - selection to copy.
 * @param platform - target platform, injectable for tests.
 * @returns whether a native writer accepted the text.
 */
export async function copyToClipboard(text: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  for (const command of clipboardCommands(platform)) {
    const copied = await new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        resolve(value)
      }
      const child = spawn(command.command, command.args, { stdio: ['pipe', 'ignore', 'ignore'] })
      child.once('error', () => finish(false))
      child.once('close', code => finish(code === 0))
      child.stdin.on('error', () => finish(false))
      child.stdin.end(text)
    })
    if (copied) return true
  }
  return false
}
