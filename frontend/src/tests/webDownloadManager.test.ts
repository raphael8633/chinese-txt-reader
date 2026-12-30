import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Book, WebSourceChapterWindow } from '../api.js'
import { db } from '../db.js'
import { AuthExpiredError, SourceBusyError } from '../errors.js'
import {
  __resetWebDownloadsForTests,
  cancelWebBookDownload,
  compatibleCachedWebChapters,
  getDownloadState,
  revalidateWebChapters,
  startWebBookDownload,
  toLocalWebChapters,
  type WebDownloadOptions,
} from '../webDownloadManager.js'

const BOOK_ID = 'web-book'
const NOW = new Date('2026-11-30T01:00:00.000Z').getTime()
const realSetImmediate = globalThis.setImmediate

/** Let fake-indexeddb (setImmediate-driven) and promise chains run without moving fake time. */
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>(resolve => realSetImmediate(resolve))
  }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

function webBook(chapterCount = 10): Book {
  return {
    id: BOOK_ID,
    title: '線上書',
    charCount: 0,
    fileSize: 0,
    chapters: Array.from({ length: chapterCount }, (_, index) => ({ index, title: `第${index + 1}章` })),
    createdAt: '2026-11-01T00:00:00.000Z',
    sourceType: 'web',
  }
}

/** Mirrors the backend window: `center` plus the next 7 chapters. */
function windowFrom(center: number, chapterCount = 10): WebSourceChapterWindow {
  const chapters = []
  for (let index = center; index <= Math.min(center + 7, chapterCount - 1); index += 1) {
    chapters.push({ index, title: `第${index + 1}章`, text: `內容${index}` })
  }
  return { chapters }
}

function busy(seconds: number, message = `來源站暫時限流，約 ${seconds} 秒後可再試`): SourceBusyError {
  return new SourceBusyError(message, seconds * 1000)
}

async function cachedIndices(): Promise<number[]> {
  const rows = await db.webChapterCache.where('bookId').equals(BOOK_ID).toArray()
  return rows.map(row => row.chapterIndex).sort((a, b) => a - b)
}

function centers(fetchChapter: ReturnType<typeof vi.fn>): number[] {
  return fetchChapter.mock.calls.map(([center]) => center as number)
}

function prefetchSpy(start: () => Promise<void> = () => Promise.resolve()) {
  const prefetch = {
    start: vi.fn((_fromIndex: number) => start()),
    cancel: vi.fn(() => Promise.resolve()),
  }
  return prefetch satisfies NonNullable<WebDownloadOptions['prefetch']>
}

