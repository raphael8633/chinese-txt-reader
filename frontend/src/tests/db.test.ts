import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db, RaphReaderDb } from '../db.js'
import {
  GLOBAL_SETTINGS_KEY, localBookToBook, readBookContentChunks, saveBookForOffline, settingsToLocal, syncOfflineBooks, toLocalBook,
} from '../offline.js'
import { DEFAULT_SETTINGS } from '../utils/readerUtils.js'

class RaphReaderDbV2 extends Dexie {
  constructor(name: string) {
    super(name)
    this.version(1).stores({
      books: 'bookId, title, downloadedAt',
      content: 'bookId, cachedAt',
      progress: 'bookId, updatedAt',
      settings: 'bookId',
    })
    this.version(2).stores({
      books: 'bookId, title, downloadedAt',
      content: 'bookId',
      progress: 'bookId, updatedAt',
      settings: 'bookId',
    })
  }
}

describe('RaphReaderDb migrations', () => {
  afterEach(async () => {
    db.close()
    await Dexie.delete('raph-reader')
    vi.restoreAllMocks()
  })

  it('upgrades v2 content storage without changing the old content primary key', async () => {
    const oldDb = new RaphReaderDbV2('raph-reader')
    await oldDb.open()
    await oldDb.table('books').put({
      bookId: 'book-1',
      title: '舊書',
      downloadedAt: '2026-05-12T00:00:00.000Z',
      isAvailableOffline: true,
    })
    await oldDb.table('content').put({
      bookId: 'book-1',
      text: '舊整本 cache',
      cachedAt: '2026-05-12T00:00:00.000Z',
    })
    oldDb.close()

    const nextDb = new RaphReaderDb()
    await expect(nextDb.open()).resolves.toBe(nextDb)

    expect(nextDb.tables.map(table => table.name)).toContain('contentChunks')
    await expect(nextDb.table('content').toArray()).resolves.toEqual([])
    await expect(nextDb.contentChunks.toArray()).resolves.toEqual([])
    await expect(nextDb.books.get('book-1')).resolves.toMatchObject({
      bookId: 'book-1',
      isAvailableOffline: false,
    })

    nextDb.close()
  })

  it('marks a book offline only after chunks and the app shell service worker are ready', async () => {
    let resolveReady!: () => void
    const ready = new Promise<ServiceWorkerRegistration>(resolve => {
      resolveReady = () => resolve({} as ServiceWorkerRegistration)
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready },
    })
    await db.open()

    let completed = false
    const savePromise = saveBookForOffline({
      id: 'book-2',
      title: '離線測試',
      charCount: 4,
      fileSize: 8,
      createdAt: '2026-05-13T00:00:00.000Z',
    }, '第一段\n第二段').then(() => {
      completed = true
    })

    await waitForStoredBook('book-2')
    await expect(db.contentChunks.where('bookId').equals('book-2').count()).resolves.toBe(1)
    await expect(db.books.get('book-2')).resolves.toMatchObject({
      bookId: 'book-2',
      isAvailableOffline: false,
    })
    expect(completed).toBe(false)

    resolveReady()
    await savePromise

    await expect(db.books.get('book-2')).resolves.toMatchObject({
      bookId: 'book-2',
      isAvailableOffline: true,
    })
  })

  it('splits long text into 128 Ki-character chunks and reads them back in chunk order', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve({} as ServiceWorkerRegistration) },
    })
    await db.open()
    const text = `${'甲'.repeat(128 * 1024)}${'乙'.repeat(128 * 1024)}尾`
    await saveBookForOffline({
      id: 'book-long', title: '長篇', charCount: text.length, fileSize: text.length * 3, createdAt: '2026-05-13T00:00:00.000Z',
    }, text)

    const stored = await db.contentChunks.where('bookId').equals('book-long').toArray()
    expect(stored.map(chunk => [chunk.chunkIndex, chunk.text.length]).sort((a, b) => a[0] - b[0]))
      .toEqual([[0, 128 * 1024], [1, 128 * 1024], [2, 1]])
    expect(await readBookContentChunks('book-long')).toBe(text)
  })

  it('keeps the work id on an offline copy so the offline library groups editions by work', () => {
    const book = { id: 'web-a', title: '同名書', charCount: 0, fileSize: 0, createdAt: '2026-08-01T00:00:00Z',
      sourceType: 'web' as const, workId: 'w1' }
    expect(localBookToBook(toLocalBook(book, '2026-11-13T00:00:00Z', true)).workId).toBe('w1')
  })

  it('refreshes the work id of copies downloaded earlier from the online library', async () => {
    await db.open()
    const base = { id: 'web-a', title: '同名書', charCount: 0, fileSize: 0, createdAt: '2026-08-01T00:00:00Z', sourceType: 'web' as const }
    await db.books.put(toLocalBook(base, '2026-11-01T00:00:00Z', true))
    await db.books.put(toLocalBook({ ...base, id: 'web-b', workId: 'old' }, '2026-11-01T00:00:00Z', true))
    await syncOfflineBooks([{ ...base, workId: 'w1' }, { ...base, id: 'web-b' }])
    expect((await db.books.get('web-a'))?.workId).toBe('w1')
    expect((await db.books.get('web-b'))?.workId).toBeUndefined()
  })
})

