import { describe, it, expect } from 'vitest'
import type { Book } from '../api.js'
import { newChaptersSinceFinished, partitionShelf } from '../libraryShelf.js'

function book(id: string, extra: Partial<Book> = {}): Book {
  return { id, title: id, charCount: 0, fileSize: 0, createdAt: '2026-12-01T00:00:00.000Z', ...extra }
}

const chapters = (keys: string[]) => keys.map((chapterKey, index) => ({ index, title: `第${index + 1}章`, chapterKey }))

describe('partitionShelf', () => {
  it('keeps unfinished cards in library order and moves a card with any finished edition to 已讀完, newest first', () => {
    const reading = [book('reading')]
    const older = [book('older', { finished: { at: '2026-12-01T00:00:00.000Z', chapterCount: 1, lastChapterKey: null } })]
    // A source added after marking is unmarked; the work is still finished.
    const newer = [
      book('newer-added-source'),
      book('newer', { finished: { at: '2026-12-10T00:00:00.000Z', chapterCount: 1, lastChapterKey: null } }),
    ]
    const unread = [book('unread')]

    const { active, finished } = partitionShelf([reading, older, newer, unread])

    expect(active.map(group => group[0].id)).toEqual(['reading', 'unread'])
    expect(finished.map(group => group[0].id)).toEqual(['newer-added-source', 'older'])
  })
})

describe('newChaptersSinceFinished', () => {
  it('counts chapters after the last chapter seen at marking, so chapters supplemented in the middle are not new', () => {
    const marked = book('web', {
      finished: { at: '2026-12-01T00:00:00.000Z', chapterCount: 3, lastChapterKey: 'k3' },
      chapters: chapters(['k1', 'k1.5', 'k2', 'k3', 'k4', 'k5']),
    })
    expect(newChaptersSinceFinished([marked])).toBe(2)
  })

  it('falls back to the chapter count when the last chapter is gone from the directory', () => {
    const marked = book('web', {
      finished: { at: '2026-12-01T00:00:00.000Z', chapterCount: 3, lastChapterKey: 'gone' },
      chapters: chapters(['a', 'b', 'c', 'd']),
    })
    expect(newChaptersSinceFinished([marked])).toBe(1)
  })

  it('reports the largest count across the work\'s finished editions and nothing for unfinished ones', () => {
    const a = book('a', {
      finished: { at: '2026-12-01T00:00:00.000Z', chapterCount: 2, lastChapterKey: 'a2' },
      chapters: chapters(['a1', 'a2', 'a3']),
    })
    const b = book('b', {
      finished: { at: '2026-12-01T00:00:00.000Z', chapterCount: 2, lastChapterKey: 'b2' },
      chapters: chapters(['b1', 'b2', 'b3', 'b4', 'b5']),
    })
    const unmarked = book('c', { chapters: chapters(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']) })
    expect(newChaptersSinceFinished([a, b, unmarked])).toBe(3)
    expect(newChaptersSinceFinished([unmarked])).toBe(0)
  })

  it('never goes negative for an uploaded book', () => {
    const txt = book('txt', {
      finished: { at: '2026-12-01T00:00:00.000Z', chapterCount: 5, lastChapterKey: null },
      chapters: chapters(['', '', '']),
    })
    expect(newChaptersSinceFinished([txt])).toBe(0)
  })
})
