import type { Book } from './api.js'

/** A card (one work, or one book outside any work) is 已讀完 when any edition is marked. */
function finishedAt(group: Book[]): string | null {
  let latest: string | null = null
  for (const book of group) {
    const at = book.finished?.at
    if (at && (!latest || at > latest)) latest = at
  }
  return latest
}

/** Splits library cards: unfinished keep the library order, 已讀完 newest-finished first. */
export function partitionShelf(groups: Book[][]): { active: Book[][]; finished: Book[][] } {
  const active: Book[][] = []
  const finished: Array<{ group: Book[]; at: string }> = []
  for (const group of groups) {
    const at = finishedAt(group)
    if (at) finished.push({ group, at })
    else active.push(group)
  }
  finished.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  return { active, finished: finished.map(entry => entry.group) }
}

/**
 * Chapters published since the card was marked: those after the last chapter seen
 * at marking, so chapters 補章 inserts in the middle do not count. When that chapter
 * left the directory, fall back to the count difference.
 */
export function newChaptersSinceFinished(group: Book[]): number {
  let most = 0
  for (const book of group) {
    const finished = book.finished
    const chapters = book.chapters ?? []
    if (!finished) continue
    const lastIndex = finished.lastChapterKey
      ? chapters.findIndex(chapter => chapter.chapterKey === finished.lastChapterKey)
      : -1
    const added = lastIndex >= 0 ? chapters.length - 1 - lastIndex : chapters.length - finished.chapterCount
    most = Math.max(most, added)
  }
  return most
}
