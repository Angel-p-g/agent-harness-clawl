import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyContentType,
  decodeResponseText,
  isAllowedRedirect,
  parseCharset,
  resolveCookieHeader,
  sniffDocumentCharset,
} from '../packages/web/web-fetch-http/src/policy.ts'

const GBK_ZHONGWEN = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])

test('classifies extension-named legacy pages when content type is missing or octet-stream', () => {
  assert.equal(classifyContentType(null, new URL('https://portal.example/list.psp')), 'html')
  assert.equal(classifyContentType('application/octet-stream', new URL('https://portal.example/a.htm')), 'html')
  assert.equal(classifyContentType('application/octet-stream', new URL('https://portal.example/a.pdf')), undefined)
  assert.equal(classifyContentType('text/html; charset=GBK'), 'html')
})

test('allows only same-origin and http-to-https same-host redirects', () => {
  assert.equal(isAllowedRedirect(new URL('http://a.example/x'), new URL('https://a.example/y')), true)
  assert.equal(isAllowedRedirect(new URL('http://a.example:80/x'), new URL('https://a.example:443/y')), true)
  assert.equal(isAllowedRedirect(new URL('https://a.example/x'), new URL('http://a.example/y')), false)
  assert.equal(isAllowedRedirect(new URL('http://a.example/x'), new URL('https://b.example/y')), false)
  assert.equal(isAllowedRedirect(new URL('http://a.example:8080/x'), new URL('https://a.example:8443/y')), false)
})

test('parses charset and sniffs meta or XML declarations', () => {
  assert.equal(parseCharset('text/html; charset="GBK"'), 'gbk')
  assert.equal(parseCharset('text/html'), undefined)
  const meta = new TextEncoder().encode('<html><head><meta http-equiv="Content-Type" content="text/html; charset=gbk"></head>')
  assert.equal(sniffDocumentCharset(meta), 'gbk')
  const xml = new TextEncoder().encode('<?xml version="1.0" encoding="GB2312"?><root/>')
  assert.equal(sniffDocumentCharset(xml), 'gb2312')
})

test('decodes GBK bytes with declared meta charset, header charset, or fallback', () => {
  const declared = new TextEncoder().encode(`<meta charset="gbk">`)
  const page = new Uint8Array([...declared, ...GBK_ZHONGWEN])
  assert.equal(decodeResponseText(page, undefined, false), '<meta charset="gbk">中文')
  assert.equal(decodeResponseText(GBK_ZHONGWEN, 'gbk', false), '中文')
  assert.equal(decodeResponseText(GBK_ZHONGWEN, undefined, false), '中文')
  assert.equal(decodeResponseText(GBK_ZHONGWEN, 'utf-8', false), '中文')
})

test('resolveCookieHeader picks the most specific host suffix and ignores malformed input', () => {
  const map = JSON.stringify({
    'example.com': 'a=1',
    'zhihu.com': 'z_c0=zhihu',
    '.weibo.com': 'SUB=weibo',
    'bad': 42,
  })
  assert.equal(resolveCookieHeader(new URL('https://www.zhihu.com/question/1'), map), 'z_c0=zhihu')
  assert.equal(resolveCookieHeader(new URL('https://m.weibo.com/u/1'), map), 'SUB=weibo')
  assert.equal(resolveCookieHeader(new URL('https://news.example.com/a'), map), 'a=1')
  assert.equal(resolveCookieHeader(new URL('https://notzhihu.com/a'), map), undefined)
  assert.equal(resolveCookieHeader(new URL('https://www.zhihu.com/'), 'not json'), undefined)
  assert.equal(resolveCookieHeader(new URL('https://www.zhihu.com/'), undefined), undefined)
})
