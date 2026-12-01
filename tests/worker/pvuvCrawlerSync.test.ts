import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import {
  buildPvuvCrawlerHit,
  extractClientIp,
  isReportableCrawlerPath,
  reportPvuvCrawlerHit,
  type PvuvCrawlerSyncEnv,
} from '@/worker/pvuvCrawlerSync'

const VALID_ENV: PvuvCrawlerSyncEnv = {
  PVUV_SITE: 'Hy4iEaRn',
  PVUV_INGEST_TOKEN: 'ingest-token-secret',
}

function makeRequest(
  url: string,
  options: {
    method?: string
    headers?: Record<string, string>
    cf?: Record<string, unknown>
  } = {},
): Request {
  const req = new Request(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
  })
  if (options.cf) {
    Object.defineProperty(req, 'cf', {
      value: options.cf,
      configurable: true,
    })
  }
  return req
}

function makeCtx() {
  const tasks: Array<Promise<unknown>> = []
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    tasks.push(promise)
  })
  return { ctx: { waitUntil }, waitUntil, tasks }
}

describe('isReportableCrawlerPath', () => {
  it('allows extensionless pages and html/htm/txt/xml/md paths', () => {
    expect(isReportableCrawlerPath('/')).toBe(true)
    expect(isReportableCrawlerPath('/posts/suga-shrine')).toBe(true)
    expect(isReportableCrawlerPath('/en/map')).toBe(true)
    expect(isReportableCrawlerPath('/verify.html')).toBe(true)
    expect(isReportableCrawlerPath('/legacy.htm')).toBe(true)
    expect(isReportableCrawlerPath('/robots.txt')).toBe(true)
    expect(isReportableCrawlerPath('/llms.txt')).toBe(true)
    expect(isReportableCrawlerPath('/sitemap.xml')).toBe(true)
    expect(isReportableCrawlerPath('/guide.md')).toBe(true)
  })

  it('rejects /api, /_*, and static assets', () => {
    expect(isReportableCrawlerPath('/api')).toBe(false)
    expect(isReportableCrawlerPath('/api/articles')).toBe(false)
    expect(isReportableCrawlerPath('/_next/static/chunk.js')).toBe(false)
    expect(isReportableCrawlerPath('/_data/route')).toBe(false)
    expect(isReportableCrawlerPath('/assets/app.js')).toBe(false)
    expect(isReportableCrawlerPath('/styles/main.css')).toBe(false)
    expect(isReportableCrawlerPath('/brand/logo.png')).toBe(false)
    expect(isReportableCrawlerPath('/favicon.ico')).toBe(false)
    expect(isReportableCrawlerPath('/images/hero.webp')).toBe(false)
    expect(isReportableCrawlerPath('/fonts/inter.woff2')).toBe(false)
  })
})

describe('extractClientIp', () => {
  it('prefers cf-connecting-ip, then x-real-ip, then first x-forwarded-for', () => {
    const req1 = makeRequest('https://seichigo.com/', {
      headers: {
        'cf-connecting-ip': '20.171.1.2',
        'x-real-ip': '10.0.0.1',
        'x-forwarded-for': '192.0.2.1, 198.51.100.1',
      },
    })
    expect(extractClientIp(req1)).toBe('20.171.1.2')

    const req2 = makeRequest('https://seichigo.com/', {
      headers: {
        'cf-connecting-ip': '   ',
        'x-real-ip': ' 10.0.0.1 ',
        'x-forwarded-for': '192.0.2.1, 198.51.100.1',
      },
    })
    expect(extractClientIp(req2)).toBe('10.0.0.1')

    const req3 = makeRequest('https://seichigo.com/', {
      headers: {
        'x-forwarded-for': ' 192.0.2.1 , 198.51.100.1 ',
      },
    })
    expect(extractClientIp(req3)).toBe('192.0.2.1')

    const req4 = makeRequest('https://seichigo.com/')
    expect(extractClientIp(req4)).toBeUndefined()
  })
})

