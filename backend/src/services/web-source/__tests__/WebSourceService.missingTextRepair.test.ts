import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { initDb } from '../../../db.js'
import { WebSourceService } from '../WebSourceService.js'
import type { WebSourceProvider } from '../types.js'

type Db = ReturnType<typeof initDb>

const SEEDED_AT = '2026-12-01T00:00:00.000Z'
const LOSSY = '墨窮推開門走了進去，卡勒姆不耐煩地將墨窮扔進二樓道：「你怎麼又這麼自閉了！」'
const FULL = '墨窮推開門走了進去，卡勒姆不耐煩地將墨窮扔進二樓小臥室，將其鎖在床上說道：「你怎麼又這麼自閉了！」'
const REPAIRED = '墨窮推開門走了進去，卡勒姆不耐煩地將墨窮扔進二樓小臥室，將其鎖在床上說道：「你怎麼又這麼自閉了！」'

function provider(id: string, host: string): WebSourceProvider {
  return {
    providerId: id,
    canHandle: (url) => new URL(url).hostname === host,
    search: vi.fn(),
    parseChapterList: vi.fn(),
    fetchChapterText: vi.fn(async () => { throw new Error('no upstream in this test') }),
  }
}

function seedBook(db: Db, id: string, providerId: string, host: string, titles: string[]): string[] {
  db.prepare(
    `INSERT INTO books (
       id, user_id, title, original_filename, file_size, char_count, paragraph_count,
       chapters_json, source_type, source_url, provider_id, manifest_version, created_at, updated_at
     ) VALUES (?, 'u', '藍白社', 'web:fixture', 0, 0, ?, '[]', 'web', ?, ?, 1, ?, ?)`,
  ).run(id, titles.length, `https://${host}/${id}`, providerId, SEEDED_AT, SEEDED_AT)
  const insert = db.prepare(
    `INSERT INTO web_book_chapters (book_id, user_id, chapter_index, title, url, chapter_key, created_at)
     VALUES (?, 'u', ?, ?, ?, ?, ?)`,
  )
  return titles.map((title, index) => {
    const url = `https://${host}/${id}/${index}`
    insert.run(id, index, title, url, url, SEEDED_AT)
    return url
  })
}

function cache(db: Db, bookId: string, url: string, text: string): void {
  db.prepare(
    `INSERT INTO web_source_chapter_cache (book_id, user_id, source_url, text, content_hash, fetched_at)
     VALUES (?, 'u', ?, ?, ?, ?)`,
  ).run(bookId, url, text, createHash('sha256').update(text).digest('hex'), SEEDED_AT)
}

function seedWork(db: Db, memberIds: string[]): void {
  db.prepare("INSERT INTO reading_works (id, user_id, title_key, preferred_book_id) VALUES ('w', 'u', '藍白社', ?)").run(memberIds[0])
  const insert = db.prepare("INSERT INTO reading_work_members (user_id, work_id, book_id) VALUES ('u', 'w', ?)")
  for (const id of memberIds) insert.run(id)
}

function setup(options: { work: boolean }) {
  const db = initDb(':memory:')
  // The donor numbers its chapters differently; the chapter name is what lines them up.
  const lossy = seedBook(db, 'uu', 'uu', 'uu.test', ['第一章 開始', '第兩百二十二章 沒有殺傷力的收容物'])
  const full = seedBook(db, 'cz', 'cz', 'cz.test', ['第1章 開始', '第2章 插曲', '第233章 沒有殺傷力的收容物'])
  cache(db, 'uu', lossy[1], `第兩百二十二章 沒有殺傷力的收容物\n\n${LOSSY}`)
  cache(db, 'cz', full[2], FULL)
  if (options.work) seedWork(db, ['uu', 'cz'])
  const service = new WebSourceService({
    db,
    providers: [provider('uu', 'uu.test'), provider('cz', 'cz.test')],
    now: () => SEEDED_AT,
  })
  return { db, service }
}

