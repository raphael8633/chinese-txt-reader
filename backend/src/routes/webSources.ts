import type { FastifyPluginAsync } from 'fastify'
import { authHook } from '../auth.js'
import { HostCoolingDownError } from '../services/fetch/SafeFetchService.js'
import { WebSourceHttpError } from '../services/web-source/fetchGuard.js'
import { WebSourceRateLimitedError, type WebSourceService } from '../services/web-source/WebSourceService.js'
import { mapWebSourceError, sendWebSourceFailure } from './webSourceErrors.js'

/** Chapters fetched into the server cache as soon as a web book is added. */
const NEW_BOOK_PREFETCH_CHAPTERS = 10

/** The web source service methods these routes call. */
export type WebSourceRouteService = Pick<
  WebSourceService,
  | 'createFromChapterListUrl' | 'readChapterWindow' | 'readChapterHashes' | 'refreshFromSource' | 'search' | 'listProviders'
  | 'previewChapterListUrl' | 'previewSupplements' | 'applySupplements' | 'undoSupplements'
  | 'startChapterPrefetch' | 'startReadingPrefetch' | 'cancelChapterPrefetch' | 'getChapterPrefetch'
>

type WebSourceRoutesOptions = {
  webSourceService: WebSourceRouteService
}

const MAX_SUPPLEMENT_CANDIDATE_IDS = 500
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/