describe('buildPvuvCrawlerHit', () => {
  const matchedUserAgents = [
    'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)',
    'OAI-SearchBot/1.0',
    'Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.0; +https://openai.com/gptbot)',
    'Perplexity-User/1.0',
    'PerplexityBot/1.0',
    'Claude-User/1.0',
    'Claude-SearchBot/1.0',
    'ClaudeBot/1.0',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Applebot/0.1',
    'DuckDuckBot/1.1',
    'DuckAssistBot/1.0',
    'YandexBot/3.0',
    'meta-externalagent/1.1',
    'Bytespider',
  ]

  it.each(matchedUserAgents)('matches crawler UA %s for GET and HEAD', (ua) => {
    for (const method of ['GET', 'HEAD']) {
      const req = makeRequest('https://seichigo.com/posts/suga-shrine?utm_source=chatgpt', {
        method,
        headers: {
          'user-agent': ua,
          'cf-connecting-ip': '20.171.1.2',
        },
        cf: {
          asn: 8075,
          asOrganization: 'Microsoft Corporation',
        },
      })
      const hit = buildPvuvCrawlerHit(req, new Response('ok', { status: 200 }), () => 1761465600000)

      expect(hit).toEqual({
        ua,
        path: '/posts/suga-shrine',
        ip: '20.171.1.2',
        status: 200,
        asn: 8075,
        as_org: 'Microsoft Corporation',
        ts: 1761465600000,
      })
    }
  })

  it('omits optional ip, asn, and as_org when absent or invalid', () => {
    const req = makeRequest('https://seichigo.com/en/guide', {
      headers: { 'user-agent': 'GPTBot/1.0' },
      cf: { asn: Number.NaN, asOrganization: '   ' },
    })
    const hit = buildPvuvCrawlerHit(req, new Response('not found', { status: 404 }), () => 1761465600000)

    expect(hit).toEqual({
      ua: 'GPTBot/1.0',
      path: '/en/guide',
      status: 404,
      ts: 1761465600000,
    })
    expect('ip' in hit!).toBe(false)
    expect('asn' in hit!).toBe(false)
    expect('as_org' in hit!).toBe(false)
  })

  it.each(['POST', 'PUT', 'DELETE', 'OPTIONS'])('ignores %s requests', (method) => {
    const req = makeRequest('https://seichigo.com/', {
      method,
      headers: { 'user-agent': 'ChatGPT-User/1.0' },
    })
    expect(buildPvuvCrawlerHit(req, new Response(null, { status: 200 }))).toBeNull()
  })

  it('ignores non-crawler UAs, empty UAs, API routes, internal routes, and static assets', () => {
    const browserReq = makeRequest('https://seichigo.com/', {
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' },
    })
    expect(buildPvuvCrawlerHit(browserReq, new Response('ok', { status: 200 }))).toBeNull()

    const emptyUaReq = makeRequest('https://seichigo.com/')
    expect(buildPvuvCrawlerHit(emptyUaReq, new Response('ok', { status: 200 }))).toBeNull()

    for (const path of ['/api', '/api/articles', '/_next/data/x', '/app.js', '/hero.webp', '/font.woff2']) {
      const req = makeRequest(`https://seichigo.com${path}`, {
        headers: { 'user-agent': 'Googlebot/2.1' },
      })
      expect(buildPvuvCrawlerHit(req, new Response('ok', { status: 200 }))).toBeNull()
    }
  })

  it('returns null cleanly on malformed request url', () => {
    const fakeReq = {
      method: 'GET',
      url: 'not-a-valid-url',
      headers: new Headers({ 'user-agent': 'ChatGPT-User/1.0' }),
    } as unknown as Request
    expect(buildPvuvCrawlerHit(fakeReq, new Response('ok', { status: 200 }))).toBeNull()
  })
})

