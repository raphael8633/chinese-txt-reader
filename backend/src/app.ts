import Fastify, { FastifyBaseLogger, FastifyInstance } from 'fastify'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import type Database from 'better-sqlite3'
import { authHook } from './auth.js'
import { loggerHooks, serializeError } from './logging.js'
import { HostRateLimiter, SafeFetchService } from './services/fetch/SafeFetchService.js'
import { WebSourceService } from './services/web-source/WebSourceService.js'
import { createWebSourceProviders } from './services/web-source/providerRegistry.js'
import type { WebSourceRouteService } from './routes/webSources.js'

/** The web source service the app's routes call. */
export type WebSourceAppService = WebSourceRouteService & Pick<WebSourceService, 'readBookText'>

interface BuildAppOptions {
  fileSizeLimit?: number
  webSourceService?: WebSourceAppService
  /** Built frontend (frontend/dist); when set, served at / with an SPA fallback to index.html. */
  staticDir?: string
  /** Log destination at the production level, for tests; production logs to stdout. */
  logStream?: { write(line: string): void }
  /** Commit backend/dist was built from (backend/dist/build-info.json), reported on /healthz. */
  build?: string | null
}

export function buildApp(
  db?: Database.Database,
  uploadsDir?: string,
  options?: BuildAppOptions,
): FastifyInstance {
  const fileSizeLimit = options?.fileSizeLimit ?? 20 * 1024 * 1024

  const logToStdout = process.env.NODE_ENV === 'production'
  const app = Fastify({
    logger: logToStdout || options?.logStream
      ? {
        level: 'warn',
        serializers: { err: serializeError },
        hooks: loggerHooks,
        ...(options?.logStream ? { stream: options.logStream } : {}),
      }
      : false,
  })

  app.register(multipart, {
    limits: { fileSize: fileSizeLimit },
  })

  app.get('/healthz', async () => {
    return { status: 'ok', build: options?.build ?? null }
  })

  app.get('/api/me', { preHandler: authHook }, async (req) => {
    return { userId: req.userId }
  })

  const webSourceService = options?.webSourceService ?? (db ? createWebSourceService(db, app.log) : null)

  if (db) {
    app.register(async (instance) => {
      const { syncRoutes } = await import('./routes/sync.js')
      await instance.register(syncRoutes, { db })
      const { sharedProgressRoutes } = await import('./routes/sharedProgress.js')
      await instance.register(sharedProgressRoutes, { db })
    })
  }

  if (db && uploadsDir) {
    app.register(
      async (instance) => {
        const { booksRoutes } = await import('./routes/books.js')
        await instance.register(booksRoutes, {
          db,
          uploadsDir,
          webSourceService: webSourceService ?? undefined,
        })
      },
    )
  }

  if (webSourceService) {
    app.register(async (instance) => {
      const { webSourceRoutes } = await import('./routes/webSources.js')
      await instance.register(webSourceRoutes, { webSourceService })
    })
  }

  if (options?.staticDir) {
    registerFrontend(app, options.staticDir)
  }

  return app
}

// PWA updates rely on revalidation: every file is no-cache, the service worker
// detects new hashes. Missing /assets/* stay 404 so the precache never stores
// index.html as a script; unknown /api/* stay JSON 404.
function registerFrontend(app: FastifyInstance, staticDir: string): void {
  app.register(fastifyStatic, {
    root: staticDir,
    prefix: '/',
    cacheControl: false,
    setHeaders: (res) => { res.header('Cache-Control', 'no-cache') },
  })
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]
    const spaRoute = (req.method === 'GET' || req.method === 'HEAD')
      && !path.startsWith('/api/') && !path.startsWith('/assets/')
    if (spaRoute) {
      reply.header('Cache-Control', 'no-cache')
      return reply.sendFile('index.html')
    }
    return reply.code(404).send({ error: 'Not Found' })
  })
}

function createWebSourceService(db: Database.Database, log: FastifyBaseLogger): WebSourceService {
  const safeFetch = new SafeFetchService()
  // Production logs at warn, so this line is the only record of a source host
  // drawing a 429 and how far its pace was slowed.
  const rateLimiter = new HostRateLimiter({
    onPenalty: ({ host, cooldownMs, intervalMs, retryAfterMs }) => {
      log.warn({ host, cooldownMs, intervalMs, retryAfterMs }, 'Web source host rate limited')
    },
  })
  const service = new WebSourceService({
    db,
    fetchConcurrency: Number(process.env.RAPH_READER_WEB_SOURCE_FETCH_CONCURRENCY ?? '4'),
    providers: createWebSourceProviders(safeFetch),
    rateLimiter,
    logger: log,
  })
  // Web books created before provider_id existed resolve their provider by URL on
  // every read; fill the column once at startup so the fallback stays cold.
  service.backfillProviderIds((message) => console.info(message))
  return service
}