describe('webDownloadManager automatic retry', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW)
    __resetWebDownloadsForTests()
    await db.open()
  })

  afterEach(async () => {
    __resetWebDownloadsForTests()
    vi.useRealTimers()
    db.close()
    await Dexie.delete('raph-reader')
  })

  it('waits out a source-busy window and resumes the same window automatically', async () => {
    const fetchChapter = vi.fn(async (center: number) => {
      if (fetchChapter.mock.calls.length === 1) throw busy(30)
      return windowFrom(center)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()

    expect(getDownloadState(BOOK_ID)).toMatchObject({
      status: 'running',
      downloaded: 0,
      waitingUntil: NOW + 30_000,
      waitReason: 'source-busy',
    })
    expect(centers(fetchChapter)).toEqual([0])

    await advance(29_999)
    expect(centers(fetchChapter)).toEqual([0])

    await advance(1)
    await download

    expect(centers(fetchChapter)).toEqual([0, 0, 8])
    const state = getDownloadState(BOOK_ID)
    expect(state).toMatchObject({ status: 'completed', downloaded: 10, total: 10 })
    expect(state?.waitingUntil).toBeUndefined()
    expect(state?.waitReason).toBeUndefined()
    expect(await cachedIndices()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect((await db.books.get(BOOK_ID))?.isAvailableOffline).toBe(true)
  })

  it('clears the waiting marker as soon as the retry fetch starts', async () => {
    let releaseRetry: (value: WebSourceChapterWindow) => void = () => undefined
    const fetchChapter = vi.fn((center: number) => {
      if (fetchChapter.mock.calls.length === 1) return Promise.reject(busy(5))
      if (fetchChapter.mock.calls.length === 2) {
        return new Promise<WebSourceChapterWindow>(resolve => { releaseRetry = resolve })
      }
      return Promise.resolve(windowFrom(center))
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    await advance(5_000)

    expect(centers(fetchChapter)).toEqual([0, 0])
    const state = getDownloadState(BOOK_ID)
    expect(state?.status).toBe('running')
    expect(state?.waitingUntil).toBeUndefined()
    expect(state?.waitReason).toBeUndefined()

    releaseRetry(windowFrom(0))
    await settle()
    await download
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')
  })

  it('clamps the source-busy wait between 1 second and 10 minutes', async () => {
    const tooShort = vi.fn(async (center: number) => {
      if (tooShort.mock.calls.length === 1) throw new SourceBusyError('限流', 0)
      return windowFrom(center)
    })
    const short = startWebBookDownload(webBook(), tooShort)
    await settle()
    expect(getDownloadState(BOOK_ID)?.waitingUntil).toBe(NOW + 1_000)
    await advance(1_000)
    await short
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')

    __resetWebDownloadsForTests()
    // A fresh download: the first run's chapters would otherwise be resumed.
    await db.webChapterCache.clear()
    const tooLong = vi.fn(async (center: number) => {
      if (tooLong.mock.calls.length === 1) throw new SourceBusyError('限流', 3_600_000)
      return windowFrom(center)
    })
    const startedAt = Date.now()
    const long = startWebBookDownload(webBook(), tooLong)
    await settle()
    expect(getDownloadState(BOOK_ID)?.waitingUntil).toBe(startedAt + 600_000)
    await advance(600_000)
    await long
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')
  })

  it('gives up after 20 consecutive source-busy responses with the last message', async () => {
    const fetchChapter = vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => {
      throw busy(1, `限流第 ${fetchChapter.mock.calls.length} 次`)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    for (let attempt = 1; attempt < 20; attempt += 1) {
      expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'running', waitReason: 'source-busy' })
      await advance(1_000)
    }
    await download

    expect(fetchChapter).toHaveBeenCalledTimes(20)
    const state = getDownloadState(BOOK_ID)
    expect(state).toMatchObject({
      status: 'error',
      errorMessage: '限流第 20 次',
      startChapterIndex: 0,
      downloaded: 0,
    })
    expect(state?.waitingUntil).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resets the busy streak after any successful window', async () => {
    // Window 0 is busy 19 times, then succeeds; window 8 is busy once more.
    // Without a reset the 20th busy response would end the download.
    let window0Busy = 0
    let window8Busy = 0
    const fetchChapter = vi.fn(async (center: number) => {
      if (center === 0 && window0Busy < 19) {
        window0Busy += 1
        throw busy(1)
      }
      if (center === 8 && window8Busy < 1) {
        window8Busy += 1
        throw busy(1)
      }
      return windowFrom(center)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    for (let i = 0; i < 19; i += 1) await advance(1_000)

    expect(getDownloadState(BOOK_ID)).toMatchObject({
      status: 'running',
      downloaded: 8,
      waitReason: 'source-busy',
    })

    await advance(1_000)
    await download
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 10 })
    expect(fetchChapter).toHaveBeenCalledTimes(22)
  })

  it('retries other failures after 5, 15 and 45 seconds and fails on the fourth', async () => {
    const fetchChapter = vi.fn(async (center: number) => {
      if (center === 8) throw new Error('network down')
      return windowFrom(center)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    expect(getDownloadState(BOOK_ID)).toMatchObject({
      status: 'running',
      downloaded: 8,
      waitingUntil: NOW + 5_000,
      waitReason: 'retry',
    })

    await advance(5_000)
    expect(centers(fetchChapter)).toEqual([0, 8, 8])
    expect(getDownloadState(BOOK_ID)?.waitingUntil).toBe(NOW + 5_000 + 15_000)

    await advance(15_000)
    expect(centers(fetchChapter)).toEqual([0, 8, 8, 8])
    expect(getDownloadState(BOOK_ID)?.waitingUntil).toBe(NOW + 20_000 + 45_000)

    await advance(44_999)
    expect(centers(fetchChapter)).toEqual([0, 8, 8, 8])
    await advance(1)
    await download

    expect(centers(fetchChapter)).toEqual([0, 8, 8, 8, 8])
    const state = getDownloadState(BOOK_ID)
    expect(state).toMatchObject({
      status: 'error',
      errorMessage: 'network down',
      startChapterIndex: 8,
      downloaded: 8,
    })
    expect(state?.waitingUntil).toBeUndefined()
    expect(state?.waitReason).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('completes when a failing window recovers within the automatic retries', async () => {
    let failures = 0
    const fetchChapter = vi.fn(async (center: number) => {
      if (center === 0 && failures < 3) {
        failures += 1
        throw new Error('temporary failure')
      }
      return windowFrom(center)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    await advance(5_000)
    await advance(15_000)
    await advance(45_000)
    await download

    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 10 })
    expect(await cachedIndices()).toHaveLength(10)
  })

  it('does not retry when the session has expired', async () => {
    const fetchChapter = vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => {
      throw new AuthExpiredError()
    })

    await startWebBookDownload(webBook(), fetchChapter)

    expect(fetchChapter).toHaveBeenCalledTimes(1)
    const state = getDownloadState(BOOK_ID)
    expect(state?.status).toBe('auth-expired')
    expect(state?.waitingUntil).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a pending wait immediately and never fetches again', async () => {
    const fetchChapter = vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => {
      throw busy(120)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    expect(getDownloadState(BOOK_ID)?.waitReason).toBe('source-busy')

    cancelWebBookDownload(BOOK_ID)
    const state = getDownloadState(BOOK_ID)
    expect(state?.status).toBe('cancelled')
    expect(state?.waitingUntil).toBeUndefined()
    expect(state?.waitReason).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)

    await download
    await advance(600_000)
    expect(fetchChapter).toHaveBeenCalledTimes(1)
    expect(getDownloadState(BOOK_ID)?.status).toBe('cancelled')
  })

  it('keeps the cancelled status when an in-flight fetch fails after cancel', async () => {
    let failInFlight: (error: Error) => void = () => undefined
    const fetchChapter = vi.fn((_center: number) => new Promise<WebSourceChapterWindow>((_resolve, reject) => {
      failInFlight = reject
    }))

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    cancelWebBookDownload(BOOK_ID)
    failInFlight(new Error('aborted'))
    await download
    await advance(60_000)

    expect(getDownloadState(BOOK_ID)?.status).toBe('cancelled')
    expect(fetchChapter).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not retry a window whose chapters are missing from the response', async () => {
    const fetchChapter = vi.fn(async (_center: number) => ({ chapters: [] }))

    await startWebBookDownload(webBook(), fetchChapter)

    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'error', startChapterIndex: 0 })
    expect(getDownloadState(BOOK_ID)?.errorMessage).toMatch(/來源未回傳完整的目標章節/)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('webDownloadManager server prefetch', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW)
    __resetWebDownloadsForTests()
    await db.open()
  })

  afterEach(async () => {
    __resetWebDownloadsForTests()
    vi.useRealTimers()
    db.close()
    await Dexie.delete('raph-reader')
  })

  it('asks the server to prefetch from the first chapter of a full download, once', async () => {
    const prefetch = prefetchSpy()
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center))

    await startWebBookDownload(webBook(), fetchChapter, { prefetch })

    expect(prefetch.start).toHaveBeenCalledTimes(1)
    expect(prefetch.start).toHaveBeenCalledWith(0)
    expect(prefetch.cancel).not.toHaveBeenCalled()
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')
  })

  it('prefetches from the requested start chapter of a ranged download', async () => {
    const prefetch = prefetchSpy()
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center))

    await startWebBookDownload(webBook(), fetchChapter, { startChapterIndex: 3, prefetch })

    expect(prefetch.start).toHaveBeenCalledTimes(1)
    expect(prefetch.start).toHaveBeenCalledWith(3)
    expect(centers(fetchChapter)).toEqual([3])
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', total: 7 })
  })

  it('downloads normally when the prefetch request fails or never answers', async () => {
    const rejected = prefetchSpy(() => Promise.reject(new Error('404 Not Found')))
    await startWebBookDownload(webBook(), vi.fn(async (center: number) => windowFrom(center)), { prefetch: rejected })
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')

    __resetWebDownloadsForTests()
    const hanging = prefetchSpy(() => new Promise(() => undefined))
    await startWebBookDownload(webBook(), vi.fn(async (center: number) => windowFrom(center)), { prefetch: hanging })
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')
    expect(hanging.start).toHaveBeenCalledTimes(1)
  })

  it('stops the server prefetch when the user cancels', async () => {
    const prefetch = prefetchSpy()
    const fetchChapter = vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => {
      throw busy(60)
    })

    const download = startWebBookDownload(webBook(), fetchChapter, { prefetch })
    await settle()
    cancelWebBookDownload(BOOK_ID)
    await download
    await settle()

    expect(prefetch.cancel).toHaveBeenCalledTimes(1)
    expect(getDownloadState(BOOK_ID)?.status).toBe('cancelled')
  })

  it('swallows a failing prefetch cancel', async () => {
    const prefetch = prefetchSpy()
    prefetch.cancel.mockImplementation(() => Promise.reject(new Error('404 Not Found')))
    const fetchChapter = vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => {
      throw busy(60)
    })

    const download = startWebBookDownload(webBook(), fetchChapter, { prefetch })
    await settle()
    cancelWebBookDownload(BOOK_ID)
    await download
    await settle()

    expect(prefetch.cancel).toHaveBeenCalledTimes(1)
    expect(getDownloadState(BOOK_ID)?.status).toBe('cancelled')
  })

  it('leaves the server prefetch running when the download fails', async () => {
    const prefetch = prefetchSpy()
    const fetchChapter = vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => {
      throw new AuthExpiredError()
    })

    await startWebBookDownload(webBook(), fetchChapter, { prefetch })
    await settle()

    expect(getDownloadState(BOOK_ID)?.status).toBe('auth-expired')
    expect(prefetch.start).toHaveBeenCalledTimes(1)
    expect(prefetch.cancel).not.toHaveBeenCalled()
  })

  it('does not prefetch a refresh or a missing-only download, even when cancelled', async () => {
    const refresh = prefetchSpy()
    const refreshDownload = startWebBookDownload(
      webBook(),
      vi.fn(async (_center: number): Promise<WebSourceChapterWindow> => { throw busy(60) }),
      { startChapterIndex: 2, refreshExisting: true, prefetch: refresh },
    )
    await settle()
    cancelWebBookDownload(BOOK_ID)
    await refreshDownload
    await settle()
    expect(refresh.start).not.toHaveBeenCalled()
    expect(refresh.cancel).not.toHaveBeenCalled()

    __resetWebDownloadsForTests()
    const missing = prefetchSpy()
    await startWebBookDownload(
      webBook(),
      vi.fn(async (center: number) => windowFrom(center)),
      { missingOnly: true, prefetch: missing },
    )
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')
    expect(missing.start).not.toHaveBeenCalled()
    expect(missing.cancel).not.toHaveBeenCalled()
  })

  it('does not include the prefetch hooks in the published state', async () => {
    const prefetch = prefetchSpy()
    await startWebBookDownload(webBook(), vi.fn(async (center: number) => windowFrom(center)), { prefetch })
    expect(Object.keys(getDownloadState(BOOK_ID) ?? {})).not.toContain('prefetch')
  })
})

