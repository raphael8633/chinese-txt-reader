import type { SupplementAmbiguityReason } from '../../shared/src/supplementAmbiguity.js'
import { AuthExpiredError, SharedProgressStaleError, SourceBusyError, SupplementPreviewStaleError } from './errors.js'

export interface WarningDetail {
  summary: string
  messages: string[]
}

export interface Book {
  id: string
  title: string
  charCount: number
  fileSize: number
  paragraphCount?: number
  chapters?: Chapter[]
  createdAt: string
  updatedAt?: string
  progress?: Progress | null
  sourceType?: 'txt' | 'web'
  sourceUrl?: string | null
  providerId?: string
  manifestVersion?: number
  /** Undoable cross-source supplement batches on this web book. */
  supplementBatchCount?: number
  /** The batch an undo button targets; server-authoritative (null after the last undo). */
  latestSupplementBatch?: WebSourceSupplementBatch | null
  /** Present on web editions: same normalized-title editions share one work. */
  workId?: string
  preferredBookId?: string | null
  /** The web edition 補章 writes into: the preferred one, or the best-covered web edition when a TXT is preferred. */
  supplementBookId?: string | null
  members?: SharedWorkMember[]
  revision?: number
  sharedProgress?: SharedProgressState
  warnings?: string[]
  warningDetails?: WarningDetail[]
  debugMessages?: string[]
  /** 已讀完 mark; set on every edition of a work together. */
  finished?: BookFinished | null
}

export interface BookFinished {
  at: string
  /** Chapter count and last chapter key when marked, to count chapters published since. */
  chapterCount: number
  lastChapterKey: string | null
}

export interface Chapter {
  index: number
  title: string
  sourceUrl?: string
  chapterKey?: string
}

const apiBase = `${import.meta.env.BASE_URL}api`.replace(/\/+$/, '')
const appBase = import.meta.env.BASE_URL

function apiPath(path: string): string {
  return `${apiBase}${path.startsWith('/') ? path : `/${path}`}`
}

export function loginToReader(): void {
  const readerUrl = new URL(appBase, window.location.origin)
  const loginUrl = new URL('/auth/', window.location.origin)
  loginUrl.searchParams.set('rd', readerUrl.toString())
  loginUrl.searchParams.set('rm', 'GET')
  window.location.assign(loginUrl.toString())
}

export function checkAuthRedirect(res: Response): void {
  if (res.redirected) {
    // Fetch follows the API auth redirect, so res.url may carry rd=/reader/api/...
    // Surface a typed error and let UI navigate to the app route explicitly.
    throw new AuthExpiredError()
  }
}

/** Maps a non-ok response to the error to throw; null hands the response back to the caller. */
type ErrorMapper = (res: Response) => Error | null | Promise<Error | null>

async function textError(res: Response): Promise<Error> {
  return new Error(await res.text())
}

/** The one fetch call: auth redirect → AuthExpiredError, non-ok → onError (default: body text). */
async function request(path: string, init?: RequestInit, onError: ErrorMapper = textError): Promise<Response> {
  // A GET without options keeps the one-argument fetch(url) call.
  const args: Parameters<typeof fetch> = init === undefined ? [apiPath(path)] : [apiPath(path), init]
  const res = await fetch(...args)
  checkAuthRedirect(res)
  if (!res.ok) {
    const error = await onError(res)
    if (error) throw error
  }
  return res
}

const webSourceError = (fallback: string) => async (res: Response) =>
  new Error(await readWebSourceErrorReason(res, fallback))

export async function listBooks(options: { signal?: AbortSignal } = {}): Promise<Book[]> {
  const res = await request('/books', { signal: options.signal })
  return res.json()
}

export async function uploadBook(file: File, title?: string): Promise<Book> {
  const form = new FormData()
  form.append('file', file)
  if (title) form.append('title', title)
  const res = await request('/books', { method: 'POST', body: form })
  return res.json()
}