export const webSourceRoutes: FastifyPluginAsync<WebSourceRoutesOptions> = async (app, opts) => {
  // RAPH_READER_WEB_SOURCE_PREFETCH=0 switches background prefetch off: the prefetch
  // routes answer 404 and adding a book starts nothing.
  const prefetchEnabled = process.env.RAPH_READER_WEB_SOURCE_PREFETCH !== '0'
  app.post('/api/web-sources/search', { preHandler: authHook }, async (req, reply) => {
    const title = readTrimmedString(req.body, 'title')
    if (!title) return reply.code(400).send({ error: 'Title is required' })

    try {
      return reply.code(200).send(await opts.webSourceService.search(req.userId, title))
    } catch (error) {
      req.log.error({ err: error }, 'Web source search failed')
      return reply.code(500).send({ error: 'Web source search failed' })
    }
  })

  app.get('/api/web-sources/providers', { preHandler: authHook }, async (req, reply) => {
    return reply.code(200).send(opts.webSourceService.listProviders())
  })

  app.post('/api/web-sources/preview', { preHandler: authHook }, async (req, reply) => {
    const url = readTrimmedString(req.body, 'url')
    if (!url) return reply.code(400).send({ error: 'URL is required' })

    try {
      const preview = await opts.webSourceService.previewChapterListUrl(req.userId, url)
      return reply.code(200).send(preview)
    } catch (error) {
      const mapped = mapWebSourceError(error, 'preview')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source preview failed')
      return reply.code(500).send({ error: 'Web source preview failed' })
    }
  })

  app.post('/api/web-sources', { preHandler: authHook }, async (req, reply) => {
    const url = readTrimmedString(req.body, 'url')
    if (!url) return reply.code(400).send({ error: 'URL is required' })
    const previewToken = readTrimmedString(req.body, 'previewToken')

    try {
      const book = previewToken
        ? await opts.webSourceService.createFromChapterListUrl(req.userId, url, previewToken)
        : await opts.webSourceService.createFromChapterListUrl(req.userId, url)
      try {
        // Best-effort: the opening chapters are ready by the time the book is opened.
        if (prefetchEnabled) opts.webSourceService.startChapterPrefetch(req.userId, book.id, 0, NEW_BOOK_PREFETCH_CHAPTERS)
      } catch (error) {
        req.log.warn({ err: error, bookId: book.id }, 'Web source new-book prefetch not started')
      }
      return reply.code(201).send(book)
    } catch (error) {
      const mapped = mapWebSourceError(error, 'create')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source creation failed')
      return reply.code(500).send({ error: 'Web source creation failed' })
    }
  })

  app.post('/api/web-sources/:bookId/refresh', { preHandler: authHook }, async (req, reply) => {
    const { bookId } = req.params as { bookId: string }
    try {
      return reply.code(200).send(
        await opts.webSourceService.refreshFromSource(req.userId, bookId),
      )
    } catch (error) {
      const mapped = mapWebSourceError(error, 'refresh')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source refresh failed')
      return reply.code(500).send({ error: 'Web source refresh failed' })
    }
  })

  app.post('/api/web-sources/:bookId/supplements/preview', { preHandler: authHook }, async (req, reply) => {
    const { bookId } = req.params as { bookId: string }
    try {
      return reply.code(200).send(await opts.webSourceService.previewSupplements(req.userId, bookId))
    } catch (error) {
      const mapped = mapWebSourceError(error, 'supplement')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source supplement preview failed')
      return reply.code(500).send({ error: 'Web source supplement preview failed' })
    }
  })

  app.post('/api/web-sources/:bookId/supplements/apply', { preHandler: authHook }, async (req, reply) => {
    const { bookId } = req.params as { bookId: string }
    const previewToken = readTrimmedString(req.body, 'previewToken')
    const candidateIds = readStringArray(req.body, 'candidateIds', MAX_SUPPLEMENT_CANDIDATE_IDS)
    const manualPlacements = readManualPlacements(req.body)
    if (!previewToken || !candidateIds || !manualPlacements || (candidateIds.length === 0 && manualPlacements.length === 0)) {
      return reply.code(400).send({ error: 'previewToken and a chapter selection are required' })
    }
    try {
      return reply.code(200).send(
        await opts.webSourceService.applySupplements(req.userId, bookId, {
          previewToken, candidateIds, ...(manualPlacements.length ? { manualPlacements } : {}),
        }),
      )
    } catch (error) {
      const mapped = mapWebSourceError(error, 'supplement')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source supplement apply failed')
      return reply.code(500).send({ error: 'Web source supplement apply failed' })
    }
  })

  app.post('/api/web-sources/:bookId/supplements/undo', { preHandler: authHook }, async (req, reply) => {
    const { bookId } = req.params as { bookId: string }
    const batchId = readOptionalBatchId(req.body)
    // A malformed batchId must never fall back to "undo the latest batch".
    if (batchId === null) return reply.code(400).send({ error: 'Invalid batchId' })
    try {
      return reply.code(200).send(await opts.webSourceService.undoSupplements(req.userId, bookId, batchId))
    } catch (error) {
      const mapped = mapWebSourceError(error, 'supplement')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source supplement undo failed')
      return reply.code(500).send({ error: 'Web source supplement undo failed' })
    }
  })

  app.get('/api/web-sources/:bookId/chapters', { preHandler: authHook }, async (req, reply) => {
    const { bookId } = req.params as { bookId: string }
    const query = req.query as {
      center?: string; before?: string; after?: string; refresh?: string; cachedOnly?: string
    }
    const center = readNonNegativeInteger(query.center, 0)
    const before = readNonNegativeInteger(query.before, 3)
    const after = readNonNegativeInteger(query.after, 3)
    const refresh = query.refresh === '1'
    const cachedOnly = query.cachedOnly === '1'
    if (refresh && cachedOnly) {
      return reply.code(400).send({ error: 'refresh and cachedOnly cannot be combined' })
    }

    try {
      const chapterWindow = await opts.webSourceService.readChapterWindow(req.userId, bookId, {
        center,
        before,
        after,
        ...(refresh ? { refresh: true } : {}),
        ...(cachedOnly ? { cachedOnly: true } : {}),
      })
      return reply.code(200).send(chapterWindow)
    } catch (error) {
      const mapped = mapWebSourceError(error, 'chapters')
      if (mapped?.upstream) {
        req.log.warn({
          err: error,
          bookId,
          ...(error instanceof WebSourceHttpError
            ? { upstreamStatus: error.statusCode, retryAfterMs: error.retryAfterMs }
            : {}),
          ...(error instanceof WebSourceRateLimitedError || error instanceof HostCoolingDownError
            ? { host: error.host, retryAfterMs: error.retryAfterMs }
            : {}),
        }, 'Web source chapter window upstream failure')
      }
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source chapter window failed')
      return reply.code(500).send({ error: 'Web source chapter window failed' })
    }
  })

  // Hashes of the chapters as served (repairs included), for revalidating offline copies.
  // Server-cached chapters only: never contacts the source site.
  app.get('/api/web-sources/:bookId/chapter-hashes', { preHandler: authHook }, async (req, reply) => {
    const { bookId } = req.params as { bookId: string }
    const query = req.query as { center?: string; before?: string; after?: string }
    try {
      return reply.code(200).send(await opts.webSourceService.readChapterHashes(req.userId, bookId, {
        center: readNonNegativeInteger(query.center, 0),
        before: readNonNegativeInteger(query.before, 0),
        after: readNonNegativeInteger(query.after, 0),
      }))
    } catch (error) {
      const mapped = mapWebSourceError(error, 'chapters')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source chapter hashes failed')
      return reply.code(500).send({ error: 'Web source chapter hashes failed' })
    }
  })

  app.post('/api/web-sources/:bookId/prefetch', { preHandler: authHook }, async (req, reply) => {
    if (!prefetchEnabled) return reply.code(404).send({ error: 'Not found' })
    const { bookId } = req.params as { bookId: string }
    const fromIndex = readFromIndex(req.body)
    if (fromIndex === null) return reply.code(400).send({ error: 'fromIndex must be a non-negative integer' })
    try {
      const status = isReadingPrefetch(req.body)
        ? opts.webSourceService.startReadingPrefetch(req.userId, bookId, fromIndex ?? 0)
        : opts.webSourceService.startChapterPrefetch(req.userId, bookId, fromIndex ?? 0)
      return reply.code(202).send(status)
    } catch (error) {
      const mapped = mapWebSourceError(error, 'prefetch')
      if (mapped) return sendWebSourceFailure(reply, mapped)
      req.log.error({ err: error }, 'Web source prefetch start failed')
      return reply.code(500).send({ error: 'Web source prefetch start failed' })
    }
  })

  app.get('/api/web-sources/:bookId/prefetch', { preHandler: authHook }, async (req, reply) => {
    if (!prefetchEnabled) return reply.code(404).send({ error: 'Not found' })
    const { bookId } = req.params as { bookId: string }
    const status = opts.webSourceService.getChapterPrefetch(req.userId, bookId)
    if (!status) return reply.code(404).send({ error: 'No prefetch for this book' })
    return reply.code(200).send(status)
  })

  app.delete('/api/web-sources/:bookId/prefetch', { preHandler: authHook }, async (req, reply) => {
    if (!prefetchEnabled) return reply.code(404).send({ error: 'Not found' })
    const { bookId } = req.params as { bookId: string }
    opts.webSourceService.cancelChapterPrefetch(req.userId, bookId)
    return reply.code(204).send()
  })
}

