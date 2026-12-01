/**
 * 2026-12-02：pvuv.ai 服务端爬虫上报（Cloudflare Worker 出口侧）。
 *
 * 仅处理 GET/HEAD 页面请求（排除 /api/、/_*、静态资源，保留 .html/.htm/.txt/.xml/.md
 * 与无扩展名路径），命中 AI/搜索引擎爬虫 User-Agent 时通过 ctx.waitUntil 异步上报至
 * https://api.pvuv.ai/v1/sites/<PVUV_SITE>/crawler_hits。
 *
 * 保持零外部 import：worker/ 入口由 wrangler/esbuild 直接打包，避免把 Next/Prisma
 * 等应用依赖带进 Worker 顶层。
 */

export const PVUV_API_BASE = 'https://api.pvuv.ai'
export const PVUV_REPORT_TIMEOUT_MS = 3000

export const CRAWLER_UA_PATTERN =
  /chatgpt-user|oai-searchbot|gptbot|perplexity-user|perplexitybot|claude-user|claude-searchbot|claudebot|bingbot|googlebot|applebot|duckduckbot|duckassistbot|yandexbot|meta-externalagent|bytespider/i

export const STATIC_ASSET_PATTERN = /\.(?!(?:html?|txt|xml|md)$)[a-z0-9]{1,8}$/i

export type PvuvCrawlerSyncEnv = {
  PVUV_SITE?: string
  PVUV_INGEST_TOKEN?: string
}

export type PvuvCrawlerHit = {
  ua: string
  path: string
  ip?: string
  status: number
  asn?: number
  as_org?: string
  ts: number
}

export type PvuvReportOptions = {
  fetchImpl?: typeof globalThis.fetch
  now?: () => number
}

type CloudflareRequestProperties = {
  asn?: unknown
  asOrganization?: unknown
}

type RequestWithCf = globalThis.Request & {
  cf?: CloudflareRequestProperties | null
}

type ExecutionContextLike = {
  waitUntil: (promise: Promise<unknown>) => void
}

function hasWaitUntil(ctx: unknown): ctx is ExecutionContextLike {
  return (
    typeof ctx === 'object' &&
    ctx !== null &&
    'waitUntil' in ctx &&
    typeof (ctx as { waitUntil?: unknown }).waitUntil === 'function'
  )
}

export function isReportableCrawlerPath(pathname: string): boolean {
  if (pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/_')) {
    return false
  }
  return !STATIC_ASSET_PATTERN.test(pathname)
}

export function extractClientIp(request: globalThis.Request): string | undefined {
  const candidates = [
    request.headers.get('cf-connecting-ip'),
    request.headers.get('x-real-ip'),
    request.headers.get('x-forwarded-for')?.split(',')[0],
  ]
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

export function buildPvuvCrawlerHit(
  request: globalThis.Request,
  response: globalThis.Response,
  now?: () => number,
): PvuvCrawlerHit | null {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return null

  const ua = request.headers.get('user-agent') ?? ''
  if (!CRAWLER_UA_PATTERN.test(ua)) return null

  let pathname: string
  try {
    pathname = new URL(request.url).pathname
  } catch {
    return null
  }
  if (!isReportableCrawlerPath(pathname)) return null

  const ip = extractClientIp(request)
  const cf = (request as RequestWithCf).cf
  const asn = typeof cf?.asn === 'number' && Number.isFinite(cf.asn) ? cf.asn : undefined
  const asOrg =
    typeof cf?.asOrganization === 'string' && cf.asOrganization.trim().length > 0
      ? cf.asOrganization.trim()
      : undefined

  return {
    ua,
    path: pathname,
    ...(ip ? { ip } : {}),
    status: response.status,
    ...(asn !== undefined ? { asn } : {}),
    ...(asOrg ? { as_org: asOrg } : {}),
    ts: (now ?? Date.now)(),
  }
}

/**
 * 异步上报爬虫命中到 pvuv.ai。任何配置缺失、不匹配或请求异常都会静默吞掉，
 * 绝不阻塞或影响页面响应。
 */
export function reportPvuvCrawlerHit(
  request: globalThis.Request,
  response: globalThis.Response,
  env: PvuvCrawlerSyncEnv | undefined,
  ctx: unknown,
  options?: PvuvReportOptions,
): boolean {
  try {
    const siteId = env?.PVUV_SITE?.trim()
    const ingestToken = env?.PVUV_INGEST_TOKEN?.trim()
    if (!siteId || !ingestToken) return false

    const hit = buildPvuvCrawlerHit(request, response, options?.now)
    if (!hit) return false

    const fetchFn = options?.fetchImpl ?? globalThis.fetch
    if (typeof fetchFn !== 'function') return false

    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(PVUV_REPORT_TIMEOUT_MS)
        : undefined

    const url = `${PVUV_API_BASE}/v1/sites/${encodeURIComponent(siteId)}/crawler_hits`
    const task = Promise.resolve()
      .then(() =>
        fetchFn(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ingestToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ hits: [hit] }),
          ...(signal ? { signal } : {}),
        }),
      )
      .then((res) => Promise.resolve(res?.body?.cancel()).catch(() => undefined))
      .catch(() => undefined)

    if (hasWaitUntil(ctx)) {
      ctx.waitUntil(task)
    }
    return true
  } catch {
    return false
  }
}