// The backend maps web-source failures to zh-Hant reasons (Cloudflare 阻擋、網域不支援、
// 路徑格式不符…)。Residual generic English messages fall back to the local wording.
const GENERIC_WEB_SOURCE_ERRORS = new Set([
  'Unsupported web source URL',
  'URL is required',
  'Web source creation failed',
  'Web source refresh failed',
  'Web source book not found',
  'previewToken and candidateIds are required',
  'Web source supplement preview failed',
  'Web source supplement apply failed',
  'Web source supplement undo failed',
])

async function readWebSourceErrorReason(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.clone().json() as { error?: unknown }
    if (typeof body.error === 'string' && body.error.trim() && !GENERIC_WEB_SOURCE_ERRORS.has(body.error)) {
      return body.error
    }
  } catch {
    // non-JSON body (gateway error page etc.)
  }
  return fallback
}

export interface WebSourceProvider {
  providerId: string
  displayName: string
  displayHost?: string
  listUrlExample?: string
}

export async function listWebSourceProviders(): Promise<WebSourceProvider[]> {
  const res = await request('/web-sources/providers')
  return res.json()
}

export interface WebSourcePreviewChapter {
  index: number
  title: string
}

export interface WebSourcePreview {
  previewToken: string
  providerId: string
  displayName: string
  title: string
  chapterCount: number
  firstChapters: WebSourcePreviewChapter[]
  lastChapters: WebSourcePreviewChapter[]
  warnings: string[]
  warningDetails?: WarningDetail[]
  debugMessages?: string[]
  isGeneric: boolean
}

export async function previewWebSource(url: string): Promise<WebSourcePreview> {
  const res = await request('/web-sources/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  }, (res) => res.status === 400
    ? webSourceError('不支援或無法解析此線上書源')(res)
    // 422/429 carry a zh-Hant budget message; anything else falls back to local wording.
    : webSourceError('無法預覽此線上書源')(res))
  return res.json()
}

export async function createWebSource(url: string, previewToken?: string): Promise<Book> {
  const res = await request('/web-sources', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(previewToken ? { url, previewToken } : { url }),
  }, (res) => {
    if (res.status === 400) return webSourceError('不支援或無法解析此線上書源')(res)
    if (res.status === 428) return new Error('此書源需要先預覽再加入')
    return webSourceError('無法加入此線上書源')(res)
  })
  return res.json()
}

export interface WebSourceRefreshResult {
  book: Book
  previousChapterCount: number
  newChapterCount: number
  progressRemap: {
    previousPosition: number
    newPosition: number
    matchedBy: 'chapter_key' | 'source_url' | 'position'
  } | null
  warnings?: string[]
  warningDetails?: WarningDetail[]
  debugMessages?: string[]
}

export async function refreshWebSource(bookId: string): Promise<WebSourceRefreshResult> {
  const res = await request(`/web-sources/${encodeURIComponent(bookId)}/refresh`, { method: 'POST' }, (res) => {
    if (res.status === 404) return new Error('找不到線上書')
    if (res.status === 409) return new Error('目錄已更新，請重試')
    if (res.status === 400) return webSourceError('此書來源目前不支援重新整理')(res)
    return webSourceError('重新整理章節目錄失敗')(res)
  })
  return res.json()
}

export interface WebSourceSupplementCandidate {
  id: string
  donorBookId: string
  donorProviderId: string
  donorDisplayName: string
  title: string
  url: string
  insertAfterTitle: string
  insertBeforeTitle: string
  /** 0-based manifest index of the insert-after anchor. */
  insertAfterIndex: number
  /** Appended at the end of the book (trailing 番外); insertBeforeTitle is then ''. */
  atEnd: boolean
}

export interface WebSourceSupplementAmbiguity {
  donorBookId: string
  donorDisplayName: string
  reason: SupplementAmbiguityReason
  donorTitles: string[]
  primaryTitles: string[]
  afterTitle: string | null
  primaryBefore?: string[]
  primaryAfter?: string[]
  donorBefore?: string[]
  donorAfter?: string[]
  manualChapters?: Array<{ id: string; title: string }>
}