function isReadingPrefetch(body: unknown): boolean {
  return typeof body === 'object' && body !== null && (body as { reading?: unknown }).reading === true
}

/** undefined = absent (start at chapter 0); null = present but not a non-negative integer. */
function readFromIndex(body: unknown): number | undefined | null {
  if (body === undefined || body === null) return undefined
  if (typeof body !== 'object' || Array.isArray(body)) return null
  if (!('fromIndex' in body)) return undefined
  const value = (body as { fromIndex: unknown }).fromIndex
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
}

/** The field's value trimmed; null when absent, not a string, or blank. */
function readTrimmedString(body: unknown, field: string): string | null {
  if (typeof body !== 'object' || body === null || !(field in body)) return null
  const value = (body as Record<string, unknown>)[field]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Distinct non-empty strings in first-seen order; null when malformed or over `max`. */
function readStringArray(body: unknown, field: string, max: number): string[] | null {
  if (typeof body !== 'object' || body === null || !(field in body)) return null
  const value = (body as Record<string, unknown>)[field]
  if (!Array.isArray(value) || value.length > max) return null
  if (!value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 200)) return null
  return [...new Set(value as string[])]
}

function readManualPlacements(body: unknown): Array<{ id: string; insertAfterIndex: number }> | null {
  if (typeof body !== 'object' || body === null || !('manualPlacements' in body)) return []
  const value = (body as { manualPlacements: unknown }).manualPlacements
  if (!Array.isArray(value) || value.length > MAX_SUPPLEMENT_CANDIDATE_IDS) return null
  if (!value.every(item => item && typeof item === 'object'
    && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 200
    && Number.isInteger(item.insertAfterIndex) && item.insertAfterIndex >= -1)) return null
  return value as Array<{ id: string; insertAfterIndex: number }>
}

/** undefined = absent (undo latest); null = present but malformed. */
function readOptionalBatchId(body: unknown): string | undefined | null {
  if (typeof body !== 'object' || body === null || !('batchId' in body)) return undefined
  const value = (body as Record<string, unknown>).batchId
  if (value === undefined) return undefined
  return typeof value === 'string' && BATCH_ID_PATTERN.test(value) ? value : null
}

function readNonNegativeInteger(value: string | undefined, fallback: number): number {
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return parsed
}
