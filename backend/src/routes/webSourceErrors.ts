import type { FastifyReply } from 'fastify'
import {
  FetchBudgetExceededError,
  FetchTimeoutError,
  HostCoolingDownError,
  ResponseTooLargeError,
  SsrfBlockedError,
} from '../services/fetch/SafeFetchService.js'
import { WebSourceBlockedError, WebSourceHttpError } from '../services/web-source/fetchGuard.js'
import { WebSourceParseError } from '../services/web-source/types.js'
import {
  EmptyWebSourceUrlError,
  InvalidWebSourceUrlError,
  UnsupportedWebSourceError,
  UnsupportedWebSourceHostError,
  UnsupportedWebSourcePathError,
  WebSourceNotFoundError,
  WebSourcePrefetchLimitError,
  WebSourcePreferredSourceConflictError,
  WebSourcePreviewRequiredError,
  WebSourceRateLimitedError,
  WebSourceRefreshConflictError,
  WebSourceSupplementBatchNotFoundError,
  WebSourceSupplementPreviewExpiredError,
  WebSourceSupplementSelectionError,
  WebSourceTooLargeError,
} from '../services/web-source/WebSourceService.js'

export type WebSourceFailure = {
  status: number
  /** `retryAfterSeconds` is also sent as the Retry-After header. */
  body: { error: string; message?: string; retryAfterSeconds?: number }
  /** Reported by the source host or the fetch path rather than by the stored book. */
  upstream?: true
}

/** Which route's error contract applies; each route maps a different set of errors. */
export type WebSourceErrorRoute = 'preview' | 'create' | 'refresh' | 'chapters' | 'supplement' | 'prefetch' | 'content'

type Rule = (error: unknown) => WebSourceFailure | null

function failure(status: number, error: string): WebSourceFailure {
  return { status, body: { error } }
}

/** The source host is cooling down after a 429; tell the client when to retry. */
const rateLimited: Rule = (error) => {
  if (!(error instanceof WebSourceRateLimitedError || error instanceof HostCoolingDownError)) return null
  const retryAfterSeconds = Math.ceil(error.retryAfterMs / 1000)
  return { status: 429, body: { error: error.message, retryAfterSeconds } }
}

// Maps upstream/source failures to a user-actionable reason.
const upstream: Rule = (error) => {
  const mapped = upstreamFailure(error)
  return mapped && { ...mapped, upstream: true }
}

function upstreamFailure(error: unknown): WebSourceFailure | null {
  const limited = rateLimited(error)
  if (limited) return limited
  if (
    error instanceof UnsupportedWebSourceHostError || error instanceof UnsupportedWebSourcePathError
    || error instanceof InvalidWebSourceUrlError
  ) {
    return failure(400, error.message)
  }
  // The operation stopped itself before hammering the source; 429 tells the
  // client this is a pacing limit rather than a broken URL.
  if (error instanceof FetchBudgetExceededError) return failure(429, error.message)
  if (error instanceof ResponseTooLargeError) return failure(422, '來源頁面超過可處理的大小上限')
  if (error instanceof SsrfBlockedError) return failure(400, '此網址指向不允許的位址')
  if (error instanceof WebSourceBlockedError || error instanceof WebSourceHttpError) return failure(502, error.message)
  if (error instanceof WebSourceParseError) {
    return failure(502, '頁面可開啟但解析不到章節，可能來源站版式已變更或這不是章節目錄頁')
  }
  if (error instanceof FetchTimeoutError) return failure(504, '連線來源站逾時，請稍後再試')
  return null
}

const emptyUrl: Rule = (error) => error instanceof EmptyWebSourceUrlError ? failure(400, 'URL is required') : null

const previewRequired: Rule = (error) => error instanceof WebSourcePreviewRequiredError
  ? { status: 428, body: { error: 'preview_required', message: error.message } }
  : null

const bookNotFound: Rule = (error) => error instanceof WebSourceNotFoundError
  ? failure(404, 'Web source book not found')
  : null

// Runs after `upstream` where both apply, so a host/path mismatch keeps its specific reason.
const unsupported: Rule = (error) => error instanceof UnsupportedWebSourceError
  ? failure(400, 'Unsupported web source URL')
  : null

const tooLarge: Rule = (error) => error instanceof WebSourceTooLargeError ? failure(400, error.message) : null

function refreshConflict(message: string): Rule {
  return (error) => error instanceof WebSourceRefreshConflictError ? failure(409, message) : null
}

/** Supplement routes never fetch upstream, so only state/ownership errors apply. */
const supplementState: Rule = (error) => {
  if (error instanceof WebSourceSupplementBatchNotFoundError) return failure(404, error.message)
  if (error instanceof WebSourceSupplementPreviewExpiredError) return failure(410, error.message)
  if (error instanceof WebSourcePreferredSourceConflictError) return failure(409, error.message)
  if (error instanceof WebSourceSupplementSelectionError) return failure(400, error.message)
  return null
}

// A concurrent apply that slipped past the version check can only collide on
// UNIQUE(book_id, url); to the user that is simply a stale preview.
const staleApplyRace: Rule = (error) => typeof error === 'object' && error !== null
  && (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE'
  ? failure(409, '預覽已過期，請重新預覽')
  : null

const prefetchLimit: Rule = (error) => error instanceof WebSourcePrefetchLimitError ? failure(429, error.message) : null

/** Checked in order; the first rule that matches answers. */
const ROUTE_RULES: Record<WebSourceErrorRoute, Rule[]> = {
  preview: [emptyUrl, upstream, unsupported, tooLarge],
  create: [emptyUrl, previewRequired, upstream, unsupported, tooLarge],
  refresh: [bookNotFound, upstream, unsupported, refreshConflict('Web source manifest changed; try again'), tooLarge],
  chapters: [upstream, unsupported],
  supplement: [
    bookNotFound, supplementState, refreshConflict('Web source manifest changed; preview again'), unsupported,
    staleApplyRace,
  ],
  prefetch: [bookNotFound, prefetchLimit],
  content: [rateLimited],
}

/** The response `route` gives `error`; null when the route does not recognize it (caller falls back). */
export function mapWebSourceError(error: unknown, route: WebSourceErrorRoute): WebSourceFailure | null {
  for (const rule of ROUTE_RULES[route]) {
    const mapped = rule(error)
    if (mapped) return mapped
  }
  return null
}

export function sendWebSourceFailure(reply: FastifyReply, mapped: WebSourceFailure): FastifyReply {
  reply.code(mapped.status)
  if (mapped.body.retryAfterSeconds !== undefined) reply.header('Retry-After', String(mapped.body.retryAfterSeconds))
  return reply.send(mapped.body)
}