export interface WebSourceSupplementPreview {
  previewToken: string
  manifestVersion: number
  candidateHash: string
  donors: Array<{ bookId: string; providerId: string; displayName: string; chapterCount: number; matchedCount: number }>
  candidates: WebSourceSupplementCandidate[]
  ambiguous: WebSourceSupplementAmbiguity[]
  excludedNotes: Array<{ donorBookId: string; donorDisplayName: string; title: string }>
  batches: WebSourceSupplementBatch[]
}

export interface WebSourceSupplementBatch {
  batchId: string
  createdAt: string
  /** Active (manifest-visible) chapters in the batch. */
  count: number
  titles: string[]
}

export interface WebSourceSupplementResult extends WebSourceRefreshResult {
  batchId: string
  changedCount: number
}

async function postSupplementRoute(
  bookId: string,
  action: 'preview' | 'apply' | 'undo',
  fallback: string,
  body?: unknown,
): Promise<Response> {
  return request(
    `/web-sources/${encodeURIComponent(bookId)}/supplements/${action}`,
    body === undefined
      ? { method: 'POST' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    (res) => {
      if (res.status === 404) return webSourceError('找不到線上書或補章紀錄')(res)
      // LibraryPage re-runs the preview on this error.
      if (action === 'apply' && (res.status === 409 || res.status === 410)) return new SupplementPreviewStaleError()
      if (res.status === 409) return new Error('目錄已變更，請重新開啟書庫後再撤銷')
      return webSourceError(fallback)(res)
    },
  )
}

export async function previewWebSourceSupplements(bookId: string): Promise<WebSourceSupplementPreview> {
  const res = await postSupplementRoute(bookId, 'preview', '無法預覽補章')
  return res.json()
}

export async function applyWebSourceSupplements(
  bookId: string,
  previewToken: string,
  candidateIds: string[],
  manualPlacements?: Array<{ id: string; insertAfterIndex: number }>,
): Promise<WebSourceSupplementResult> {
  const res = await postSupplementRoute(bookId, 'apply', '補章失敗', {
    previewToken, candidateIds, ...(manualPlacements?.length ? { manualPlacements } : {}),
  })
  return res.json()
}

export async function undoWebSourceSupplements(bookId: string, batchId?: string): Promise<WebSourceSupplementResult> {
  const res = await postSupplementRoute(bookId, 'undo', '撤銷補章失敗', batchId ? { batchId } : {})
  return res.json()
}

export interface WebSourceSearchHit {
  providerId: string
  title: string
  url: string
}

export interface WebSourceProviderError {
  providerId: string
  message: string
}

export interface WebSourceSearchResponse {
  candidates: WebSourceSearchHit[]
  errors: WebSourceProviderError[]
}

export async function searchWebSources(title: string): Promise<WebSourceSearchResponse> {
  const res = await request('/web-sources/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  }, (res) => res.status === 400 ? new Error('請輸入搜尋書名') : textError(res))
  return res.json()
}

/** Another source of the same work (a book id) whose copy of a chapter is a different edition. */
export interface DifferingSource {
  bookId: string
  providerId: string | null
  sourceUrl: string | null
}

export interface WebSourceChapterContent {
  index: number
  title: string
  sourceUrl?: string
  sourceTimestamp?: string
  contentHash?: string
  text: string
  /** Other sources of the work whose copy of this chapter is another edition. */
  differingSources?: DifferingSource[]
  /** Runs of `text` filled in from other sources of the work. */
  repairs?: RepairRange[]
}

/** A run of chapter text, as UTF-16 offsets with `end` exclusive. */
export interface RepairRange {
  start: number
  end: number
}

export interface WebSourceChapterWindow {
  chapters: WebSourceChapterContent[]
}

export async function fetchWebSourceChapters(
  bookId: string,
  window: { center: number; before: number; after: number; refresh?: boolean; cachedOnly?: boolean },
): Promise<WebSourceChapterWindow> {
  const params = new URLSearchParams({
    center: String(window.center),
    before: String(window.before),
    after: String(window.after),
  })
  if (window.refresh === true) params.set('refresh', '1')
  // Only chapters the server already holds; it never contacts the source site.
  if (window.cachedOnly === true) params.set('cachedOnly', '1')
  const res = await request(
    `/web-sources/${encodeURIComponent(bookId)}/chapters?${params.toString()}`,
    undefined,
    (res) => res.status === 429 ? sourceBusyOrError(res) : textError(res),
  )
  return res.json()
}

/** Hashes of chapters `center` .. `center + after` as the server now serves them; server cache only. */
export async function fetchWebSourceChapterHashes(
  bookId: string,
  center: number,
  after: number,
): Promise<{ chapters: Array<{ index: number; sourceUrl: string; contentHash: string; differingSources?: DifferingSource[]; repairs?: RepairRange[] }> }> {
  const params = new URLSearchParams({ center: String(center), before: '0', after: String(after) })
  const res = await request(
    `/web-sources/${encodeURIComponent(bookId)}/chapter-hashes?${params.toString()}`,
    undefined,
    textError,
  )
  return res.json()
}

/**
 * A 429 from the chapters endpoint means the upstream site is throttling us.
 * The delay comes from body `retryAfterSeconds`, else the `Retry-After` header
 * (seconds form only); without either it stays a plain Error.
 */
async function sourceBusyOrError(res: Response): Promise<Error> {
  const text = await res.text()
  type SourceBusyBody = { error?: unknown; retryAfterSeconds?: unknown }
  let body: SourceBusyBody | null = null
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') body = parsed as SourceBusyBody
  } catch {
    body = null
  }
  const bodySeconds = body?.retryAfterSeconds
  const headerValue = res.headers.get('Retry-After')?.trim() ?? ''
  const seconds = typeof bodySeconds === 'number' && Number.isFinite(bodySeconds)
    ? bodySeconds
    : /^\d+(\.\d+)?$/.test(headerValue) ? Number(headerValue) : null
  if (seconds === null) return new Error(text)
  const message = typeof body?.error === 'string' && body.error ? body.error : '來源站暫時限流'
  return new SourceBusyError(message, seconds * 1000)
}

/**
 * `reading: true` marks a prefetch started from the reader's current position; the
 * server then bounds a non-preferred source to a short range ahead of it.
 */
export async function startWebSourcePrefetch(
  bookId: string,
  fromIndex: number,
  options?: { reading?: boolean },
): Promise<void> {
  await request(`/web-sources/${encodeURIComponent(bookId)}/prefetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options?.reading === true ? { fromIndex, reading: true } : { fromIndex }),
  })
}

export async function cancelWebSourcePrefetch(bookId: string): Promise<void> {
  await request(`/web-sources/${encodeURIComponent(bookId)}/prefetch`, {
    method: 'DELETE',
  })
}

export async function renameBook(id: string, title: string): Promise<Book> {
  const res = await request(`/books/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  return res.json()
}

/** Moves the whole work (every edition) to or from 已讀完. */
export async function setBookFinished(id: string, finished: boolean): Promise<void> {
  await request(`/books/${id}/finished`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ finished }),
  })
}

