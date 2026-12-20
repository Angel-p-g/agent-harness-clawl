import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatPaperOutput,
  parsePaperArgs,
  searchAcademic,
} from '../packages/web/tool-web/src/paper.ts'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('resolves a DOI through OpenAlex with normalized metadata', async () => {
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return json({
      id: 'https://openalex.org/W123',
      doi: 'https://doi.org/10.1000/ABC',
      display_name: 'A Useful Paper',
      publication_year: 2024,
      cited_by_count: 17,
      type: 'article',
      authorships: [{ author: { display_name: 'Alice Zhang' } }],
      primary_location: { source: { display_name: 'Journal of Tests' } },
    })
  }) as typeof fetch

  const result = await searchAcademic({ doi: '10.1000/abc' }, { fetch: fetchImpl, env: {} as NodeJS.ProcessEnv })
  assert.equal(calls.length, 1)
  assert.match(calls[0]!, /openalex\.org\/works\/doi:10\.1000%2Fabc/u)
  assert.deepEqual(result.works, [{
    title: 'A Useful Paper',
    authors: ['Alice Zhang'],
    year: 2024,
    venue: 'Journal of Tests',
    doi: '10.1000/ABC',
    url: 'https://openalex.org/W123',
    citedBy: 17,
    type: 'article',
    source: 'openalex',
  }])
})

test('falls back from OpenAlex to Crossref for a DOI', async () => {
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('openalex')) return new Response('down', { status: 503 })
    return json({
      message: {
        title: ['Crossref Paper'],
        author: [{ given: 'Bob', family: 'Li' }],
        issued: { 'date-parts': [[2023, 5]] },
        DOI: '10.2000/xyz',
        URL: 'https://doi.org/10.2000/xyz',
        'is-referenced-by-count': 4,
        type: 'journal-article',
        'container-title': ['Nature Tests'],
      },
    })
  }) as typeof fetch

  const result = await searchAcademic({ doi: '10.2000/xyz' }, { fetch: fetchImpl, env: {} as NodeJS.ProcessEnv })
  assert.deepEqual(calls.map(url => new URL(url).host), ['api.openalex.org', 'api.crossref.org'])
  assert.equal(result.works[0]?.source, 'crossref')
  assert.equal(result.works[0]?.year, 2023)
  assert.deepEqual(result.works[0]?.authors, ['Bob Li'])
  assert.equal(result.works[0]?.venue, 'Nature Tests')
})

test('author queries return separate author metadata and citation records', async () => {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/authors?')) {
      return json({
        results: [{
          display_name: '张三',
          orcid: 'https://orcid.org/0000-0001-2345-6789',
          works_count: 120,
          cited_by_count: 5000,
          summary_stats: { h_index: 42 },
          last_known_institutions: [{ display_name: '示例大学计算机学院' }],
          affiliations: [{ institution: { display_name: '示例大学' } }],
          homepage_url: 'https://example.edu/~zhangsan',
        }],
      })
    }
    if (url.includes('/works?')) {
      return json({
        results: [{
          id: 'https://openalex.org/W1',
          doi: 'https://doi.org/10.3000/one',
          display_name: '示例论文',
          publication_year: 2022,
          cited_by_count: 50,
          authorships: [{ author: { display_name: '张三' } }],
          primary_location: { source: { display_name: '示例期刊' } },
        }],
      })
    }
    return json({}, 404)
  }) as typeof fetch

  const result = await searchAcademic({ author: '张三', limit: 3 }, { fetch: fetchImpl, env: {} as NodeJS.ProcessEnv })
  assert.equal(result.authors[0]?.name, '张三')
  assert.deepEqual(result.authors[0]?.affiliations, ['示例大学计算机学院', '示例大学'])
  assert.equal(result.authors[0]?.orcid, '0000-0001-2345-6789')
  assert.equal(result.authors[0]?.hIndex, 42)
  assert.equal(result.works[0]?.title, '示例论文')
  assert.equal(result.notes?.[0], '作者元数据与论文引用记录分列：论文条目不等于作者身份信息。')
  const rendered = formatPaperOutput(result)
  assert.match(rendered, /论文引用记录（仅论文条目，不等于作者身份信息）/u)
  assert.match(rendered, /作者元数据（机构\/作品数\/被引）/u)
  assert.match(rendered, /示例大学计算机学院/u)
})

test('query search falls through OpenAlex and Crossref to Semantic Scholar', async () => {
  const hosts: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    hosts.push(url.host)
    if (url.host === 'api.openalex.org') return new Response('rate limited', { status: 429 })
    if (url.host === 'api.crossref.org') return json({ message: { items: [] } })
    return json({
      data: [{
        title: 'S2 Paper',
        authors: [{ name: 'Carol Wu' }],
        year: 2021,
        venue: 'S2 Venue',
        externalIds: { DOI: '10.4000/s2' },
        citationCount: 9,
        url: 'https://www.semanticscholar.org/paper/x',
      }],
    })
  }) as typeof fetch

  const result = await searchAcademic({ query: 'graph retrieval' }, { fetch: fetchImpl, env: {} as NodeJS.ProcessEnv })
  assert.deepEqual(hosts, ['api.openalex.org', 'api.crossref.org', 'api.semanticscholar.org'])
  assert.equal(result.works[0]?.source, 'semantic-scholar')
  assert.equal(result.works[0]?.doi, '10.4000/s2')
})

test('academic API failures drain response bodies instead of cancelling them', async () => {
  const responses: { response: Response; isCancelled: () => boolean }[] = []
  const fetchImpl = (async () => {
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
    }), { status: 503 })
    responses.push({ response, isCancelled: () => cancelled })
    return response
  }) as typeof fetch

  await assert.rejects(
    searchAcademic({ query: 'nothing' }, { fetch: fetchImpl, env: {} as NodeJS.ProcessEnv }),
    /学术 API 未返回结果.*不要重复抓取同一 URL/u,
  )
  assert.equal(responses.length > 0, true)
  for (const { response, isCancelled } of responses) {
    assert.equal(isCancelled(), false)
    assert.equal(response.bodyUsed, true)
  }
})

test('all academic API failures produce a neutral no-retry error', async () => {
  const fetchImpl = (async () => new Response('down', { status: 503 })) as typeof fetch
  await assert.rejects(
    searchAcademic({ query: 'nothing' }, { fetch: fetchImpl, env: {} as NodeJS.ProcessEnv }),
    /学术 API 未返回结果.*不要重复抓取同一 URL/u,
  )
})

test('parsePaperArgs requires an identifier and bounds limit', () => {
  assert.throws(() => parsePaperArgs({}), /query, doi, or author/u)
  assert.throws(() => parsePaperArgs({ query: 'x', limit: 0 }), /between 1 and 20/u)
  assert.equal(parsePaperArgs({ doi: 'https://doi.org/10.1/x' }).doi, '10.1/x')
})