describe('WebSourceService cross-source missing-text repair', () => {
  it('serves a chapter with text another source of the work still has', async () => {
    const { db, service } = setup({ work: true })
    const window = await service.readChapterWindow('u', 'uu', { center: 1, before: 0, after: 0, cachedOnly: true })
    expect(window.chapters[0].text).toBe(REPAIRED)
    expect(window.chapters[0].contentHash).toBe(createHash('sha256').update(REPAIRED).digest('hex'))
    // The stored text stays as fetched.
    expect(db.prepare("SELECT text FROM web_source_chapter_cache WHERE book_id = 'uu' AND source_url LIKE '%/1'").get())
      .toEqual({ text: `第兩百二十二章 沒有殺傷力的收容物\n\n${LOSSY}` })
    db.close()
  })

  it('locates the filled-in text in the served chapter, in the window and the hash list', async () => {
    const { db, service } = setup({ work: true })
    const window = await service.readChapterWindow('u', 'uu', { center: 1, before: 0, after: 0, cachedOnly: true })
    const [chapter] = window.chapters
    expect(chapter.repairs?.map(({ start, end }) => chapter.text.slice(start, end))).toEqual(['小臥室，將其鎖在床上說'])
    const hashes = await service.readChapterHashes('u', 'uu', { center: 1, before: 0, after: 0 })
    expect(hashes.chapters[0].repairs).toEqual(chapter.repairs)
    db.close()
  })

  it('leaves a book outside any work as fetched', async () => {
    const { db, service } = setup({ work: false })
    const window = await service.readChapterWindow('u', 'uu', { center: 1, before: 0, after: 0, cachedOnly: true })
    expect(window.chapters[0].text).toBe(LOSSY)
    expect(window.chapters[0].repairs).toBeUndefined()
    db.close()
  })

  it('uses only donor chapters already in the server cache, never fetching one', async () => {
    const { db } = setup({ work: true })
    db.prepare("DELETE FROM web_source_chapter_cache WHERE book_id = 'cz'").run()
    const donorSite = { ...provider('cz', 'cz.test'), fetchChapterText: vi.fn(async () => FULL) }
    const service = new WebSourceService({ db, providers: [provider('uu', 'uu.test'), donorSite], now: () => SEEDED_AT })
    const window = await service.readChapterWindow('u', 'uu', { center: 1, before: 0, after: 0, cachedOnly: true })
    expect(window.chapters[0].text).toBe(LOSSY)
    expect(donorSite.fetchChapterText).not.toHaveBeenCalled()
    db.close()
  })

  it('lists chapter hashes of the served text without returning the text', async () => {
    const { db, service } = setup({ work: true })
    const hashes = await service.readChapterHashes('u', 'uu', { center: 0, before: 0, after: 5 })
    expect(hashes.chapters).toEqual([
      {
        index: 1,
        sourceUrl: 'https://uu.test/uu/1',
        contentHash: createHash('sha256').update(REPAIRED).digest('hex'),
        repairs: [{ start: 24, end: 35 }],
      },
    ])
    db.close()
  })

  it('names the sources whose same chapter is another edition, and none for a matching one', async () => {
    const { db, service } = setup({ work: true })
    const same = await service.readChapterWindow('u', 'uu', { center: 1, before: 0, after: 0, cachedOnly: true })
    expect(same.chapters[0].differingSources).toBeUndefined()

    db.prepare("UPDATE web_source_chapter_cache SET text = ? WHERE book_id = 'cz' AND source_url LIKE '%/2'")
      .run('苟爺把整箱炸藥搬上了屋頂，海風呼嘯，所有人都在甲板上等待著那個瘋狂計畫的開始。')
    const fresh = new WebSourceService({ db, providers: [provider('uu', 'uu.test'), provider('cz', 'cz.test')], now: () => SEEDED_AT })
    const other = await fresh.readChapterWindow('u', 'uu', { center: 1, before: 0, after: 0, cachedOnly: true })
    expect(other.chapters[0].text).toBe(LOSSY)
    expect(other.chapters[0].differingSources).toEqual([{ bookId: 'cz', providerId: 'cz', sourceUrl: 'https://cz.test/cz' }])
    const hashes = await fresh.readChapterHashes('u', 'uu', { center: 1, before: 0, after: 0 })
    expect(hashes.chapters[0].differingSources).toEqual([{ bookId: 'cz', providerId: 'cz', sourceUrl: 'https://cz.test/cz' }])
    // The hash covers the text alone, so a device copy is not reported stale over this.
    expect(hashes.chapters[0].contentHash).toBe(createHash('sha256').update(LOSSY).digest('hex'))
    db.close()
  })
})
