import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.js'
import { AuthExpiredError } from '../errors.js'

// Every request function's contract in one table: the request it sends, the
// session-expiry error on an auth redirect, and the message of an unexpected
// non-JSON failure. A single request() helper owns this; the table keeps each
// endpoint's wording fixed.

type Call = () => Promise<unknown>

const drain = (iterable: AsyncIterable<unknown>) => async () => {
  for await (const chunk of iterable) void chunk
}

const file = new File(['abc'], 'a.txt')
const settings = { ...{} } as Parameters<typeof api.saveSettings>[0]
const sharedSave = {
  positionType: 'chapter_index', positionValue: 1, manifestVersion: 1, expectedRevision: 0, expectedWorkId: 'w1',
} as Parameters<typeof api.saveSharedProgress>[1]

const cases: Array<{ name: string, call: Call, url: string, method: string, failure: string }> = [
  { name: 'listBooks', call: () => api.listBooks(), url: '/reader/api/books', method: 'GET', failure: 'boom' },
  { name: 'uploadBook', call: () => api.uploadBook(file, 't'), url: '/reader/api/books', method: 'POST', failure: 'boom' },
  { name: 'listWebSourceProviders', call: () => api.listWebSourceProviders(), url: '/reader/api/web-sources/providers', method: 'GET', failure: 'boom' },
  { name: 'previewWebSource', call: () => api.previewWebSource('https://e.com/b'), url: '/reader/api/web-sources/preview', method: 'POST', failure: '無法預覽此線上書源' },
  { name: 'createWebSource', call: () => api.createWebSource('https://e.com/b'), url: '/reader/api/web-sources', method: 'POST', failure: '無法加入此線上書源' },
  { name: 'refreshWebSource', call: () => api.refreshWebSource('b 1'), url: '/reader/api/web-sources/b%201/refresh', method: 'POST', failure: '重新整理章節目錄失敗' },
  { name: 'previewWebSourceSupplements', call: () => api.previewWebSourceSupplements('b1'), url: '/reader/api/web-sources/b1/supplements/preview', method: 'POST', failure: '無法預覽補章' },
  { name: 'applyWebSourceSupplements', call: () => api.applyWebSourceSupplements('b1', 'tok', ['c1']), url: '/reader/api/web-sources/b1/supplements/apply', method: 'POST', failure: '補章失敗' },
  { name: 'undoWebSourceSupplements', call: () => api.undoWebSourceSupplements('b1'), url: '/reader/api/web-sources/b1/supplements/undo', method: 'POST', failure: '撤銷補章失敗' },
  { name: 'searchWebSources', call: () => api.searchWebSources('藍白社'), url: '/reader/api/web-sources/search', method: 'POST', failure: 'boom' },
  { name: 'fetchWebSourceChapters', call: () => api.fetchWebSourceChapters('b1', { center: 3, before: 1, after: 2 }), url: '/reader/api/web-sources/b1/chapters?center=3&before=1&after=2', method: 'GET', failure: 'boom' },
  { name: 'fetchWebSourceChapterHashes', call: () => api.fetchWebSourceChapterHashes('b1', 3, 20), url: '/reader/api/web-sources/b1/chapter-hashes?center=3&before=0&after=20', method: 'GET', failure: 'boom' },
  { name: 'startWebSourcePrefetch', call: () => api.startWebSourcePrefetch('b1', 0), url: '/reader/api/web-sources/b1/prefetch', method: 'POST', failure: 'boom' },
  { name: 'cancelWebSourcePrefetch', call: () => api.cancelWebSourcePrefetch('b1'), url: '/reader/api/web-sources/b1/prefetch', method: 'DELETE', failure: 'boom' },
  { name: 'renameBook', call: () => api.renameBook('b1', 't'), url: '/reader/api/books/b1', method: 'PATCH', failure: 'boom' },
  { name: 'deleteBook', call: () => api.deleteBook('b1'), url: '/reader/api/books/b1', method: 'DELETE', failure: 'boom' },
  { name: 'setBookFinished', call: () => api.setBookFinished('b1', true), url: '/reader/api/books/b1/finished', method: 'PUT', failure: 'boom' },
  { name: 'getBookContent', call: () => api.getBookContent('b1'), url: '/reader/api/books/b1/content', method: 'GET', failure: 'boom' },
  { name: 'streamBookContent', call: () => drain(api.streamBookContent('b1'))(), url: '/reader/api/books/b1/content', method: 'GET', failure: '500: boom' },
  { name: 'getProgress', call: () => api.getProgress('b1'), url: '/reader/api/books/b1/progress', method: 'GET', failure: 'boom' },
  { name: 'saveProgress', call: () => api.saveProgress('b1', { positionType: 'chapter_index', positionValue: 1 } as never), url: '/reader/api/books/b1/progress', method: 'POST', failure: 'boom' },
  { name: 'getSharedProgress', call: () => api.getSharedProgress('b1'), url: '/reader/api/books/b1/shared-progress', method: 'GET', failure: 'boom' },
  { name: 'saveSharedProgress', call: () => api.saveSharedProgress('b1', sharedSave), url: '/reader/api/books/b1/shared-progress', method: 'POST', failure: 'boom' },
  { name: 'setPreferredSource', call: () => api.setPreferredSource('b1', { preferredBookId: 'b2', expectedPreferredBookId: 'b1' }), url: '/reader/api/books/b1/preferred-source', method: 'POST', failure: 'boom' },
  { name: 'getSettings', call: () => api.getSettings(), url: '/reader/api/settings', method: 'GET', failure: 'boom' },
  { name: 'saveSettings', call: () => api.saveSettings(settings), url: '/reader/api/settings', method: 'POST', failure: 'boom' },
]

function stubFetch(response: () => Response) {
  const fetchMock = vi.fn().mockImplementation(async () => response())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function redirected(): Response {
  const res = new Response('<html>login</html>', { status: 200 })
  Object.defineProperty(res, 'redirected', { value: true })
  return res
}

afterEach(() => {
  vi.unstubAllGlobals()
})

// api.ts holds request functions only: page tests auto-mock it (vi.mock('../api.js')), so a pure
// helper exported from it returns undefined there. Pure helpers go in src/utils/.
const nonRequestExports = ['loginToReader', 'checkAuthRedirect']

describe('API request contract', () => {
  it('covers every function api.ts exports', () => {
    const exported = Object.entries(api).filter(([, value]) => typeof value === 'function').map(([name]) => name)
    const covered = new Set([...cases.map((c) => c.name), ...nonRequestExports])
    expect(exported.filter((name) => !covered.has(name))).toEqual([])
  })

  it.each(cases.map((c) => [c.name, c] as const))('%s sends its request and maps an auth redirect and a failure', async (_name, c) => {
    const fetchMock = stubFetch(redirected)
    const expired = await c.call().catch((e: unknown) => e) as Error
    expect(expired).toBeInstanceOf(AuthExpiredError)
    expect(expired.message).toBe('Session 已過期')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined]
    expect(url).toBe(c.url)
    expect(init?.method ?? 'GET').toBe(c.method)

    stubFetch(() => new Response('boom', { status: 500 }))
    const failed = await c.call().catch((e: unknown) => e) as Error
    expect(failed).toBeInstanceOf(Error)
    expect(failed.name).toBe('Error')
    expect(failed.message).toBe(c.failure)
  })
})
