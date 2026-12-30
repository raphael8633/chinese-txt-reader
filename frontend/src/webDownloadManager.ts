import type { Book, Chapter, DifferingSource, RepairRange, WebSourceChapterContent, WebSourceChapterWindow } from './api.js'
import { db, type LocalWebChapter } from './db.js'
import { AuthExpiredError, SourceBusyError } from './errors.js'
import { toLocalBook } from './offline.js'

/**
 * The cached chapter rows that still belong to this table of contents, each at its
 * current index. Rows are keyed by the mutable chapter index, and the manifest can
 * change on the server (refresh, cleanup) after a device downloaded the book, so a
 * row follows its sourceUrl to the chapter listing it. A row without a usable URL
 * match stays only at an index whose chapter has no sourceUrl or the same one.
 * When two rows land on one chapter the newer copy wins. Unmoved rows are returned
 * as the same objects, in input order.
 */
export function compatibleCachedWebChapters(
  rows: LocalWebChapter[],
  chapters: Pick<Chapter, 'index' | 'sourceUrl'>[],
): LocalWebChapter[] {
  const chapterByIndex = new Map(chapters.map(chapter => [chapter.index, chapter]))
  const indexByUrl = new Map<string, number | null>()
  for (const chapter of chapters) {
    if (!chapter.sourceUrl) continue
    indexByUrl.set(chapter.sourceUrl, indexByUrl.has(chapter.sourceUrl) ? null : chapter.index)
  }
  const targetOf = (row: LocalWebChapter): number | null => {
    const byUrl = row.sourceUrl ? indexByUrl.get(row.sourceUrl) : undefined
    if (byUrl !== undefined && byUrl !== null) return byUrl
    const listed = chapterByIndex.get(row.chapterIndex)
    if (listed === undefined) return null
    return !listed.sourceUrl || listed.sourceUrl === row.sourceUrl ? row.chapterIndex : null
  }
  const winners = new Map<number, LocalWebChapter>()
  const targets = new Map<LocalWebChapter, number>()
  for (const row of rows) {
    const target = targetOf(row)
    if (target === null) continue
    targets.set(row, target)
    const current = winners.get(target)
    if (current === undefined || row.cachedAt > current.cachedAt
      || (row.cachedAt === current.cachedAt && row.chapterIndex === target && current.chapterIndex !== target)) {
      winners.set(target, row)
    }
  }
  return rows
    .filter(row => targets.has(row) && winners.get(targets.get(row)!) === row)
    .map(row => (row.chapterIndex === targets.get(row) ? row : { ...row, chapterIndex: targets.get(row)! }))
}

/**
 * This device's usable chapters of a web book under `chapters`. When the manifest
 * moved any of them, the device copy is rewritten at the new indices first, so a
 * later chapter write at a moved index cannot overwrite text another chapter uses.
 */
export async function readDeviceWebChapters(
  bookId: string,
  chapters: Pick<Chapter, 'index' | 'sourceUrl'>[],
): Promise<LocalWebChapter[]> {
  const rows = await db.webChapterCache.where('bookId').equals(bookId).toArray()
  const compatible = compatibleCachedWebChapters(rows, chapters)
  const original = new Set(rows)
  if (compatible.every(row => original.has(row))) return compatible
  await db.transaction('rw', db.webChapterCache, async () => {
    const current = compatibleCachedWebChapters(
      await db.webChapterCache.where('bookId').equals(bookId).toArray(),
      chapters,
    )
    await db.webChapterCache.where('bookId').equals(bookId).delete()
    if (current.length > 0) await db.webChapterCache.bulkPut(current)
  }).catch(() => undefined)
  return compatible
}

/** The webChapterCache rows for one fetched chapter window. */
export function toLocalWebChapters(
  bookId: string,
  chapters: WebSourceChapterContent[],
  cachedAt: string,
): LocalWebChapter[] {
  return chapters.map((chapter) => ({
    bookId,
    chapterIndex: chapter.index,
    title: chapter.title,
    sourceUrl: chapter.sourceUrl,
    sourceTimestamp: chapter.sourceTimestamp,
    contentHash: chapter.contentHash,
    text: chapter.text,
    cachedAt,
    ...(chapter.differingSources?.length ? { differingSources: chapter.differingSources } : {}),
    ...(chapter.repairs?.length ? { repairs: chapter.repairs } : {}),
  }))
}

export type WebDownloadStatus =
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'auth-expired'