describe('webDownloadManager resume and server-cached batches', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW)
    __resetWebDownloadsForTests()
    await db.open()
  })

  afterEach(async () => {
    __resetWebDownloadsForTests()
    vi.useRealTimers()
    db.close()
    await Dexie.delete('raph-reader')
  })

  async function seedDeviceChapters(indices: number[]): Promise<void> {
    await db.webChapterCache.bulkPut(toLocalWebChapters(
      BOOK_ID,
      indices.map(index => ({ index, title: `第${index + 1}章`, text: `內容${index}` })),
      '2026-11-29T00:00:00.000Z',
    ))
  }

  /** A cached-only server window that holds `held` chapters, `center` .. `center + 99`. */
  function serverHolding(held: (index: number) => boolean, chapterCount: number) {
    return vi.fn(async (center: number): Promise<WebSourceChapterWindow> => {
      const chapters = []
      for (let index = center; index < Math.min(center + 100, chapterCount); index += 1) {
        if (held(index)) chapters.push({ index, title: `第${index + 1}章`, text: `伺服器${index}` })
      }
      return { chapters }
    })
  }

  it('counts device chapters downloaded under a shifted manifest as done and re-keys them on the device', async () => {
    // Downloaded when the manifest still held chapter "x/removed" at index 1.
    await db.webChapterCache.bulkPut(toLocalWebChapters(BOOK_ID, [
      { index: 0, title: '一', sourceUrl: 'https://x.test/0', text: '內容0' },
      { index: 1, title: '刪', sourceUrl: 'https://x.test/removed', text: '已刪' },
      { index: 2, title: '二', sourceUrl: 'https://x.test/1', text: '內容1' },
      { index: 3, title: '三', sourceUrl: 'https://x.test/2', text: '內容2' },
    ], '2026-11-29T00:00:00.000Z'))
    const book: Book = {
      ...webBook(3),
      chapters: [0, 1, 2].map(index => ({ index, title: `第${index + 1}章`, sourceUrl: `https://x.test/${index}` })),
    }
    const fetchChapter = vi.fn(async (): Promise<WebSourceChapterWindow> => ({ chapters: [] }))

    await startWebBookDownload(book, fetchChapter, { missingOnly: false })
    await settle()

    expect(fetchChapter).not.toHaveBeenCalled()
    expect(getDownloadState(BOOK_ID)?.status).toBe('completed')
    const stored = (await db.webChapterCache.where('bookId').equals(BOOK_ID).toArray())
      .sort((a, b) => a.chapterIndex - b.chapterIndex)
      .map(row => [row.chapterIndex, row.sourceUrl, row.text])
    expect(stored).toEqual([
      [0, 'https://x.test/0', '內容0'],
      [1, 'https://x.test/1', '內容1'],
      [2, 'https://x.test/2', '內容2'],
    ])
  })

  it('resumes an interrupted full download from the chapters already on the device', async () => {
    await seedDeviceChapters([0, 1, 2, 3, 4])
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchChapter = vi.fn(async (center: number) => {
      await gate
      return windowFrom(center)
    })

    const download = startWebBookDownload(webBook(), fetchChapter)
    await settle()
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'running', downloaded: 5, total: 10 })

    release()
    await download

    expect(centers(fetchChapter)).toEqual([5])
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 10, total: 10 })
    expect((await db.books.get(BOOK_ID))?.isAvailableOffline).toBe(true)
  })

  it('still refetches every chapter of a refresh, ignoring device copies', async () => {
    await seedDeviceChapters([0, 1, 2, 3, 4])
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center))
    const fetchCachedWindow = serverHolding(() => true, 10)

    await startWebBookDownload(webBook(), fetchChapter, { refreshExisting: true, fetchCachedWindow })

    expect(centers(fetchChapter)).toEqual([0, 8])
    expect(fetchCachedWindow).not.toHaveBeenCalled()
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 10 })
  })

  it('takes chapters the server already holds in 100-chapter batches without the source-backed window', async () => {
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center, 150))
    const fetchCachedWindow = serverHolding(() => true, 150)

    await startWebBookDownload(webBook(150), fetchChapter, { fetchCachedWindow })

    expect(centers(fetchCachedWindow)).toEqual([0, 100])
    expect(fetchChapter).not.toHaveBeenCalled()
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 150, total: 150 })
    expect((await cachedIndices()).length).toBe(150)
  })

  it('falls back to the source-backed window only for chapters the server lacks', async () => {
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center, 20))
    const fetchCachedWindow = serverHolding(index => index < 3 || index >= 10, 20)

    await startWebBookDownload(webBook(20), fetchChapter, { fetchCachedWindow })

    expect(centers(fetchCachedWindow)).toEqual([0])
    expect(centers(fetchChapter)).toEqual([3])
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 20 })
  })

  it('retries a failed cached-only batch like any other window', async () => {
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center))
    const fetchCachedWindow = vi.fn(async (center: number): Promise<WebSourceChapterWindow> => {
      if (fetchCachedWindow.mock.calls.length === 1) throw new Error('network down')
      return serverHolding(() => true, 10)(center)
    })

    const download = startWebBookDownload(webBook(), fetchChapter, { fetchCachedWindow })
    await settle()
    expect(getDownloadState(BOOK_ID)).toMatchObject({ waitReason: 'retry' })
    await advance(5_000)
    await download

    expect(centers(fetchCachedWindow)).toEqual([0, 0])
    expect(fetchChapter).not.toHaveBeenCalled()
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 10 })
  })
})