export async function deleteBook(id: string): Promise<void> {
  await request(`/books/${id}`, { method: 'DELETE' })
}

export interface Progress {
  positionType: string
  positionValue: number
  chapterOffset?: number
  chapterProgress?: number
  pageIndex?: number
  updatedAt: string
}

export interface ReaderSettings {
  bookId?: string | null
  fontSizePx: number
  lineHeight: number
  letterSpacingPx: number
  textColor: string
  backgroundColor: string
  readingMode: string
  tapScrollPercent: number
  tapScrollMode: 'allDown' | 'horizontal' | 'vertical'
  toolbarSide: 'left' | 'right'
  hardWrapMode: 'auto' | 'merge' | 'preserve'
  chineseConversion: 'none' | 'traditional' | 'simplified'
  contentFilters: string[]
  paddingTop: number
  paddingBottom: number
  annotationMarginTop: number
  annotationMarginBottom: number
  marginLeft: number
  marginRight: number
  paragraphSpacing: number
  paragraphIndent: number
  fontWeight: number
  justifyText: boolean
  /** How text filled in from other sources is marked on the reading page. */
  repairMark: RepairMark
  repairMarkColor: string
}

export type RepairMark = 'none' | 'color' | 'underline' | 'background'

export async function getBookContent(id: string): Promise<string> {
  const res = await request(`/books/${id}/content`)
  return res.text()
}