export interface WebDownloadState {
  bookId: string
  total: number
  downloaded: number
  status: WebDownloadStatus
  errorMessage?: string
  startChapterIndex?: number
  refreshExisting?: boolean
  missingOnly?: boolean
  /** Epoch ms of the next automatic retry; set only while waiting for it. */
  waitingUntil?: number
  waitReason?: WebDownloadWaitReason
}

export type WebDownloadWaitReason = 'source-busy' | 'retry'

type FetchChapter = (chapterIndex: number) => Promise<WebSourceChapterWindow>

/** Hashes of chapters `center` .. `center + after` as the server now serves them; server cache only. */
export type FetchChapterHashes = (center: number, after: number) => Promise<{
  chapters: Array<{ index: number; contentHash: string; sourceUrl?: string; differingSources?: DifferingSource[]; repairs?: RepairRange[] }>
}>

/** Widest window one hash or cached-only request may cover (the server caps each side at 100). */
const HASH_WINDOW_AFTER = 100

interface ServedComparison {
  /** Device rows whose text the server now serves differently. */
  changed: Set<number>
  /** Per device row: the other sources whose copy the server reports as another edition. */
  differing: Record<number, DifferingSource[]>
  /** Per device row: the runs the server filled in from other sources. */
  repairs: Record<number, RepairRange[]>
}

/**
 * Compares device rows in `from` .. `to` with what the server now serves, e.g. after
 * cross-source missing-text repair filled text in. Rows without a stored hash are left alone.
 */
async function compareWithServed(
  rows: LocalWebChapter[],
  fetchHashes: FetchChapterHashes,
  from: number,
  to: number,
): Promise<ServedComparison> {
  const local = new Map(rows
    .filter(row => row.chapterIndex >= from && row.chapterIndex <= to && row.contentHash)
    .map(row => [row.chapterIndex, row]))
  const result: ServedComparison = { changed: new Set(), differing: {}, repairs: {} }
  if (local.size === 0) return result
  for (let center = from; center <= to; center += HASH_WINDOW_AFTER + 1) {
    const { chapters } = await fetchHashes(center, Math.min(HASH_WINDOW_AFTER, to - center))
    for (const served of chapters) {
      const row = local.get(served.index)
      if (!row) continue
      if (served.sourceUrl && row.sourceUrl && served.sourceUrl !== row.sourceUrl) continue
      result.differing[served.index] = served.differingSources ?? []
      result.repairs[served.index] = served.repairs ?? []
      if (row.contentHash !== served.contentHash) result.changed.add(served.index)
    }
  }
  return result
}

const sameList = (a: unknown[] | undefined, b: unknown[]) => JSON.stringify(a ?? []) === JSON.stringify(b)

export interface RevalidationResult {
  /** Device rows rewritten with the text the server now serves. */
  updated: LocalWebChapter[]
  /** For each device chapter compared: the sources whose copy is another edition (empty when none). */
  differing: Record<number, DifferingSource[]>
  /** For each device chapter compared: the runs filled in from other sources (empty when none). */
  repairs: Record<number, RepairRange[]>
}

/**
 * Brings device chapters in `range` up to what the server now serves. Rows whose served
 * hash changed are refetched from the server cache; the other-edition sources are stored
 * on every compared row.
 */
export async function revalidateWebChapters(
  book: Book,
  range: { from: number; to: number },
  fetch: { fetchHashes: FetchChapterHashes; fetchCachedWindow: FetchChapter },
): Promise<RevalidationResult> {
  const rows = await readDeviceWebChapters(book.id, book.chapters ?? [])
  const { changed, differing, repairs } = await compareWithServed(rows, fetch.fetchHashes, Math.max(0, range.from), range.to)
  const relabeled = rows
    .filter(row => differing[row.chapterIndex] && !changed.has(row.chapterIndex)
      && (!sameList(row.differingSources, differing[row.chapterIndex]) || !sameList(row.repairs, repairs[row.chapterIndex])))
    .map(({ differingSources: _sources, repairs: _repairs, ...row }) => ({
      ...row,
      ...(differing[row.chapterIndex].length > 0 ? { differingSources: differing[row.chapterIndex] } : {}),
      ...(repairs[row.chapterIndex].length > 0 ? { repairs: repairs[row.chapterIndex] } : {}),
    }))
  if (relabeled.length > 0) await db.webChapterCache.bulkPut(relabeled)
  const updated: LocalWebChapter[] = []
  const pending = [...changed].sort((a, b) => a - b)
  while (pending.length > 0) {
    const { chapters } = await fetch.fetchCachedWindow(pending[0])
    const fresh = toLocalWebChapters(book.id, chapters.filter(chapter => changed.has(chapter.index)), new Date().toISOString())
    if (fresh.length > 0) {
      await db.webChapterCache.bulkPut(fresh)
      updated.push(...fresh)
    }
    const covered = pending[0] + CACHED_DOWNLOAD_WINDOW - 1
    while (pending.length > 0 && pending[0] <= covered) pending.shift()
  }
  return { updated: updated.sort((a, b) => a.chapterIndex - b.chapterIndex), differing, repairs }
}