describe('webDownloadManager served-text revalidation', () => {
  beforeEach(async () => {
    __resetWebDownloadsForTests()
    await db.open()
  })

  afterEach(async () => {
    __resetWebDownloadsForTests()
    db.close()
    await Dexie.delete('raph-reader')
  })

  /** Device rows 0..n-1 with text 內容i and hash h-i. */
  async function seedHashedChapters(indices: number[]): Promise<void> {
    await db.webChapterCache.bulkPut(toLocalWebChapters(
      BOOK_ID,
      indices.map(index => ({ index, title: `第${index + 1}章`, text: `內容${index}`, contentHash: `h-${index}` })),
      '2026-11-29T00:00:00.000Z',
    ))
  }

  /** The server serves 修補{i} with hash new-{i} for `changed` chapters, the device copy otherwise. */
  function server(changed: Set<number>, chapterCount = 10) {
    const hashes = vi.fn(async (center: number, after: number) => ({
      chapters: Array.from({ length: Math.min(after + 1, chapterCount - center) }, (_, offset) => {
        const index = center + offset
        return { index, contentHash: changed.has(index) ? `new-${index}` : `h-${index}` }
      }),
    }))
    const cachedWindow = vi.fn(async (center: number): Promise<WebSourceChapterWindow> => ({
      chapters: Array.from({ length: Math.min(100, chapterCount - center) }, (_, offset) => {
        const index = center + offset
        return changed.has(index)
          ? { index, title: `第${index + 1}章`, text: `修補${index}`, contentHash: `new-${index}` }
          : { index, title: `第${index + 1}章`, text: `內容${index}`, contentHash: `h-${index}` }
      }),
    }))
    return { hashes, cachedWindow }
  }

  async function deviceText(index: number): Promise<string | undefined> {
    return (await db.webChapterCache.get([BOOK_ID, index]))?.text
  }

  it('replaces device chapters whose served text changed, within the range only', async () => {
    await seedHashedChapters([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const { hashes, cachedWindow } = server(new Set([2, 4, 9]))

    const { updated } = await revalidateWebChapters(webBook(), { from: 1, to: 5 }, { fetchHashes: hashes, fetchCachedWindow: cachedWindow })

    expect(updated.map(row => [row.chapterIndex, row.text])).toEqual([[2, '修補2'], [4, '修補4']])
    expect(await deviceText(2)).toBe('修補2')
    expect(await deviceText(4)).toBe('修補4')
    expect(await deviceText(3)).toBe('內容3')
    expect(await deviceText(9)).toBe('內容9')
    expect(cachedWindow).toHaveBeenCalledTimes(1)
  })

  it("reports and stores which other sources' copy of each chapter is another edition", async () => {
    await seedHashedChapters([0, 1, 2, 3])
    await db.webChapterCache.update([BOOK_ID, 1], { differingSources: [{ bookId: 'gone', providerId: 'x', sourceUrl: null }] })
    const other = [{ bookId: 'uu', providerId: 'site-f', sourceUrl: 'https://uu.test/book' }]
    const hashes = vi.fn(async () => ({
      chapters: [0, 1, 2, 3].map(index => ({ index, contentHash: `h-${index}`, ...(index === 2 ? { differingSources: other } : {}) })),
    }))
    const cachedWindow = vi.fn(async (): Promise<WebSourceChapterWindow> => ({ chapters: [] }))

    const result = await revalidateWebChapters(webBook(), { from: 0, to: 3 }, { fetchHashes: hashes, fetchCachedWindow: cachedWindow })

    expect(result).toEqual({ updated: [], differing: { 0: [], 1: [], 2: other, 3: [] }, repairs: { 0: [], 1: [], 2: [], 3: [] } })
    expect(cachedWindow).not.toHaveBeenCalled()
    expect((await db.webChapterCache.get([BOOK_ID, 2]))?.differingSources).toEqual(other)
    expect((await db.webChapterCache.get([BOOK_ID, 1]))?.differingSources).toBeUndefined()
    expect(await deviceText(2)).toBe('內容2')
  })

  it('stores where filled-in text sits on device rows whose text is unchanged, and reports it', async () => {
    await seedHashedChapters([0, 1, 2])
    await db.webChapterCache.update([BOOK_ID, 0], { repairs: [{ start: 0, end: 1 }] })
    const hashes = vi.fn(async () => ({
      chapters: [0, 1, 2].map(index => ({ index, contentHash: `h-${index}`, ...(index === 1 ? { repairs: [{ start: 1, end: 3 }] } : {}) })),
    }))
    const cachedWindow = vi.fn(async (): Promise<WebSourceChapterWindow> => ({ chapters: [] }))

    const result = await revalidateWebChapters(webBook(), { from: 0, to: 2 }, { fetchHashes: hashes, fetchCachedWindow: cachedWindow })

    expect(result.repairs).toEqual({ 0: [], 1: [{ start: 1, end: 3 }], 2: [] })
    expect(result.updated).toEqual([])
    expect((await db.webChapterCache.get([BOOK_ID, 1]))?.repairs).toEqual([{ start: 1, end: 3 }])
    expect((await db.webChapterCache.get([BOOK_ID, 0]))?.repairs).toBeUndefined()
    expect(await deviceText(1)).toBe('內容1')
  })

  it('does nothing when no device row in range has a hash to compare', async () => {
    await db.webChapterCache.bulkPut(toLocalWebChapters(
      BOOK_ID, [{ index: 0, title: '第1章', text: '舊列' }], '2026-11-29T00:00:00.000Z',
    ))
    const { hashes, cachedWindow } = server(new Set([0]))

    expect(await revalidateWebChapters(webBook(), { from: 0, to: 5 }, { fetchHashes: hashes, fetchCachedWindow: cachedWindow }))
      .toEqual({ updated: [], differing: {}, repairs: {} })
    expect(cachedWindow).not.toHaveBeenCalled()
    expect(await deviceText(0)).toBe('舊列')
  })

  it('treats a device chapter whose served hash changed as not yet downloaded', async () => {
    await seedHashedChapters([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const { hashes, cachedWindow } = server(new Set([3]))
    const fetchChapter = vi.fn(async (center: number) => windowFrom(center))

    await startWebBookDownload(webBook(), fetchChapter, { fetchCachedWindow: cachedWindow, fetchChapterHashes: hashes })

    expect(await deviceText(3)).toBe('修補3')
    expect(fetchChapter).not.toHaveBeenCalled()
    expect(getDownloadState(BOOK_ID)).toMatchObject({ status: 'completed', downloaded: 10, total: 10 })
  })
})

describe('webChapterCache row helpers', () => {
  const row = (chapterIndex: number, sourceUrl?: string) => ({
    bookId: BOOK_ID, chapterIndex, title: `第${chapterIndex + 1}章`, text: `內文${chapterIndex}`, cachedAt: '2026-11-01T00:00:00Z',
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  })

  it('keeps only rows whose index is listed and whose sourceUrl matches the listed one', () => {
    const chapters = [
      { index: 0, sourceUrl: 'https://x.test/0' },
      { index: 1, sourceUrl: 'https://x.test/1' },
      { index: 2, sourceUrl: 'https://x.test/2' },
    ]
    const rows = [row(0, 'https://x.test/0'), row(1, 'https://stale.test/1'), row(2), row(5, 'https://x.test/5')]
    expect(compatibleCachedWebChapters(rows, chapters)).toEqual([row(0, 'https://x.test/0')])
  })

  it('accepts any row at a listed index whose chapter has no sourceUrl, preserving row order', () => {
    const chapters = [{ index: 3 }, { index: 1, sourceUrl: '' }]
    const rows = [row(3, 'https://any.test/3'), row(1), row(2)]
    expect(compatibleCachedWebChapters(rows, chapters)).toEqual([row(3, 'https://any.test/3'), row(1)])
    expect(compatibleCachedWebChapters(rows, [])).toEqual([])
  })

  it('re-indexes a row by its sourceUrl when the manifest shifted after a mid-book removal', () => {
    // Device rows were downloaded under a manifest that still held chapter "removed" at index 1.
    const chapters = [
      { index: 0, sourceUrl: 'https://x.test/a' },
      { index: 1, sourceUrl: 'https://x.test/c' },
      { index: 2, sourceUrl: 'https://x.test/d' },
    ]
    const rows = [row(0, 'https://x.test/a'), row(1, 'https://x.test/removed'), row(2, 'https://x.test/c'), row(3, 'https://x.test/d')]
    expect(compatibleCachedWebChapters(rows, chapters)).toEqual([
      row(0, 'https://x.test/a'),
      { ...row(2, 'https://x.test/c'), chapterIndex: 1 },
      { ...row(3, 'https://x.test/d'), chapterIndex: 2 },
    ])
  })

  it('keeps the newest row when two device rows carry the same sourceUrl', () => {
    const chapters = [{ index: 0, sourceUrl: 'https://x.test/a' }, { index: 1, sourceUrl: 'https://x.test/b' }]
    const stale = row(2, 'https://x.test/b')
    const fresh = { ...row(1, 'https://x.test/b'), text: '新內文', cachedAt: '2026-12-01T00:00:00Z' }
    expect(compatibleCachedWebChapters([stale, fresh], chapters)).toEqual([fresh])
    expect(compatibleCachedWebChapters([fresh, stale], chapters)).toEqual([fresh])
  })

  it('keeps where filled-in text sits on a fetched chapter\'s cache row', () => {
    expect(toLocalWebChapters(BOOK_ID, [{ index: 1, title: '第二章', text: '二三', repairs: [{ start: 1, end: 2 }] }], 't')[0].repairs)
      .toEqual([{ start: 1, end: 2 }])
    expect(toLocalWebChapters(BOOK_ID, [{ index: 1, title: '第二章', text: '二' }], 't')[0]).not.toHaveProperty('repairs')
  })

  it('keeps the sources a fetched chapter differs from on its cache row', () => {
    const other = [{ bookId: 'uu', providerId: 'site-f', sourceUrl: 'https://uu.test/book' }]
    expect(toLocalWebChapters(BOOK_ID, [{ index: 1, title: '第二章', text: '二', differingSources: other }], 't')[0].differingSources)
      .toEqual(other)
  })

  it('maps a fetched chapter window to cache rows stamped with one cachedAt', () => {
    expect(toLocalWebChapters(BOOK_ID, [
      { index: 4, title: '第五章', sourceUrl: 'https://x.test/4', sourceTimestamp: 't4', contentHash: 'h4', text: '五' },
      { index: 5, title: '第六章', text: '六' },
    ], '2026-11-30T01:00:00.000Z')).toEqual([
      {
        bookId: BOOK_ID, chapterIndex: 4, title: '第五章', sourceUrl: 'https://x.test/4', sourceTimestamp: 't4', contentHash: 'h4',
        text: '五', cachedAt: '2026-11-30T01:00:00.000Z',
      },
      {
        bookId: BOOK_ID, chapterIndex: 5, title: '第六章', sourceUrl: undefined, sourceTimestamp: undefined, contentHash: undefined,
        text: '六', cachedAt: '2026-11-30T01:00:00.000Z',
      },
    ])
    expect(toLocalWebChapters(BOOK_ID, [], 'x')).toEqual([])
  })
})
