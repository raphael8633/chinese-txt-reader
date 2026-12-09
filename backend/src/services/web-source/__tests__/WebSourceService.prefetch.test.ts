import { describe, expect, it, vi } from 'vitest'
import { initDb } from '../../../db.js'
import { HostRateLimiter, chargeFetchBudget } from '../../fetch/SafeFetchService.js'
import { WebSourceHttpError } from '../fetchGuard.js'
import {
  WebSourceNotFoundError,
  WebSourcePrefetchLimitError,
  WebSourceRateLimitedError,
  WebSourceService,
} from '../WebSourceService.js'
import type { WebSourceProvider } from '../types.js'

type Db = ReturnType<typeof initDb>

const NOW = '2026-11-30T00:00:00.000Z'
const HOST = 'pre.test'

function fakeClock() {
  let clock = 0
  const sleeps: number[] = []
  return {
    sleeps,
    nowMs: () => clock,
    sleep: async (delayMs: number) => {
      sleeps.push(delayMs)
      clock += delayMs
    },
    advance: (delayMs: number) => {
      clock += delayMs
    },
  }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const chapterUrl = (bookId: string, index: number) => `https://${HOST}/${bookId}/${index}`

/** Distinct story names: a bare `第N章` normalizes to nothing and never maps across sources. */
const storyTitles = (from: number, to: number) => Array.from({ length: to - from }, (_, offset) => {
  const n = from + offset
  return `第${n + 1}章 故事${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + (n % 26))}`
})

function seedBook(db: Db, options: { id: string; userId?: string; chapterCount?: number; titles?: string[]; sourceType?: string }): void {
  const userId = options.userId ?? 'reader'
  const titles = options.titles ?? Array.from({ length: options.chapterCount ?? 0 }, (_, index) => `第${index + 1}章`)
  db.prepare(
    `INSERT INTO books (
       id, user_id, title, original_filename, file_size, char_count, paragraph_count,
       chapters_json, source_type, source_url, provider_id, manifest_version, created_at, updated_at
     ) VALUES (?, ?, '預抓書', 'web:pre.test', 0, 0, ?, ?, ?, ?, 'fixture', 1, ?, ?)`,
  ).run(
    options.id, userId, titles.length,
    // A TXT edition keeps its chapter list here, a web book in web_book_chapters.
    options.sourceType === 'txt' ? JSON.stringify(titles.map((title) => ({ title }))) : '[]',
    options.sourceType ?? 'web', `https://${HOST}/${options.id}`, NOW, NOW,
  )
  const insert = db.prepare(
    `INSERT INTO web_book_chapters (book_id, user_id, chapter_index, title, url, chapter_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  titles.forEach((title, index) => {
    const url = chapterUrl(options.id, index)
    insert.run(options.id, userId, index, title, url, url, NOW)
  })
}

function seedCache(db: Db, bookId: string, index: number, userId = 'reader'): void {
  db.prepare(
    `INSERT INTO web_source_chapter_cache (book_id, user_id, source_url, text, content_hash, fetched_at)
     VALUES (?, ?, ?, '已快取', 'hash', ?)`,
  ).run(bookId, userId, chapterUrl(bookId, index), NOW)
}

function seedWork(db: Db, options: { id: string; preferredBookId: string | null; memberIds: string[]; userId?: string }): void {
  const userId = options.userId ?? 'reader'
  db.prepare(
    'INSERT INTO reading_works (id, user_id, title_key, preferred_book_id) VALUES (?, ?, ?, ?)',
  ).run(options.id, userId, options.id, options.preferredBookId)
  const insert = db.prepare('INSERT INTO reading_work_members (user_id, work_id, book_id) VALUES (?, ?, ?)')
  for (const bookId of options.memberIds) insert.run(userId, options.id, bookId)
}

function cachedIndexes(db: Db, bookId: string): number[] {
  return (db.prepare(
    `SELECT c.chapter_index FROM web_book_chapters c
     JOIN web_source_chapter_cache k ON k.book_id = c.book_id AND k.source_url = c.url
     WHERE c.book_id = ? ORDER BY c.chapter_index`,
  ).all(bookId) as Array<{ chapter_index: number }>).map((row) => row.chapter_index)
}

function fixtureProvider(fetchChapterText: (url: string) => Promise<string>): WebSourceProvider {
  return {
    providerId: 'fixture',
    canHandle: (url) => new URL(url).hostname === HOST,
    search: vi.fn(),
    parseChapterList: vi.fn(),
    fetchChapterText: vi.fn(async (url: string) => {
      // Goes through the budget context like SafeFetchService, so the host limiter sees it.
      await chargeFetchBudget(new URL(url).hostname)
      return fetchChapterText(url)
    }),
  }
}

/** A provider whose every fetch parks until the test settles it. */
function parkedProvider() {
  const calls: Array<{ url: string; settle: ReturnType<typeof deferred<string>> }> = []
  let active = 0
  let maxActive = 0
  const provider = fixtureProvider(async (url) => {
    const settle = deferred<string>()
    calls.push({ url, settle })
    active += 1
    maxActive = Math.max(maxActive, active)
    try {
      return await settle.promise
    } finally {
      active -= 1
    }
  })
  return {
    provider,
    calls,
    urls: () => calls.map((call) => call.url),
    maxActive: () => maxActive,
    resolveNext: async (index: number) => {
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index))
      calls[index].settle.resolve(`內文 ${calls[index].url}`)
    },
  }
}

function makeService(db: Db, provider: WebSourceProvider, overrides: Partial<ConstructorParameters<typeof WebSourceService>[0]> = {}) {
  const clock = fakeClock()
  const warn = vi.fn()
  const service = new WebSourceService({
    db,
    providers: [provider],
    now: () => NOW,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
    logger: { warn },
    ...overrides,
  })
  return { service, clock, warn }
}

/** Lets every pending microtask chain and one timer turn run before a negative assertion. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('WebSourceService chapter prefetch', () => {
  it('fetches from fromIndex to the end of the book with one chapter in flight at a time', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 5 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    expect(service.startChapterPrefetch('reader', 'book', 1)).toMatchObject({
      state: 'running', fromIndex: 1, nextIndex: 1, total: 4, cached: 0,
    })
    for (let index = 0; index < 4; index += 1) {
      await vi.waitFor(() => expect(upstream.calls.length).toBe(index + 1))
      await settle()
      // The next chapter is not requested until this one settles.
      expect(upstream.calls.length).toBe(index + 1)
      await upstream.resolveNext(index)
    }

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(upstream.urls()).toEqual([1, 2, 3, 4].map((index) => chapterUrl('book', index)))
    expect(upstream.maxActive()).toBe(1)
    expect(service.getChapterPrefetch('reader', 'book')).toEqual({
      state: 'done', fromIndex: 1, nextIndex: 5, total: 4, cached: 4,
    })
    expect(cachedIndexes(db, 'book')).toEqual([1, 2, 3, 4])
    db.close()
  })

  it('skips chapters already in the server cache without touching the limiter', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 5 })
    seedCache(db, 'book', 0)
    seedCache(db, 'book', 2)
    const fetchText = vi.fn(async (url: string) => `內文 ${url}`)
    const clock = fakeClock()
    const limiter = new HostRateLimiter({ now: clock.nowMs, sleep: clock.sleep })
    const acquire = vi.spyOn(limiter, 'acquire')
    const { service } = makeService(db, fixtureProvider(fetchText), {
      rateLimiter: limiter, nowMs: clock.nowMs, sleep: clock.sleep,
    })

    expect(service.startChapterPrefetch('reader', 'book', 0)).toMatchObject({ total: 5, cached: 2 })
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))

    expect(fetchText.mock.calls.map(([url]) => url)).toEqual([1, 3, 4].map((index) => chapterUrl('book', index)))
    expect(acquire).toHaveBeenCalledTimes(3)
    expect(acquire).toHaveBeenCalledWith(HOST, { background: true })
    expect(service.getChapterPrefetch('reader', 'book')).toMatchObject({ total: 5, cached: 5, nextIndex: 5 })
    db.close()
  })

  it('stops issuing requests once cancelled but lets the in-flight chapter finish and cache', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 4 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    expect(service.cancelChapterPrefetch('reader', 'book')).toBe(true)
    expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('cancelled')
    await upstream.resolveNext(0)
    await vi.waitFor(() => expect(cachedIndexes(db, 'book')).toEqual([0]))
    await settle()

    expect(upstream.calls.length).toBe(1)
    expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('cancelled')
    expect(service.cancelChapterPrefetch('reader', 'book')).toBe(false)
    expect(service.cancelChapterPrefetch('reader', 'missing')).toBe(false)
    db.close()
  })

  it('does not send a chapter that was still waiting out a cooldown when the job was cancelled', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 2 })
    const fetchText = vi.fn(async (url: string) => `內文 ${url}`)
    let clock = 0
    const parkedSleep = deferred<void>()
    const sleeps: number[] = []
    // The cooldown wait parks; releasing it moves the shared clock past the cooldown.
    const sleep = async (delayMs: number) => {
      sleeps.push(delayMs)
      await parkedSleep.promise
      clock += delayMs
    }
    const limiter = new HostRateLimiter({ now: () => clock, sleep })
    limiter.penalize(HOST, 60_000)
    const { service } = makeService(db, fixtureProvider(fetchText), {
      rateLimiter: limiter,
      nowMs: () => clock,
      sleep,
    })

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(sleeps).toEqual([60_000]))
    service.cancelChapterPrefetch('reader', 'book')
    parkedSleep.resolve()
    await settle()

    expect(limiter.cooldownRemainingMs(HOST)).toBe(0)
    expect(fetchText).not.toHaveBeenCalled()
    expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('cancelled')
    db.close()
  })

  it('backs off 30s per straight failure and fails the job after five, logging without user or url', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 3 })
    const fetchText = vi.fn(async (url: string) => {
      throw new Error(`upstream broke at ${url}`)
    })
    const { service, clock, warn } = makeService(db, fixtureProvider(fetchText))

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('failed'))

    expect(fetchText).toHaveBeenCalledTimes(5)
    expect(new Set(fetchText.mock.calls.map(([url]) => url))).toEqual(new Set([chapterUrl('book', 0)]))
    expect(clock.sleeps.filter((delayMs) => delayMs >= 30_000)).toEqual([30_000, 60_000, 90_000, 120_000])
    const status = service.getChapterPrefetch('reader', 'book')
    expect(status).toMatchObject({ state: 'failed', nextIndex: 0 })
    expect(status?.error).toContain('upstream broke at')
    expect(status?.error).not.toContain(chapterUrl('book', 0))
    expect(warn).toHaveBeenCalledTimes(1)
    const [details, message] = warn.mock.calls[0]
    expect(details).toMatchObject({ bookId: 'book', chapterIndex: 0 })
    expect(JSON.stringify(details)).not.toContain('reader')
    expect(JSON.stringify(details)).not.toContain(chapterUrl('book', 0))
    expect(message).toEqual(expect.any(String))
    db.close()
  })

  it('resets the failure count after any successful chapter', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 3 })
    const failuresLeft = new Map([[chapterUrl('book', 0), 4], [chapterUrl('book', 1), 4]])
    const fetchText = vi.fn(async (url: string) => {
      const left = failuresLeft.get(url) ?? 0
      if (left > 0) {
        failuresLeft.set(url, left - 1)
        throw new Error('暫時失敗')
      }
      return `內文 ${url}`
    })
    const { service, clock } = makeService(db, fixtureProvider(fetchText))

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))

    expect(clock.sleeps.filter((delayMs) => delayMs >= 30_000)).toEqual([
      30_000, 60_000, 90_000, 120_000, 30_000, 60_000, 90_000, 120_000,
    ])
    expect(cachedIndexes(db, 'book')).toEqual([0, 1, 2])
    db.close()
  })

  it('moves a running job back to an earlier fromIndex and ignores a later one', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 8 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 5)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    // Rewound while chapter 5 is still in flight.
    expect(service.startChapterPrefetch('reader', 'book', 2)).toMatchObject({
      state: 'running', fromIndex: 2, nextIndex: 2, total: 6,
    })
    expect(service.startChapterPrefetch('reader', 'book', 7)).toMatchObject({ fromIndex: 2, nextIndex: 2 })
    for (let index = 0; index < 6; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    // Chapter 5 was cached on the first pass, so the second pass skips it.
    expect(upstream.urls()).toEqual([5, 2, 3, 4, 6, 7].map((index) => chapterUrl('book', index)))
    expect(service.getChapterPrefetch('reader', 'book')).toMatchObject({ fromIndex: 2, nextIndex: 8, cached: 6 })
    db.close()
  })

  it('caps running jobs at six per user and twelve overall', async () => {
    const db = initDb(':memory:')
    const books = (userId: string, count: number) => Array.from({ length: count }, (_, index) => `${userId}${index + 1}`)
    for (const [userId, count] of [['a', 7], ['b', 6], ['c', 1]] as const) {
      for (const id of books(userId, count)) seedBook(db, { id, userId, chapterCount: 1 })
    }
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    for (const id of books('a', 6)) service.startChapterPrefetch('a', id, 0)
    const perUser = (() => {
      try {
        service.startChapterPrefetch('a', 'a7', 0)
        return null
      } catch (error) {
        return error
      }
    })()
    expect(perUser).toBeInstanceOf(WebSourcePrefetchLimitError)
    expect(perUser).toMatchObject({ message: '同時在背景下載的書已達上限' })
    // Starting a job that is already running is not a new job.
    expect(service.startChapterPrefetch('a', 'a1', 0).state).toBe('running')
    for (const id of books('b', 6)) service.startChapterPrefetch('b', id, 0)
    expect(() => service.startChapterPrefetch('c', 'c1', 0)).toThrow(WebSourcePrefetchLimitError)

    // A cancelled job frees its slot.
    service.cancelChapterPrefetch('b', 'b6')
    expect(service.startChapterPrefetch('c', 'c1', 0).state).toBe('running')

    for (const id of [...books('a', 6), ...books('b', 5), 'c1']) service.cancelChapterPrefetch(id[0], id)
    for (let index = 0; index < upstream.calls.length; index += 1) await upstream.resolveNext(index)
    await settle()
    db.close()
  })

  it('stops a bounded prefetch after its chapter limit, counting cached chapters', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 20 })
    seedCache(db, 'book', 2)
    const fetched: string[] = []
    const { service } = makeService(db, fixtureProvider(async (url) => {
      fetched.push(url)
      return '內文'
    }))

    service.startChapterPrefetch('reader', 'book', 0, 10)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(cachedIndexes(db, 'book')).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(fetched).toEqual([0, 1, 3, 4, 5, 6, 7, 8, 9].map((index) => chapterUrl('book', index)))
    db.close()
  })

  it('lifts the limit of a running bounded job when an unbounded start arrives', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 5 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0, 2)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    service.startChapterPrefetch('reader', 'book', 0)
    for (let index = 0; index < 5; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(cachedIndexes(db, 'book')).toEqual([0, 1, 2, 3, 4])
    db.close()
  })

  it('widens a running bounded job when a bounded start overlaps it', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 8 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0, 2)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    service.startChapterPrefetch('reader', 'book', 1, 3)
    for (let index = 0; index < 4; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(cachedIndexes(db, 'book')).toEqual([0, 1, 2, 3])
    db.close()
  })

  it('joins a bounded start that begins exactly where the running bounded job ends', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 8 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0, 2)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    service.startChapterPrefetch('reader', 'book', 2, 2)
    for (let index = 0; index < 4; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(cachedIndexes(db, 'book')).toEqual([0, 1, 2, 3])
    db.close()
  })

  it('moves a running bounded job to a bounded start far from its range', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 30 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0, 5)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    // The reader jumped ahead: the chapters left behind are not worth the source quota.
    expect(service.startChapterPrefetch('reader', 'book', 20, 2)).toMatchObject({ fromIndex: 20, nextIndex: 20 })
    for (let index = 0; index < 3; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(cachedIndexes(db, 'book')).toEqual([0, 20, 21])
    db.close()
  })

  it('prefetches to the end when reading the preferred source or a book outside any work', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'solo', chapterCount: 14 })
    seedBook(db, { id: 'preferred', chapterCount: 14 })
    seedWork(db, { id: 'work', preferredBookId: 'preferred', memberIds: ['preferred'] })
    const { service } = makeService(db, fixtureProvider(async () => '內文'))

    service.startReadingPrefetch('reader', 'solo', 1)
    service.startReadingPrefetch('reader', 'preferred', 1)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'solo')?.state).toBe('done'))
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'preferred')?.state).toBe('done'))
    expect(cachedIndexes(db, 'solo')).toHaveLength(13)
    expect(cachedIndexes(db, 'preferred')).toHaveLength(13)
    db.close()
  })

  it('prefetches the ten chapters before and after the current one when reading a non-preferred source', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'preferred', chapterCount: 30 })
    seedBook(db, { id: 'other', chapterCount: 30 })
    seedWork(db, { id: 'work', preferredBookId: 'preferred', memberIds: ['preferred', 'other'] })
    const { service } = makeService(db, fixtureProvider(async () => '內文'))

    service.startReadingPrefetch('reader', 'other', 15)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'other')?.state).toBe('done'))
    expect(cachedIndexes(db, 'other')).toEqual(Array.from({ length: 21 }, (_, offset) => 5 + offset))

    // Near the start of the book the window is cut at chapter 0.
    service.startReadingPrefetch('reader', 'other', 2)
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'other')?.state).toBe('done'))
    expect(cachedIndexes(db, 'other')).toEqual(Array.from({ length: 26 }, (_, offset) => offset))
    db.close()
  })

  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, offset) => from + offset)

  it('reading the preferred source also prefetches the matching chapters, ten either side, of every other source, itself first', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'a', titles: storyTitles(0, 30) })
    // One extra prologue: every chapter sits one index later than on `a`.
    seedBook(db, { id: 'b', titles: ['序章 楔子', ...storyTitles(0, 30)] })
    // Starts two chapters in: every chapter sits two indexes earlier.
    seedBook(db, { id: 'c', titles: storyTitles(2, 30) })
    seedWork(db, { id: 'work', preferredBookId: 'a', memberIds: ['a', 'b', 'c'] })
    const fetched: string[] = []
    const { service } = makeService(db, fixtureProvider(async (url) => {
      fetched.push(url)
      return '內文'
    }))

    expect(service.startReadingPrefetch('reader', 'a', 15)).toMatchObject({ state: 'running', fromIndex: 5 })

    for (const id of ['a', 'b', 'c']) {
      await vi.waitFor(() => expect(service.getChapterPrefetch('reader', id)?.state).toBe('done'))
    }
    // `a` from ten chapters back to its end; chapter 15 is 16 on `b` and 13 on `c`.
    expect(cachedIndexes(db, 'a')).toEqual(range(5, 30))
    expect(cachedIndexes(db, 'b')).toEqual(range(6, 27))
    expect(cachedIndexes(db, 'c')).toEqual(range(3, 24))
    expect(fetched[0]).toBe(chapterUrl('a', 5))
    db.close()
  })

  it('reading a non-preferred source prefetches the matching chapters of the others, the preferred one included', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'a', titles: storyTitles(0, 30) })
    seedBook(db, { id: 'b', titles: ['序章 楔子', ...storyTitles(0, 30)] })
    seedWork(db, { id: 'work', preferredBookId: 'a', memberIds: ['a', 'b'] })
    const { service } = makeService(db, fixtureProvider(async () => '內文'))

    service.startReadingPrefetch('reader', 'b', 16)

    for (const id of ['a', 'b']) {
      await vi.waitFor(() => expect(service.getChapterPrefetch('reader', id)?.state).toBe('done'))
    }
    expect(cachedIndexes(db, 'b')).toEqual(range(6, 27))
    expect(cachedIndexes(db, 'a')).toEqual(range(5, 26))
    db.close()
  })

  it('places the other source by the next chapter it can match when the current one has no usable name', async () => {
    const db = initDb(':memory:')
    const titles = storyTitles(0, 30)
    // Chapters 14 and 15 carry only an ordinal on both sources, so neither can be matched by name.
    const unnamed = (list: string[], at: number[]) => list.map((title, index) => (at.includes(index) ? `第${index + 1}章` : title))
    seedBook(db, { id: 'a', titles: unnamed(titles, [14, 15]) })
    seedBook(db, { id: 'b', titles: ['序章 楔子', ...unnamed(titles, [14, 15])] })
    seedWork(db, { id: 'work', preferredBookId: 'a', memberIds: ['a', 'b'] })
    const { service } = makeService(db, fixtureProvider(async () => '內文'))

    service.startReadingPrefetch('reader', 'a', 14)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'b')?.state).toBe('done'))
    // Chapter 16 of `a` is chapter 17 of `b`, two past the reader: the window is still centred on 15.
    expect(cachedIndexes(db, 'b')).toEqual(range(5, 26))
    service.cancelChapterPrefetch('reader', 'a')
    await settle()
    db.close()
  })

  it('leaves another source alone when neither the current chapter nor the next ten can be matched in it', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'a', titles: storyTitles(0, 40) })
    // Only carries the tail of the story.
    seedBook(db, { id: 'tail', titles: storyTitles(25, 40) })
    seedWork(db, { id: 'work', preferredBookId: null, memberIds: ['a', 'tail'] })
    const { service } = makeService(db, fixtureProvider(async () => '內文'))

    service.startReadingPrefetch('reader', 'a', 3)

    // With no preferred source recorded the book being read is walked to its end.
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'a')?.state).toBe('done'))
    expect(cachedIndexes(db, 'a')).toEqual(range(0, 40))
    expect(service.getChapterPrefetch('reader', 'tail')).toBeNull()
    expect(cachedIndexes(db, 'tail')).toEqual([])
    db.close()
  })

  it('looks exactly ten chapters past the reader for a chapter another source can match', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'a', titles: storyTitles(0, 40) })
    // Story chapter 14 is ten past the reader's chapter 4; chapter 15 is eleven past it.
    seedBook(db, { id: 'reach', titles: storyTitles(13, 40) })
    seedBook(db, { id: 'beyond', titles: storyTitles(14, 40) })
    seedWork(db, { id: 'work', preferredBookId: null, memberIds: ['a', 'reach', 'beyond'] })
    const { service } = makeService(db, fixtureProvider(async () => '內文'))

    service.startReadingPrefetch('reader', 'a', 3)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'reach')?.state).toBe('done'))
    expect(service.getChapterPrefetch('reader', 'beyond')).toBeNull()
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'a')?.state).toBe('done'))
    db.close()
  })

  it('gives the last free job slot to the other source that joined the work first', async () => {
    const db = initDb(':memory:')
    for (const id of ['a', 'b', 'c']) seedBook(db, { id, titles: storyTitles(0, 30) })
    seedWork(db, { id: 'work', preferredBookId: 'a', memberIds: ['c', 'b', 'a'] })
    const solos = ['s1', 's2', 's3', 's4']
    for (const id of solos) seedBook(db, { id, chapterCount: 1 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)
    for (const id of solos) service.startChapterPrefetch('reader', id, 0)

    // `a` takes the fifth slot; of b and c (same created_at) the one ordered first by id takes the sixth.
    service.startReadingPrefetch('reader', 'a', 0)
    expect(service.getChapterPrefetch('reader', 'b')).toMatchObject({ state: 'running' })
    expect(service.getChapterPrefetch('reader', 'c')).toBeNull()

    for (const id of [...solos, 'a', 'b']) service.cancelChapterPrefetch('reader', id)
    for (let index = 0; index < upstream.calls.length; index += 1) await upstream.resolveNext(index)
    await settle()
    db.close()
  })

  it('still starts the book being read when another source is a TXT edition or would exceed the running-job cap', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'a', titles: storyTitles(0, 12) })
    seedBook(db, { id: 'b', titles: storyTitles(0, 12) })
    seedBook(db, { id: 'txt', titles: storyTitles(0, 12), sourceType: 'txt' })
    seedWork(db, { id: 'work', preferredBookId: 'a', memberIds: ['a', 'b', 'txt'] })
    const solos = ['s1', 's2', 's3', 's4', 's5']
    for (const id of solos) seedBook(db, { id, chapterCount: 1 })
    const upstream = parkedProvider()
    const { service, warn } = makeService(db, upstream.provider)
    for (const id of solos) service.startChapterPrefetch('reader', id, 0)

    // `a` takes the sixth and last slot; `b` finds none and is skipped without failing the request.
    expect(service.startReadingPrefetch('reader', 'a', 0)).toMatchObject({ state: 'running' })
    expect(service.getChapterPrefetch('reader', 'b')).toBeNull()
    expect(service.getChapterPrefetch('reader', 'txt')).toBeNull()
    expect(warn).not.toHaveBeenCalled()

    for (const id of [...solos, 'a']) service.cancelChapterPrefetch('reader', id)
    for (let index = 0; index < upstream.calls.length; index += 1) await upstream.resolveNext(index)
    await settle()
    db.close()
  })

  it('leaves a running unbounded job alone when a bounded start arrives', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 4 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 2)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    // Neither rewinds the job to chapter 0 nor caps it at one chapter.
    service.startChapterPrefetch('reader', 'book', 0, 1)
    for (let index = 0; index < 2; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    expect(cachedIndexes(db, 'book')).toEqual([2, 3])
    db.close()
  })

  it('reports a missing, foreign or non-web book as not found', () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 1 })
    seedBook(db, { id: 'txt-book', chapterCount: 0, sourceType: 'txt' })
    const { service } = makeService(db, parkedProvider().provider)

    expect(() => service.startChapterPrefetch('reader', 'missing', 0)).toThrow(WebSourceNotFoundError)
    expect(() => service.startChapterPrefetch('someone-else', 'book', 0)).toThrow(WebSourceNotFoundError)
    expect(() => service.startChapterPrefetch('reader', 'txt-book', 0)).toThrow(WebSourceNotFoundError)
    expect(service.getChapterPrefetch('reader', 'book')).toBeNull()
    expect(service.getChapterPrefetch('someone-else', 'book')).toBeNull()
    db.close()
  })

  it('ends the job without an unhandled rejection when the book is deleted mid-way', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 3 })
    const upstream = parkedProvider()
    const { service, warn } = makeService(db, upstream.provider)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      service.startChapterPrefetch('reader', 'book', 0)
      await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
      db.prepare('DELETE FROM web_book_chapters WHERE book_id = ?').run('book')
      db.prepare('DELETE FROM books WHERE id = ?').run('book')
      await upstream.resolveNext(0)

      await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(upstream.calls.length).toBe(1)
      expect(db.prepare('SELECT COUNT(*) AS count FROM web_source_chapter_cache').get()).toEqual({ count: 0 })
      expect(unhandled).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
      db.close()
    }
  })

  it('follows the chapter rows when a directory refresh rewrites them mid-way', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 4 })
    const upstream = parkedProvider()
    const { service } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0)
    await upstream.resolveNext(0)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(2))
    // Refresh: chapter 1 disappears and the rest shift down, with one new chapter at the end.
    db.prepare('DELETE FROM web_book_chapters WHERE book_id = ?').run('book')
    const insert = db.prepare(
      `INSERT INTO web_book_chapters (book_id, user_id, chapter_index, title, url, chapter_key, created_at)
       VALUES ('book', 'reader', ?, ?, ?, ?, ?)`,
    )
    const refreshed = [0, 2, 3, 9].map((n) => chapterUrl('book', n))
    refreshed.forEach((url, index) => insert.run(index, `第${index + 1}章`, url, url, NOW))
    for (let index = 1; index < 4; index += 1) await upstream.resolveNext(index)

    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    // The job resumes at index 2 of the new rows; the old chapter 1 was in flight.
    expect(upstream.urls()).toEqual([0, 1, 3, 9].map((n) => chapterUrl('book', n)))
    // The chapter dropped by the refresh finished after its row was gone and was not stored.
    expect(cachedIndexes(db, 'book')).toEqual([0, 2, 3])
    db.close()
  })

  it('marks a job that outlives six hours as failed', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 3 })
    const upstream = parkedProvider()
    const { service, clock } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    clock.advance(6 * 60 * 60_000 + 1)

    expect(service.getChapterPrefetch('reader', 'book')).toMatchObject({ state: 'failed' })
    await upstream.resolveNext(0)
    await settle()
    expect(upstream.calls.length).toBe(1)
    db.close()
  })

  it('keeps a job running for the full six hours', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 3 })
    const upstream = parkedProvider()
    const { service, clock } = makeService(db, upstream.provider)

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(upstream.calls.length).toBe(1))
    clock.advance(6 * 60 * 60_000)
    expect(service.getChapterPrefetch('reader', 'book')).toMatchObject({ state: 'running' })
    clock.advance(1)
    expect(service.getChapterPrefetch('reader', 'book')).toMatchObject({ state: 'failed' })

    await upstream.resolveNext(0)
    await settle()
    db.close()
  })

  it('queues an interactive window behind at most one background chapter', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 30 })
    const background = deferred<string>()
    const order: string[] = []
    const fetchText = vi.fn(async (url: string) => {
      order.push(url)
      return url === chapterUrl('book', 0) ? background.promise : `內文 ${url}`
    })
    const { service } = makeService(db, fixtureProvider(fetchText))

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(order).toEqual([chapterUrl('book', 0)]))
    const window = service.readChapterWindow('reader', 'book', { center: 20, before: 0, after: 6 })
    await settle()
    background.resolve('背景內文')
    const result = await window

    expect(result.chapters.map((chapter) => chapter.index)).toEqual([20, 21, 22, 23, 24, 25, 26])
    // Every interactive chapter went out before the background job's next chapter.
    expect(order.slice(0, 8)).toEqual([0, 20, 21, 22, 23, 24, 25, 26].map((index) => chapterUrl('book', index)))
    await vi.waitFor(() => expect(service.getChapterPrefetch('reader', 'book')?.state).toBe('done'))
    db.close()
  })

  it('does not hold an interactive read behind a background fetch waiting on the quota reserve', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 3 })
    const fetchText = vi.fn(async (url: string) => `內文 ${url}`)
    const sleeps: number[] = []
    // Sleeps never end: anything that has to wait would hang the test.
    const sleep = (delayMs: number) => {
      sleeps.push(delayMs)
      return new Promise<void>(() => {})
    }
    const limiter = new HostRateLimiter({ now: () => 0, sleep })
    limiter.configureHost(HOST, { intervalMs: 1, burst: 10, quota: { capacity: 3, refillPerSecond: 0.001, backgroundReserve: 2 } })
    const { service } = makeService(db, fixtureProvider(fetchText), { rateLimiter: limiter, nowMs: () => 0, sleep })

    service.startChapterPrefetch('reader', 'book', 0)
    // Chapter 0 used the one background token; chapter 1 now waits for the reserve.
    await vi.waitFor(() => expect(sleeps.length).toBe(1))
    expect(fetchText.mock.calls.map(([url]) => url)).toEqual([chapterUrl('book', 0)])

    const result = await service.readChapterWindow('reader', 'book', { center: 1, before: 0, after: 0 })

    expect(result.chapters[0].text).toBe(`內文 ${chapterUrl('book', 1)}`)
    expect(fetchText.mock.calls.map(([url]) => url)).toEqual([0, 1].map((index) => chapterUrl('book', index)))
    service.cancelChapterPrefetch('reader', 'book')
    db.close()
  })

  it('fails an interactive read fast while a background fetch of the same chapter waits out a long cooldown', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book', chapterCount: 2 })
    const fetchText = vi.fn(async () => {
      throw new WebSourceHttpError(HOST, 429, 600_000)
    })
    const sleeps: number[] = []
    const sleep = (delayMs: number) => {
      sleeps.push(delayMs)
      return new Promise<void>(() => {})
    }
    const { service } = makeService(db, fixtureProvider(fetchText), { nowMs: () => 0, sleep })

    service.startChapterPrefetch('reader', 'book', 0)
    await vi.waitFor(() => expect(sleeps).toEqual([600_000]))

    const failure = await service.readChapterWindow('reader', 'book', { center: 0, before: 0, after: 0 })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(WebSourceRateLimitedError)
    expect(failure).toMatchObject({ retryAfterMs: 600_000 })
    expect(fetchText).toHaveBeenCalledTimes(1)
    service.cancelChapterPrefetch('reader', 'book')
    db.close()
  })
})