export interface WebDownloadPrefetch {
  /** Asks the server to keep fetching from `fromIndex` to the end of the book. */
  start: (fromIndex: number) => Promise<void>
  cancel: () => Promise<void>
}

export interface WebDownloadOptions {
  startChapterIndex?: number
  refreshExisting?: boolean
  missingOnly?: boolean
  /** Used only for full and ranged downloads; refresh and missing-only skip it. */
  prefetch?: WebDownloadPrefetch
  /**
   * Reads chapters `index` .. `index + CACHED_DOWNLOAD_WINDOW - 1` that the server
   * already holds, without touching the source site. Chapters it does not return
   * go through `fetchChapter`. A refresh never uses it.
   */
  fetchCachedWindow?: FetchChapter
  /** Lets a resumed download refetch device chapters whose served text has changed since. */
  fetchChapterHashes?: FetchChapterHashes
}

/** Chapters one server-cache-only request covers; requests to our own server need no pacing. */
export const CACHED_DOWNLOAD_WINDOW = 100

interface InternalRecord extends WebDownloadState {
  cancel: boolean
  /** Ends the pending retry wait early; resolves it with `false`. */
  stopWaiting?: () => void
  /** Settles once the server prefetch request has; cancel is sent after it. */
  prefetchStarted?: Promise<void>
  prefetchCancel?: () => Promise<void>
}

const SOURCE_BUSY_MIN_WAIT_MS = 1_000
const SOURCE_BUSY_MAX_WAIT_MS = 600_000
const MAX_CONSECUTIVE_SOURCE_BUSY = 20
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000]

const records = new Map<string, InternalRecord>()
let snapshot: ReadonlyMap<string, WebDownloadState> = new Map()
const listeners = new Set<() => void>()

function rebuildSnapshot(): void {
  const next = new Map<string, WebDownloadState>()
  for (const [bookId, record] of records) {
    next.set(bookId, {
      bookId: record.bookId,
      total: record.total,
      downloaded: record.downloaded,
      status: record.status,
      errorMessage: record.errorMessage,
      startChapterIndex: record.startChapterIndex,
      refreshExisting: record.refreshExisting,
      missingOnly: record.missingOnly,
      waitingUntil: record.waitingUntil,
      waitReason: record.waitReason,
    })
  }
  snapshot = next
}

function notify(): void {
  rebuildSnapshot()
  for (const fn of listeners) fn()
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function getSnapshot(): ReadonlyMap<string, WebDownloadState> {
  return snapshot
}

export function getDownloadState(bookId: string): WebDownloadState | undefined {
  return snapshot.get(bookId)
}

// Test-only: drop all manager state. Module-level state otherwise leaks across
// tests and pollutes the singleton snapshot returned by useSyncExternalStore.
export function __resetWebDownloadsForTests(): void {
  for (const record of records.values()) {
    record.cancel = true
    record.stopWaiting?.()
  }
  records.clear()
  rebuildSnapshot()
}

export function clearWebBookDownload(bookId: string): void {
  const record = records.get(bookId)
  if (!record) return
  if (record.status === 'running') return
  records.delete(bookId)
  notify()
}

export function cancelWebBookDownload(bookId: string): void {
  const record = records.get(bookId)
  if (!record || record.status !== 'running') return
  record.cancel = true
  record.status = 'cancelled'
  record.stopWaiting?.()
  clearWaiting(record)
  const { prefetchStarted, prefetchCancel } = record
  if (prefetchStarted && prefetchCancel) {
    // Send DELETE only after POST settles so the server cannot see them reversed.
    void prefetchStarted.then(() => prefetchCancel()).catch(() => undefined)
  }
  notify()
}

function clearWaiting(record: InternalRecord): void {
  record.waitingUntil = undefined
  record.waitReason = undefined
}

/** Resolves `true` when the delay elapses, `false` when the download is cancelled first. */
function waitBeforeRetry(
  record: InternalRecord,
  delayMs: number,
  reason: WebDownloadWaitReason,
): Promise<boolean> {
  record.waitingUntil = Date.now() + delayMs
  record.waitReason = reason
  notify()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      record.stopWaiting = undefined
      resolve(true)
    }, delayMs)
    record.stopWaiting = () => {
      clearTimeout(timer)
      record.stopWaiting = undefined
      resolve(false)
    }
  })
}

