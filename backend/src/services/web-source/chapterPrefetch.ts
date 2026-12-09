import type Database from 'better-sqlite3'

export type ChapterPrefetchStatus = {
  state: 'running' | 'done' | 'failed' | 'cancelled'
  fromIndex: number
  nextIndex: number
  /** Chapters at or after `fromIndex`. */
  total: number
  /** Of those, chapters this book already holds in the server cache. */
  cached: number
  error?: string
}

export type PrefetchChapterRow = {
  chapter_index: number
  title: string
  url: string
  created_at: string
}

/** A failure goes under `err`, where the backend logger's serializer redacts URLs; `error` is refused. */
export type PrefetchLogger = {
  warn: (details: Record<string, unknown> & { error?: never }, message: string) => void
}

export class WebSourcePrefetchLimitError extends Error {
  constructor() {
    super('同時在背景下載的書已達上限')
    this.name = 'WebSourcePrefetchLimitError'
  }
}

/** Thrown inside a background chapter fetch once every prefetch job waiting on it was cancelled. */
export class ChapterPrefetchAbandonedError extends Error {
  constructor() {
    super('Chapter prefetch cancelled')
    this.name = 'ChapterPrefetchAbandonedError'
  }
}

const MAX_RUNNING_PER_USER = 6
const MAX_RUNNING = 12
const MAX_JOB_AGE_MS = 6 * 60 * 60_000
const MAX_FINISHED_JOBS = 50
const MAX_CONSECUTIVE_FAILURES = 5
const FAILURE_BACKOFF_MS = 30_000

type Job = {
  userId: string
  bookId: string
  state: ChapterPrefetchStatus['state']
  fromIndex: number
  nextIndex: number
  /** First chapter index the job leaves alone; null walks to the end of the book. */
  endIndex: number | null
  error?: string
  startedAtMs: number
  finishedSeq: number
}

/**
 * Walks a web book's chapters into the server cache in the background, one chapter
 * at a time, so a long download never puts more than one request ahead of a reader
 * in the host lane. A job covers `fromIndex` to the end of the book, or only
 * `maxChapters` chapter indexes when the caller bounds it. Jobs live in memory; a
 * restart drops them and the client's next start resumes from what is already cached.
 */
export class ChapterPrefetcher {
  private readonly jobs = new Map<string, Job>()
  private finishedCount = 0

  constructor(private readonly deps: {
    db: Database.Database
    nowMs: () => number
    sleep: (delayMs: number) => Promise<void>
    logger: PrefetchLogger
    /** Throws when the book is not this user's web book. */
    assertWebBook: (userId: string, bookId: string) => void
    /** Reads one chapter through the cache; `isAbandoned` lets an unsent request be dropped. */
    fetchChapter: (userId: string, bookId: string, row: PrefetchChapterRow, isAbandoned: () => boolean) => Promise<unknown>
  }) {}

  start(userId: string, bookId: string, fromIndex: number, maxChapters?: number): ChapterPrefetchStatus {
    this.deps.assertWebBook(userId, bookId)
    const key = jobKey(userId, bookId)
    const endIndex = maxChapters === undefined ? null : fromIndex + maxChapters
    const existing = this.jobs.get(key)
    if (existing && this.isRunning(existing)) {
      this.widen(existing, fromIndex, endIndex)
      return this.toStatus(existing)
    }

    const running = [...this.jobs.values()].filter((job) => this.isRunning(job))
    if (running.length >= MAX_RUNNING || running.filter((job) => job.userId === userId).length >= MAX_RUNNING_PER_USER) {
      throw new WebSourcePrefetchLimitError()
    }
    const job: Job = {
      userId,
      bookId,
      state: 'running',
      fromIndex,
      nextIndex: fromIndex,
      endIndex,
      startedAtMs: this.deps.nowMs(),
      finishedSeq: 0,
    }
    this.jobs.delete(key)
    this.jobs.set(key, job)
    this.run(job).catch((error: unknown) => {
      // Only an unexpected failure (e.g. the database went away) lands here.
      if (job.state === 'running') this.finish(job, 'failed', describeError(error))
      this.deps.logger.warn({ bookId, err: error }, 'Web source chapter prefetch crashed')
    })
    return this.toStatus(job)
  }

