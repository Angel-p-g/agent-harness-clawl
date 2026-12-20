/**
 * URL validation, content-type classification, and charset resolution for the
 * local HTTP(S) fetch provider — the pure, network-free half. The provider's
 * `fetch()` composes these with transport (redirect following, byte caps,
 * decoding).
 *
 * @module @dsh-mini/web-fetch-http/policy
 */

import { WebError } from '@dsh-mini/web'

/** Maximum accepted request URL length enforced by the fetch provider. */
export const WEB_FETCH_MAX_URL_LENGTH = 2048

/** The body kinds this provider decodes. */
export type FetchableKind = 'html' | 'text'

/**
 * Parse a request URL and enforce network-independent transport restrictions:
 * HTTP(S) only and no embedded credentials. The provider applies this before
 * resolving a destination.
 *
 * @param input - the raw URL string from the fetch request.
 * @returns the parsed `URL`.
 */
export function parseFetchUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  return url
}

/**
 * Validate a request URL against the provider's complete pre-network policy:
 * bounded length plus the restrictions enforced by {@link parseFetchUrl}.
 * Public-address resolution and connection pinning run after this check.
 *
 * @param input - the raw URL string from the fetch request.
 * @returns the parsed `URL`.
 */
export function validateFetchUrl(input: string): URL {
  if (input.length > WEB_FETCH_MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum length of ${WEB_FETCH_MAX_URL_LENGTH}`, 'WEB_INVALID_URL')
  }
  return parseFetchUrl(input)
}

/**
 * Two URLs are same-origin when scheme, hostname, and port match. A redirect
 * that crosses origins is refused so each new origin requires a fresh tool call.
 *
 * @param a - one of the two URLs to compare.
 * @param b - the other URL to compare.
 * @returns true when `a` and `b` share scheme, hostname, and port.
 */
export function isSameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port
}

/** Whether a redirect may be followed: same origin, or an HTTP→HTTPS upgrade of the same host. */
export function isAllowedRedirect(from: URL, to: URL): boolean {
  if (isSameOrigin(from, to)) return true
  if (from.protocol !== 'http:' || to.protocol !== 'https:') return false
  if (from.hostname !== to.hostname) return false
  const fromPort = from.port === '' ? '80' : from.port
  const toPort = to.port === '' ? '443' : to.port
  return fromPort === '80' && toPort === '443'
}

/**
 * Classify a response `Content-Type` into a decodable body kind, or `undefined`
 * for an unsupported (e.g. binary) type. `text/html` and `application/xhtml+xml`
 * are `html`; other `text/*` plus a few structured text types are `text`.
 *
 * @param contentType - the raw `Content-Type` header, or `null` when the
 *   response carries none (unsupported).
 * @returns the decodable kind, or `undefined` for an unsupported type.
 */
export function classifyContentType(contentType: string | null, url?: URL): FetchableKind | undefined {
  const mime = (contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime.startsWith('text/')) return 'text'
  if (mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json') || mime.endsWith('+xml')) return 'text'
  // Legacy portal servers sometimes omit Content-Type or send octet-stream for
  // server-rendered pages such as .psp; the extension still names HTML.
  if ((mime === '' || mime === 'application/octet-stream') && url !== undefined
    && /\.(?:psp|html?|xhtml|shtml)$/iu.test(url.pathname)) return 'html'
  return undefined
}

/**
 * Extract the lower-cased `charset` parameter from a response `Content-Type`.
 *
 * @param contentType - the raw header, or `null` when absent.
 * @returns the charset parameter, or `undefined` when none is declared.
 */
export function parseCharset(contentType: string | null): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')
  return match?.[1]?.trim().toLowerCase()
}

/**
 * Resolve the declared charset, defaulting to UTF-8 when absent. A malformed
 * comma- or whitespace-joined declaration containing a UTF-8 label uses a fatal
 * UTF-8 decoder; other unsupported declarations throw `WEB_UNSUPPORTED_CONTENT_TYPE`.
 * UTF-8 recovery is a preference, not proof of the original encoding.
 *
 * @param charset - the declared charset parameter, or `undefined` to default.
 * @returns a decoder; callers must report fatal decoding failures and flush at
 *   EOF unless they deliberately truncated the bytes.
 */
export function decoderForCharset(charset: string | undefined): TextDecoder {
  const declared = charset ?? 'utf-8'
  try {
    return new TextDecoder(declared)
  } catch (error: unknown) {
    if (declared.split(/[\s,]+/).some(isUtf8Label)) return new TextDecoder('utf-8', { fatal: true })
    throw new WebError(`unsupported charset "${declared}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE', { cause: error })
  }
}

/** Whether a label names UTF-8, including its standard aliases. */
function isUtf8Label(label: string): boolean {
  try {
    return new TextDecoder(label).encoding === 'utf-8'
  } catch (_error: unknown) {
    // An unsupported label does not authorize UTF-8 recovery.
    return false
  }
}

/** Read the charset declared in an HTML/XML head without guessing from body text. */
export function sniffDocumentCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096))
  const meta = /<meta\b[^>]*?charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/iu.exec(head)
  if (meta?.[1] !== undefined) return meta[1].toLowerCase()
  const xml = /<\?xml\b[^>]*?encoding\s*=\s*["']([a-zA-Z0-9._-]+)["']/iu.exec(head)
  if (xml?.[1] !== undefined) return xml[1].toLowerCase()
  return undefined
}

/**
 * Decode response bytes using the header charset, then a charset declared by the
 * document itself, then UTF-8 and GB18030. Legacy Chinese portals often serve
 * GBK/GB2312 bytes with no charset header; a UTF-8 decoder would otherwise turn
 * the whole page into replacement characters while still looking non-empty.
 */
export function decodeResponseText(
  bytes: Uint8Array,
  headerCharset: string | undefined,
  truncatedByBytes: boolean,
): string {
  const sniffed = sniffDocumentCharset(bytes)
  const labels: string[] = []
  const add = (label: string | undefined): void => {
    if (label !== undefined && !labels.includes(label)) labels.push(label)
  }
  add(headerCharset)
  add(sniffed)
  if (headerCharset === undefined || labels.includes('utf-8') || labels.includes('utf8')) add('utf-8')
  add('gb18030')

  let firstError: unknown
  for (const label of labels) {
    let decoder: TextDecoder
    try {
      decoder = decoderForCharset(label)
    } catch (error: unknown) {
      firstError ??= error
      continue
    }
    try {
      if (decoder.encoding === 'utf-8') {
        // Fatal UTF-8 catches header-less GBK; a byte-cap cut leaves an incomplete tail.
        const utf8 = new TextDecoder('utf-8', { fatal: true })
        return utf8.decode(bytes, { stream: truncatedByBytes })
      }
      return decoder.decode(bytes)
    } catch (error: unknown) {
      firstError ??= error
    }
  }
  if (firstError instanceof WebError) throw firstError
  throw new WebError(
    'response body could not be decoded with its declared or detected charset',
    'WEB_UNSUPPORTED_CONTENT_TYPE',
    { cause: firstError },
  )
}

/**
 * Pick the most specific host-suffix cookie value from a JSON map in an
 * environment variable. Malformed JSON or non-string values are ignored, and
 * values are never logged or copied into errors.
 */
export function resolveCookieHeader(url: URL, rawEnv: string | undefined): string | undefined {
  const raw = rawEnv?.trim()
  if (raw === undefined || raw === '') return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const host = url.hostname.toLowerCase()
  let bestKey = ''
  let bestValue: string | undefined
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const suffix = key.trim().toLowerCase().replace(/^\./, '')
    if (suffix === '') continue
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      if (suffix.length > bestKey.length) {
        bestKey = suffix
        bestValue = value.trim()
      }
    }
  }
  return bestValue
}