function clampSourceBusyWait(retryAfterMs: number): number {
  if (!Number.isFinite(retryAfterMs)) return SOURCE_BUSY_MIN_WAIT_MS
  return Math.min(SOURCE_BUSY_MAX_WAIT_MS, Math.max(SOURCE_BUSY_MIN_WAIT_MS, retryAfterMs))
}

interface RetryStreaks {
  sourceBusy: number
  failures: number
}

/**
 * Fetches one window, waiting and retrying on source throttling (up to 20
 * consecutive busy replies) and on other failures (5s/15s/45s). Session expiry
 * is never retried. Returns `null` when the download is cancelled meanwhile.
 */
async function fetchWindowWithRetry(
  record: InternalRecord,
  fetchChapter: FetchChapter,
  chapterIndex: number,
  streaks: RetryStreaks,
): Promise<WebSourceChapterWindow | null> {
  for (;;) {
    try {
      const response = await fetchChapter(chapterIndex)
      streaks.sourceBusy = 0
      streaks.failures = 0
      return response
    } catch (e) {
      if (record.cancel) return null
      if (e instanceof AuthExpiredError) throw e
      let delayMs: number
      let reason: WebDownloadWaitReason
      if (e instanceof SourceBusyError) {
        streaks.sourceBusy += 1
        if (streaks.sourceBusy >= MAX_CONSECUTIVE_SOURCE_BUSY) throw e
        delayMs = clampSourceBusyWait(e.retryAfterMs)
        reason = 'source-busy'
      } else {
        if (streaks.failures >= RETRY_DELAYS_MS.length) throw e
        delayMs = RETRY_DELAYS_MS[streaks.failures]
        streaks.failures += 1
        reason = 'retry'
      }
      const resumed = await waitBeforeRetry(record, delayMs, reason)
      if (!resumed || record.cancel) return null
      clearWaiting(record)
      notify()
    }
  }
}