  /**
   * Folds a new request into a running job. An unbounded request makes the job
   * unbounded and may rewind it; a bounded one never touches an unbounded job. Two
   * bounded ranges merge when they touch, otherwise the newer one replaces the older:
   * it marks where the reader is now.
   */
  private widen(job: Job, fromIndex: number, endIndex: number | null): void {
    if (endIndex === null) {
      job.endIndex = null
      if (fromIndex < job.nextIndex) {
        job.fromIndex = fromIndex
        job.nextIndex = fromIndex
      }
      return
    }
    if (job.endIndex === null) return
    if (fromIndex > job.endIndex || endIndex < job.nextIndex) {
      job.fromIndex = fromIndex
      job.nextIndex = fromIndex
      job.endIndex = endIndex
      return
    }
    job.endIndex = Math.max(job.endIndex, endIndex)
    if (fromIndex < job.nextIndex) {
      job.fromIndex = fromIndex
      job.nextIndex = fromIndex
    }
  }

  cancel(userId: string, bookId: string): boolean {
    const job = this.jobs.get(jobKey(userId, bookId))
    if (!job || !this.isRunning(job)) return false
    this.finish(job, 'cancelled')
    return true
  }

  get(userId: string, bookId: string): ChapterPrefetchStatus | null {
    const job = this.jobs.get(jobKey(userId, bookId))
    if (!job) return null
    this.isRunning(job)
    return this.toStatus(job)
  }

  // The loop holds its own job object: a cancel followed by a new start replaces the
  // map entry, and this loop must then stop without touching the new job.
  private async run(job: Job): Promise<void> {
    let failures = 0
    while (this.isRunning(job)) {
      const cursor = job.nextIndex
      const row = this.deps.db.prepare(
        `SELECT chapter_index, title, url, created_at FROM web_book_chapters
         WHERE book_id = ? AND user_id = ? AND chapter_index >= ?
         ORDER BY chapter_index LIMIT 1`,
      ).get(job.bookId, job.userId, cursor) as PrefetchChapterRow | undefined
      if (!row || (job.endIndex !== null && row.chapter_index >= job.endIndex)) {
        this.finish(job, 'done')
        return
      }

      try {
        await this.deps.fetchChapter(job.userId, job.bookId, row, () => job.state !== 'running')
      } catch (error) {
        if (job.state !== 'running') return
        failures += 1
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          const message = describeError(error)
          this.finish(job, 'failed', message)
          this.deps.logger.warn(
            { bookId: job.bookId, chapterIndex: row.chapter_index, err: message },
            'Web source chapter prefetch gave up',
          )
          return
        }
        await this.deps.sleep(FAILURE_BACKOFF_MS * failures)
        continue
      }
      failures = 0
      // A start from an earlier chapter may have rewound the job while this one was in flight.
      if (job.nextIndex === cursor) job.nextIndex = row.chapter_index + 1
    }
  }

  /** False once the job ended; a running job past its lifetime ends here as failed. */
  private isRunning(job: Job): boolean {
    if (job.state !== 'running') return false
    if (this.deps.nowMs() - job.startedAtMs <= MAX_JOB_AGE_MS) return true
    this.finish(job, 'failed', '背景下載超過 6 小時，已停止')
    return false
  }

  private finish(job: Job, state: Exclude<ChapterPrefetchStatus['state'], 'running'>, error?: string): void {
    job.state = state
    if (error !== undefined) job.error = error
    this.finishedCount += 1
    job.finishedSeq = this.finishedCount
    const finished = [...this.jobs.entries()]
      .filter(([, candidate]) => candidate.state !== 'running')
      .sort(([, a], [, b]) => a.finishedSeq - b.finishedSeq)
    for (const [key] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) {
      this.jobs.delete(key)
    }
  }

  private toStatus(job: Job): ChapterPrefetchStatus {
    const counts = this.deps.db.prepare(
      `SELECT COUNT(*) AS total, COUNT(k.source_url) AS cached
       FROM web_book_chapters c
       LEFT JOIN web_source_chapter_cache k
         ON k.book_id = c.book_id AND k.source_url = c.url AND k.user_id = c.user_id
       WHERE c.book_id = ? AND c.user_id = ? AND c.chapter_index >= ?`,
    ).get(job.bookId, job.userId, job.fromIndex) as { total: number; cached: number }
    return {
      state: job.state,
      fromIndex: job.fromIndex,
      nextIndex: job.nextIndex,
      total: counts.total,
      cached: counts.cached,
      ...(job.error !== undefined ? { error: job.error } : {}),
    }
  }
}

function jobKey(userId: string, bookId: string): string {
  return `${userId}\u0000${bookId}`
}

/** The error's message with any URL cut down to its host, so logs and status never carry chapter URLs. */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/https?:\/\/[^\s"'<>]+/g, (url) => {
    try {
      return new URL(url).hostname
    } catch {
      return '[url]'
    }
  })
}