describe('offline copies after a server-side manifest change', () => {
  afterEach(async () => {
    db.close()
    await Dexie.delete('raph-reader')
  })

  it('adopts the server manifest and moves device chapters to their new indices, keeping the copy offline', async () => {
    await db.open()
    const chapter = (index: number, url: string) => ({ index, title: `章 ${url}`, sourceUrl: `https://x.test/${url}` })
    const base = { id: 'web-a', title: '線上書', charCount: 0, fileSize: 0, createdAt: '2026-08-01T00:00:00Z', sourceType: 'web' as const }
    await db.books.put(toLocalBook({ ...base, manifestVersion: 4, chapters: [chapter(0, 'a'), chapter(1, 'gone'), chapter(2, 'b')] },
      '2026-11-30T00:00:00Z', true))
    await db.webChapterCache.bulkPut([0, 1, 2].map(index => ({
      bookId: 'web-a', chapterIndex: index, title: `舊 ${index}`, sourceUrl: `https://x.test/${['a', 'gone', 'b'][index]}`,
      text: `正文 ${index}`, cachedAt: '2026-11-30T00:00:00Z',
    })))

    await syncOfflineBooks([{ ...base, manifestVersion: 5, paragraphCount: 2, chapters: [chapter(0, 'a'), chapter(1, 'b')] }])

    const local = await db.books.get('web-a')
    expect(local).toMatchObject({ manifestVersion: 5, isAvailableOffline: true, downloadedAt: '2026-11-30T00:00:00Z' })
    expect(local?.chapters?.map(item => item.sourceUrl)).toEqual(['https://x.test/a', 'https://x.test/b'])
    const rows = (await db.webChapterCache.where('bookId').equals('web-a').toArray())
      .sort((x, y) => x.chapterIndex - y.chapterIndex).map(row => [row.chapterIndex, row.text])
    expect(rows).toEqual([[0, '正文 0'], [1, '正文 2']])
  })
})

async function waitForStoredBook(bookId: string): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (await db.books.get(bookId)) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error(`Timed out waiting for ${bookId}`)
}

describe('global settings row', () => {
  afterEach(async () => {
    db.close()
    await Dexie.delete('raph-reader')
  })

  it('is stored under the __global__ key that existing installs already hold', async () => {
    await db.open()
    await db.settings.put(settingsToLocal({ ...DEFAULT_SETTINGS, fontSizePx: 21 }, GLOBAL_SETTINGS_KEY))
    expect(await db.settings.get('__global__')).toMatchObject({ bookId: '__global__', fontSizePx: 21 })
  })
})