export async function startWebBookDownload(
  book: Book,
  fetchChapter: FetchChapter,
  options: WebDownloadOptions = {},
): Promise<void> {
  const existing = records.get(book.id)
  if (existing && existing.status === 'running') return

  const chapters = book.chapters ?? []
  if (chapters.length === 0) {
    records.set(book.id, {
      bookId: book.id,
      total: 0,
      downloaded: 0,
      status: 'error',
      errorMessage: '此線上書沒有章節可下載',
      cancel: false,
    })
    notify()
    return
  }

  const optionStart = options.startChapterIndex
  const requestedStart = typeof optionStart === 'number' && Number.isFinite(optionStart)
    ? Math.max(0, Math.floor(optionStart))
    : chapters[0].index
  let targetChapters = chapters.filter(chapter => chapter.index >= requestedStart)
  const refreshExisting = options.refreshExisting === true
  if (targetChapters.length === 0) {
    records.set(book.id, {
      bookId: book.id,
      total: 0,
      downloaded: 0,
      status: 'error',
      errorMessage: '目前閱讀進度超出章節範圍',
      startChapterIndex: requestedStart,
      refreshExisting,
      cancel: false,
    })
    notify()
    return
  }

  // Reserve the job before the first await so two synchronous triggers cannot
  // both pass the running-job guard and create competing downloads.
  const record: InternalRecord = {
    bookId: book.id,
    total: targetChapters.length,
    downloaded: 0,
    status: 'running',
    startChapterIndex: requestedStart,
    refreshExisting,
    missingOnly: options.missingOnly === true,
    cancel: false,
  }
  records.set(book.id, record)
  notify()

  // Chapters already on the device count as done, so a download interrupted by a
  // closed page resumes where it stopped. Every device row came from the server,
  // which keeps its copy until the chapter leaves the manifest. A refresh
  // deliberately starts at zero and replaces them.
  let deviceIndices = new Set<number>()
  if (!refreshExisting) {
    try {
      const compatible = await readDeviceWebChapters(book.id, chapters)
      if (record.cancel) return
      deviceIndices = new Set(compatible.map(row => row.chapterIndex))
      if (options.fetchChapterHashes && deviceIndices.size > 0) {
        // Best effort: without the check, device copies simply count as done.
        const last = targetChapters[targetChapters.length - 1].index
        const { changed } = await compareWithServed(compatible, options.fetchChapterHashes, requestedStart, last)
          .catch(() => ({ changed: new Set<number>() }))
        if (record.cancel) return
        for (const index of changed) deviceIndices.delete(index)
      }
    } catch (e) {
      record.status = 'error'
      record.errorMessage = e instanceof Error ? e.message : String(e)
      notify()
      return
    }
  }
  if (options.missingOnly) {
    targetChapters = targetChapters.filter(chapter => !deviceIndices.has(chapter.index))
    record.total = targetChapters.length
    notify()
  }

  const downloadedAt = new Date().toISOString()
  const targetIndices = new Set(targetChapters.map(chapter => chapter.index))
  const completedTargetIndices = new Set(
    targetChapters.filter(chapter => deviceIndices.has(chapter.index)).map(chapter => chapter.index),
  )

  record.downloaded = completedTargetIndices.size
  notify()

  // Pre-write a book record so chapter writes survive a reload. A refresh keeps
  // an existing offline copy available until its replacement chapters arrive.
  try {
    const localBook = await db.books.get(book.id)
    if (record.cancel) return
    await db.books.put(toLocalBook(book, downloadedAt, localBook?.isAvailableOffline ?? false))
  } catch (e) {
    record.status = 'error'
    record.errorMessage = e instanceof Error ? e.message : String(e)
    notify()
    return
  }

  const prefetch = !refreshExisting && options.missingOnly !== true ? options.prefetch : undefined
  if (prefetch && !record.cancel) {
    // Best-effort: the server keeps filling its cache even if this tab closes.
    // Never awaited, and any failure (404 before the backend ships it, network)
    // is ignored; the chapter loop below does not depend on it.
    record.prefetchStarted = Promise.resolve()
      .then(() => prefetch.start(targetChapters[0].index))
      .then(() => undefined, () => undefined)
    record.prefetchCancel = prefetch.cancel
  }

  const fetchCachedWindow = refreshExisting ? undefined : options.fetchCachedWindow
  /** Highest chapter index the last cached-only request covered. */
  let cachedCheckedThrough = -1
  const streaks: RetryStreaks = { sourceBusy: 0, failures: 0 }
  /** Fetches one window and stores it; `false` when the download was cancelled. */
  const fetchAndStore = async (fetchWindow: FetchChapter, chapterIndex: number): Promise<boolean> => {
    const response = await fetchWindowWithRetry(record, fetchWindow, chapterIndex, streaks)
    if (response === null || record.cancel) return false
    const cachedAt = new Date().toISOString()
    if (response.chapters.length > 0) {
      await db.webChapterCache.bulkPut(toLocalWebChapters(book.id, response.chapters, cachedAt))
      for (const item of response.chapters) {
        if (targetIndices.has(item.index)) completedTargetIndices.add(item.index)
      }
    }
    // Count only the requested range.
    record.downloaded = completedTargetIndices.size
    notify()
    return true
  }
  try {
    for (const chapter of targetChapters) {
      if (record.cancel) {
        record.status = 'cancelled'
        notify()
        return
      }
      if (completedTargetIndices.has(chapter.index)) continue

      if (fetchCachedWindow && chapter.index > cachedCheckedThrough) {
        cachedCheckedThrough = chapter.index + CACHED_DOWNLOAD_WINDOW - 1
        if (!await fetchAndStore(fetchCachedWindow, chapter.index)) {
          record.status = 'cancelled'
          notify()
          return
        }
        if (completedTargetIndices.has(chapter.index)) continue
      }

      if (!await fetchAndStore(fetchChapter, chapter.index)) {
        record.status = 'cancelled'
        notify()
        return
      }
    }

    if (completedTargetIndices.size !== targetChapters.length) {
      throw new Error(
        `來源未回傳完整的目標章節（${completedTargetIndices.size}/${targetChapters.length}）`,
      )
    }
    if (record.cancel) return
    await db.books.put(toLocalBook(book, downloadedAt, true))
    record.status = 'completed'
    record.downloaded = completedTargetIndices.size
    notify()
  } catch (e) {
    if (record.cancel) return
    clearWaiting(record)
    const firstIncomplete = targetChapters.find(
      chapter => !completedTargetIndices.has(chapter.index),
    )
    if (firstIncomplete) record.startChapterIndex = firstIncomplete.index
    if (e instanceof AuthExpiredError) {
      record.status = 'auth-expired'
      record.errorMessage = 'Session 已過期，請重新登入後重試下載'
    } else {
      record.status = 'error'
      record.errorMessage = e instanceof Error ? e.message : String(e)
    }
    notify()
  }
}