export async function* streamBookContent(
  id: string,
): AsyncGenerator<string, void, unknown> {
  const res = await request(`/books/${id}/content`, undefined, async (res) => {
    const msg = await res.text().catch(() => String(res.status))
    return new Error(`${res.status}: ${msg}`)
  })
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      yield decoder.decode(value, { stream: true })
    }
    const flush = decoder.decode()
    if (flush) yield flush
  } finally {
    reader.releaseLock()
  }
}


export async function getProgress(id: string): Promise<Progress | null> {
  const res = await request(`/books/${id}/progress`)
  return res.json()
}

export async function saveProgress(
  id: string,
  data: Pick<Progress, 'positionType' | 'positionValue' | 'chapterOffset' | 'chapterProgress'>,
  keepalive = false,
): Promise<void> {
  await request(`/books/${id}/progress`, {
    method: 'POST',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

// ── Shared progress (same normalized-title web editions form one work) ────────

export type SharedProgressState =
  | {
      kind: 'mapped'
      positionType: 'chapter_index'
      positionValue: number
      chapterProgress: number | null
      chapterOffset?: number | null
      updatedAt: string | null
    }
  | { kind: 'unmapped'; reason: string; anchorTitle: string | null; anchorBookId: string | null }
  | { kind: 'empty' }

export interface SharedWorkMember {
  id: string
  title: string
  /** 'txt' for an uploaded edition: preferred only when chosen by hand, never a 補章 target. */
  sourceType?: 'web' | 'txt'
  sourceUrl: string | null
  providerId?: string | null
  manifestVersion: number
}

export interface SharedWork {
  workId: string
  preferredBookId: string | null
  supplementBookId?: string | null
  members: SharedWorkMember[]
  revision: number
  /** Canonical position resolved into the requested physical book's manifest. */
  sharedProgress: SharedProgressState
}

export interface SharedProgressSave {
  positionType: 'chapter_index'
  positionValue: number
  chapterProgress?: number
  chapterOffset?: number
  manifestVersion: number
  expectedRevision: number
  expectedWorkId: string
}

async function sharedStaleError(res: Response): Promise<Error> {
  let current: SharedWork | null = null
  try {
    current = ((await res.json()) as { current?: SharedWork }).current ?? null
  } catch {
    // non-JSON conflict body
  }
  return new SharedProgressStaleError(current)
}

async function postShared(path: string, body: unknown, keepalive = false): Promise<SharedWork> {
  const res = await request(path, {
    method: 'POST',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, (res) => res.status === 409 ? sharedStaleError(res) : textError(res))
  return res.json()
}

/** Null when the book is not a web member of the current user's library. */
export async function getSharedProgress(bookId: string): Promise<SharedWork | null> {
  const res = await request(
    `/books/${encodeURIComponent(bookId)}/shared-progress`,
    undefined,
    (res) => res.status === 404 ? null : textError(res),
  )
  return res.ok ? res.json() : null
}

export function saveSharedProgress(bookId: string, body: SharedProgressSave, keepalive = false): Promise<SharedWork> {
  return postShared(`/books/${encodeURIComponent(bookId)}/shared-progress`, body, keepalive)
}

export function setPreferredSource(
  bookId: string,
  body: { preferredBookId: string; expectedPreferredBookId: string },
): Promise<SharedWork> {
  return postShared(`/books/${encodeURIComponent(bookId)}/preferred-source`, body)
}

export async function getSettings(): Promise<ReaderSettings> {
  const res = await request('/settings')
  return res.json()
}

export async function saveSettings(
  settings: Omit<ReaderSettings, 'bookId'> & { bookId?: string | null },
): Promise<void> {
  await request('/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  })
}
