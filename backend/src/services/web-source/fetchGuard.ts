import { HostCoolingDownError, parseRetryAfter, type SafeFetchTextResult } from '../fetch/SafeFetchService.js'
import { classifyCloudflare, type CloudflareKind } from './cloudflareClassifier.js'

export class WebSourceBlockedError extends Error {
  readonly kind: CloudflareKind

  constructor(host: string, kind: CloudflareKind) {
    super(kind === 'challenge'
      ? `${host} 目前對本服務的伺服器出 Cloudflare challenge（來源站機率性驗證，可稍後重試；非網址問題）`
      : `${host} 以 Cloudflare block page 封鎖本服務的伺服器（IP 信譽或 WAF 規則，重試無效；非網址問題）`)
    this.name = 'WebSourceBlockedError'
    this.kind = kind
  }
}

export class WebSourceHttpError extends Error {
  readonly statusCode: number
  readonly retryAfterMs: number | null

  constructor(host: string, statusCode: number, retryAfterMs: number | null = null) {
    super(statusCode === 404
      ? `來源頁面不存在（${host} 回應 HTTP 404），請確認網址`
      : `來源站回應異常（${host} 回應 HTTP ${statusCode}）`)
    this.name = 'WebSourceHttpError'
    this.statusCode = statusCode
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * A host's rate limit (a 429, or the cooldown it started). Passes that otherwise
 * tolerate a failed request must rethrow these: a result missing the pages the
 * limit kept out reads as a shorter book.
 */
export function isHostRateLimitError(error: unknown): boolean {
  return error instanceof HostCoolingDownError
    || (error instanceof WebSourceHttpError && error.statusCode === 429)
}

// registration of a web source must tell the user WHY a fetch failed; SafeFetchService
// returns non-2xx bodies as ordinary text, so classification happens here.
export function ensureWebSourceResponse(
  response: Pick<SafeFetchTextResult, 'url' | 'statusCode' | 'headers' | 'text'>,
): void {
  if (response.statusCode < 400) return
  const host = new URL(response.url).hostname
  if (response.statusCode === 403) {
    const kind = classifyCloudflare(response)
    if (kind) throw new WebSourceBlockedError(host, kind)
  }
  throw new WebSourceHttpError(
    host,
    response.statusCode,
    response.statusCode === 429 ? parseRetryAfter(response.headers['retry-after']) : null,
  )
}