describe('reportPvuvCrawlerHit', () => {
  it('posts hit asynchronously via ctx.waitUntil and cancels response body', async () => {
    const cancel = vi.fn(async () => undefined)
    const fetchImpl = vi.fn(
      async () =>
        ({
          status: 200,
          body: { cancel },
        }) as unknown as Response,
    )
    const { ctx, waitUntil, tasks } = makeCtx()
    const req = makeRequest('https://seichigo.com/robots.txt?from=bot', {
      headers: {
        'user-agent': 'ClaudeBot/1.0',
        'cf-connecting-ip': '34.100.1.1',
      },
      cf: {
        asn: 15169,
        asOrganization: 'Google LLC',
      },
    })

    const scheduled = reportPvuvCrawlerHit(
      req,
      new Response('User-agent: *', { status: 200 }),
      VALID_ENV,
      ctx,
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        now: () => 1761465600123,
      },
    )

    expect(scheduled).toBe(true)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    await Promise.all(tasks)

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.pvuv.ai/v1/sites/Hy4iEaRn/crawler_hits')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({
      authorization: 'Bearer ingest-token-secret',
      'content-type': 'application/json',
    })
    expect(JSON.parse(init.body as string)).toEqual({
      hits: [
        {
          ua: 'ClaudeBot/1.0',
          path: '/robots.txt',
          ip: '34.100.1.1',
          status: 200,
          asn: 15169,
          as_org: 'Google LLC',
          ts: 1761465600123,
        },
      ],
    })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('skips silently when PVUV_SITE or PVUV_INGEST_TOKEN is missing or blank', () => {
    const fetchImpl = vi.fn()
    const { ctx, waitUntil } = makeCtx()
    const req = makeRequest('https://seichigo.com/', {
      headers: { 'user-agent': 'ChatGPT-User/1.0' },
    })
    const res = new Response('ok', { status: 200 })

    expect(reportPvuvCrawlerHit(req, res, undefined, ctx, { fetchImpl: fetchImpl as unknown as typeof fetch })).toBe(
      false,
    )
    expect(
      reportPvuvCrawlerHit(
        req,
        res,
        { PVUV_SITE: 'Hy4iEaRn', PVUV_INGEST_TOKEN: '   ' },
        ctx,
        { fetchImpl: fetchImpl as unknown as typeof fetch },
      ),
    ).toBe(false)
    expect(
      reportPvuvCrawlerHit(
        req,
        res,
        { PVUV_SITE: '', PVUV_INGEST_TOKEN: 'token' },
        ctx,
        { fetchImpl: fetchImpl as unknown as typeof fetch },
      ),
    ).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('never throws or causes unhandled rejection when fetch throws synchronously or rejects', async () => {
    const { ctx, tasks } = makeCtx()
    const req = makeRequest('https://seichigo.com/', {
      headers: { 'user-agent': 'PerplexityBot/1.0' },
    })
    const res = new Response('ok', { status: 200 })

    const syncThrowFetch = vi.fn(() => {
      throw new Error('sync boom')
    })
    expect(() =>
      reportPvuvCrawlerHit(req, res, VALID_ENV, ctx, {
        fetchImpl: syncThrowFetch as unknown as typeof fetch,
      }),
    ).not.toThrow()

    const asyncRejectFetch = vi.fn(async () => {
      throw new Error('network error')
    })
    expect(() =>
      reportPvuvCrawlerHit(req, res, VALID_ENV, ctx, {
        fetchImpl: asyncRejectFetch as unknown as typeof fetch,
      }),
    ).not.toThrow()

    await expect(Promise.all(tasks)).resolves.toHaveLength(2)
  })
})

describe('worker 入口打包边界 (pvuvCrawlerSync)', () => {
  it('pvuvCrawlerSync.ts 保持零外部 import', async () => {
    const source = await readFile(new URL('../../worker/pvuvCrawlerSync.ts', import.meta.url), 'utf8')
    const imports = source.match(/^import\b.*$/gm) ?? []
    expect(imports).toHaveLength(0)
  })

  it('worker/entry.ts 接入 reportPvuvCrawlerHit', async () => {
    const source = await readFile(new URL('../../worker/entry.ts', import.meta.url), 'utf8')
    expect(source.includes("from './pvuvCrawlerSync'")).toBe(true)
    expect(source.includes('reportPvuvCrawlerHit(')).toBe(true)
  })
})
