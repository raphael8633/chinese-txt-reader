import { describe, expect, it, vi } from 'vitest'
import { initDb } from '../../../db.js'
import { WebSourceService } from '../WebSourceService.js'
import type { WebSourceProvider } from '../types.js'

type Db = ReturnType<typeof initDb>

const SEEDED_AT = '2026-11-01T00:00:00.000Z'

function provider(id: string, host: string, fetchChapterText: (url: string) => Promise<string>): WebSourceProvider {
  return {
    providerId: id,
    canHandle: (url) => new URL(url).hostname === host,
    search: vi.fn(),
    parseChapterList: vi.fn(),
    fetchChapterText: vi.fn(fetchChapterText),
  }
}

function seedBook(db: Db, options: { id: string; userId: string; providerId: string; urls: string[] }): void {
  db.prepare(
    `INSERT INTO books (
       id, user_id, title, original_filename, file_size, char_count, paragraph_count,
       chapters_json, source_type, source_url, provider_id, manifest_version, created_at, updated_at
     ) VALUES (?, ?, '共讀書', 'web:fixture', 0, 0, ?, '[]', 'web', ?, ?, 1, ?, ?)`,
  ).run(options.id, options.userId, options.urls.length, `https://dir.test/${options.id}`, options.providerId, SEEDED_AT, SEEDED_AT)
  const insert = db.prepare(
    `INSERT INTO web_book_chapters (book_id, user_id, chapter_index, title, url, chapter_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  options.urls.forEach((url, index) => insert.run(options.id, options.userId, index, `第${index + 1}章`, url, url, SEEDED_AT))
}

function cacheRows(db: Db, url: string): Array<{ book_id: string; user_id: string; text: string; fetched_at: string }> {
  return db.prepare(
    `SELECT book_id, user_id, text, fetched_at FROM web_source_chapter_cache
     WHERE source_url = ? ORDER BY book_id`,
  ).all(url) as Array<{ book_id: string; user_id: string; text: string; fetched_at: string }>
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const readOne = (service: WebSourceService, userId: string, bookId: string, refresh = false) =>
  service.readChapterWindow(userId, bookId, { center: 0, before: 0, after: 0, ...(refresh ? { refresh } : {}) })

describe('WebSourceService cross-book chapter cache', () => {
  const URL_1 = 'https://cz.test/n/1'

  it('serves a chapter another user already fetched without an upstream request', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls: [URL_1] })
    seedBook(db, { id: 'book-b', userId: 'bob', providerId: 'cz', urls: [URL_1] })
    const fetchText = vi.fn(async () => '第1章\n\n共用內文')
    let now = '2026-11-30T01:00:00.000Z'
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)], now: () => now })

    await readOne(service, 'alice', 'book-a')
    now = '2026-11-30T02:00:00.000Z'
    const bob = await readOne(service, 'bob', 'book-b')

    expect(fetchText).toHaveBeenCalledTimes(1)
    expect(bob.chapters[0]).toMatchObject({ text: '共用內文', sourceTimestamp: '2026-11-30T01:00:00.000Z' })
    // Bob's book now holds its own row, keeping the original fetch time.
    expect(cacheRows(db, URL_1)).toEqual([
      { book_id: 'book-a', user_id: 'alice', text: '第1章\n\n共用內文', fetched_at: '2026-11-30T01:00:00.000Z' },
      { book_id: 'book-b', user_id: 'bob', text: '第1章\n\n共用內文', fetched_at: '2026-11-30T01:00:00.000Z' },
    ])
    db.close()
  })

  it('takes the most recently fetched copy when several books hold the URL', async () => {
    const db = initDb(':memory:')
    for (const id of ['old', 'new', 'reader']) seedBook(db, { id, userId: id, providerId: 'cz', urls: [URL_1] })
    const insert = db.prepare(
      `INSERT INTO web_source_chapter_cache (book_id, user_id, source_url, text, content_hash, fetched_at)
       VALUES (?, ?, ?, ?, 'hash', ?)`,
    )
    insert.run('old', 'old', URL_1, '舊版', '2026-11-01T00:00:00.000Z')
    insert.run('new', 'new', URL_1, '新版', '2026-11-20T00:00:00.000Z')
    const fetchText = vi.fn(async () => 'unused')
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)] })

    await expect(readOne(service, 'reader', 'reader')).resolves.toMatchObject({
      chapters: [expect.objectContaining({ text: '新版', sourceTimestamp: '2026-11-20T00:00:00.000Z' })],
    })
    expect(fetchText).not.toHaveBeenCalled()
    db.close()
  })

  it('fetches a URL once when two users miss it at the same time and stores both rows', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls: [URL_1] })
    seedBook(db, { id: 'book-b', userId: 'bob', providerId: 'cz', urls: [URL_1] })
    const upstream = deferred<string>()
    const fetchText = vi.fn(() => upstream.promise)
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)] })

    const reads = Promise.all([readOne(service, 'alice', 'book-a'), readOne(service, 'bob', 'book-b')])
    await vi.waitFor(() => expect(fetchText).toHaveBeenCalled())
    upstream.resolve('同時內文')
    const [alice, bob] = await reads

    expect(fetchText).toHaveBeenCalledTimes(1)
    expect(alice.chapters[0].text).toBe('同時內文')
    expect(bob.chapters[0].text).toBe('同時內文')
    expect(cacheRows(db, URL_1).map((row) => [row.book_id, row.user_id])).toEqual([
      ['book-a', 'alice'], ['book-b', 'bob'],
    ])
    db.close()
  })

  it('never shares chapters between books on the generic provider', async () => {
    const db = initDb(':memory:')
    const url = 'https://blog.test/novel/1'
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'generic', urls: [url] })
    seedBook(db, { id: 'book-b', userId: 'bob', providerId: 'generic', urls: [url] })
    const fetchText = vi.fn(async () => '抽取結果')
    const service = new WebSourceService({ db, providers: [provider('generic', 'blog.test', fetchText)] })

    await readOne(service, 'alice', 'book-a')
    await readOne(service, 'bob', 'book-b')

    expect(fetchText).toHaveBeenCalledTimes(2)
    db.close()
  })

  it('does not lend a generic book\'s extraction to a book on the dedicated provider', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'old-generic', userId: 'alice', providerId: 'generic', urls: [URL_1] })
    seedBook(db, { id: 'dedicated', userId: 'bob', providerId: 'cz', urls: [URL_1] })
    const genericFetch = vi.fn(async () => '啟發式抽取')
    const czFetch = vi.fn(async () => '專站抽取')
    const service = new WebSourceService({
      db,
      providers: [provider('cz', 'cz.test', czFetch), provider('generic', 'cz.test', genericFetch)],
    })

    await readOne(service, 'alice', 'old-generic')
    const dedicated = await readOne(service, 'bob', 'dedicated')

    expect(dedicated.chapters[0].text).toBe('專站抽取')
    expect(czFetch).toHaveBeenCalledTimes(1)
    expect(cacheRows(db, URL_1).map((row) => [row.book_id, row.text])).toEqual([
      ['dedicated', '專站抽取'],
      ['old-generic', '啟發式抽取'],
    ])
    db.close()
  })

  it('does not let a book on the generic provider borrow a dedicated book\'s row', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'dedicated', userId: 'alice', providerId: 'cz', urls: [URL_1] })
    seedBook(db, { id: 'gen', userId: 'bob', providerId: 'generic', urls: [URL_1] })
    db.prepare(
      `INSERT INTO web_source_chapter_cache (book_id, user_id, source_url, text, content_hash, fetched_at)
       VALUES ('dedicated', 'alice', ?, '專站抽取', 'hash', ?)`,
    ).run(URL_1, SEEDED_AT)
    const czFetch = vi.fn(async () => 'unused')
    const genericFetch = vi.fn(async () => '啟發式抽取')
    const service = new WebSourceService({
      db,
      providers: [provider('cz', 'cz.test', czFetch), provider('generic', 'cz.test', genericFetch)],
    })

    const gen = await readOne(service, 'bob', 'gen')

    expect(gen.chapters[0].text).toBe('啟發式抽取')
    expect(genericFetch).toHaveBeenCalledTimes(1)
    expect(cacheRows(db, URL_1).map((row) => [row.book_id, row.text])).toEqual([
      ['dedicated', '專站抽取'],
      ['gen', '啟發式抽取'],
    ])
    db.close()
  })

  it('serves a supplemented chapter from the donor book cache', async () => {
    const db = initDb(':memory:')
    const donorUrl = 'https://cz.test/n/7'
    seedBook(db, { id: 'donor', userId: 'reader', providerId: 'cz', urls: [donorUrl] })
    seedBook(db, { id: 'primary', userId: 'reader', providerId: 'hj', urls: [donorUrl] })
    db.prepare(
      `INSERT INTO web_book_supplements (
         id, book_id, user_id, batch_id, seq, donor_book_id, donor_provider_id, url, chapter_key, title,
         anchor_after_key, anchor_after_title, anchor_before_key, anchor_before_title, created_at
       ) VALUES ('s1', 'primary', 'reader', 'batch', 0, 'donor', 'cz', ?, ?, '第1章', '', '', '', '', ?)`,
    ).run(donorUrl, donorUrl, SEEDED_AT)
    const czFetch = vi.fn(async () => '捐贈內文')
    const hjFetch = vi.fn(async () => 'unused')
    const service = new WebSourceService({
      db,
      providers: [provider('hj', 'hj.test', hjFetch), provider('cz', 'cz.test', czFetch)],
    })

    await readOne(service, 'reader', 'donor')
    const primary = await readOne(service, 'reader', 'primary')

    expect(primary.chapters[0].text).toBe('捐贈內文')
    expect(czFetch).toHaveBeenCalledTimes(1)
    expect(hjFetch).not.toHaveBeenCalled()
    expect(cacheRows(db, donorUrl).map((row) => row.book_id)).toEqual(['donor', 'primary'])
    db.close()
  })

  it('still goes upstream on refresh and rewrites only the refreshing book', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls: [URL_1] })
    seedBook(db, { id: 'book-b', userId: 'bob', providerId: 'cz', urls: [URL_1] })
    const fetchText = vi.fn()
      .mockResolvedValueOnce('第一版')
      .mockResolvedValueOnce('修訂版')
    let now = '2026-11-30T01:00:00.000Z'
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)], now: () => now })

    await readOne(service, 'alice', 'book-a')
    await readOne(service, 'bob', 'book-b')
    now = '2026-11-30T03:00:00.000Z'
    const refreshed = await readOne(service, 'bob', 'book-b', true)

    expect(fetchText).toHaveBeenCalledTimes(2)
    expect(refreshed.chapters[0].text).toBe('修訂版')
    expect(cacheRows(db, URL_1).map((row) => [row.book_id, row.text, row.fetched_at])).toEqual([
      ['book-a', '第一版', '2026-11-30T01:00:00.000Z'],
      ['book-b', '修訂版', '2026-11-30T03:00:00.000Z'],
    ])
    db.close()
  })

  it('lets a refresh join a fetch of the same URL already in flight for another book', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls: [URL_1] })
    seedBook(db, { id: 'book-b', userId: 'bob', providerId: 'cz', urls: [URL_1] })
    const upstream = deferred<string>()
    const fetchText = vi.fn(() => upstream.promise)
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)] })

    const first = readOne(service, 'alice', 'book-a')
    await vi.waitFor(() => expect(fetchText).toHaveBeenCalled())
    const refresh = readOne(service, 'bob', 'book-b', true)
    upstream.resolve('最新內文')

    await expect(Promise.all([first, refresh])).resolves.toHaveLength(2)
    expect(fetchText).toHaveBeenCalledTimes(1)
    expect(cacheRows(db, URL_1).map((row) => row.book_id)).toEqual(['book-a', 'book-b'])
    db.close()
  })
})

describe('WebSourceService cached-only chapter window', () => {
  const urls = Array.from({ length: 150 }, (_, i) => `https://cz.test/n/${i + 1}`)

  function seedCache(db: Db, bookId: string, userId: string, indices: number[]): void {
    const insert = db.prepare(
      `INSERT INTO web_source_chapter_cache (book_id, user_id, source_url, text, content_hash, fetched_at)
       VALUES (?, ?, ?, ?, 'hash', ?)`,
    )
    for (const i of indices) insert.run(bookId, userId, urls[i], `第${i + 1}章\n\n內文${i}`, SEEDED_AT)
  }

  it('returns only chapters the server already holds and never touches the source site', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls })
    seedCache(db, 'book-a', 'alice', [0, 1, 3])
    const fetchText = vi.fn(async () => 'unused')
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)] })

    const result = await service.readChapterWindow('alice', 'book-a', { center: 0, before: 0, after: 4, cachedOnly: true })

    expect(result.chapters.map((chapter) => [chapter.index, chapter.text])).toEqual([
      [0, '內文0'], [1, '內文1'], [3, '內文3'],
    ])
    expect(fetchText).not.toHaveBeenCalled()
    db.close()
  })

  it('serves another book’s shared copy without an upstream request', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls })
    seedBook(db, { id: 'book-b', userId: 'bob', providerId: 'cz', urls })
    seedCache(db, 'book-a', 'alice', [2])
    const fetchText = vi.fn(async () => 'unused')
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', fetchText)] })

    const result = await service.readChapterWindow('bob', 'book-b', { center: 0, before: 0, after: 4, cachedOnly: true })

    expect(result.chapters.map((chapter) => chapter.index)).toEqual([2])
    expect(fetchText).not.toHaveBeenCalled()
    expect(cacheRows(db, urls[2]).map((row) => row.book_id)).toEqual(['book-a', 'book-b'])
    db.close()
  })

  it('allows a 100-chapter span per side, while an upstream window stays capped at 20', async () => {
    const db = initDb(':memory:')
    seedBook(db, { id: 'book-a', userId: 'alice', providerId: 'cz', urls })
    seedCache(db, 'book-a', 'alice', urls.map((_, i) => i))
    const service = new WebSourceService({ db, providers: [provider('cz', 'cz.test', async () => 'unused')] })

    const cached = await service.readChapterWindow('alice', 'book-a', { center: 0, before: 0, after: 149, cachedOnly: true })
    const upstream = await service.readChapterWindow('alice', 'book-a', { center: 0, before: 0, after: 149 })

    expect(cached.chapters).toHaveLength(101)
    expect(upstream.chapters).toHaveLength(21)
    db.close()
  })
})
