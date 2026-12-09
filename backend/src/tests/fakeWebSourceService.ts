import { vi } from 'vitest'
import type { WebSourceAppService } from '../app.js'

function notStubbed(method: string) {
  return vi.fn(() => {
    throw new Error(`fakeWebSourceService.${method} was called but not stubbed`)
  })
}

/**
 * A complete web source service for route tests: every method the app uses, each
 * throwing unless the test stubs it. Adding a book always starts a prefetch, so
 * `startChapterPrefetch` defaults to a no-op.
 */
export function fakeWebSourceService(overrides: Partial<WebSourceAppService> = {}): WebSourceAppService {
  return {
    createFromChapterListUrl: notStubbed('createFromChapterListUrl'),
    readBookText: notStubbed('readBookText'),
    readChapterWindow: notStubbed('readChapterWindow'),
    readChapterHashes: notStubbed('readChapterHashes'),
    refreshFromSource: notStubbed('refreshFromSource'),
    search: notStubbed('search'),
    listProviders: notStubbed('listProviders'),
    previewChapterListUrl: notStubbed('previewChapterListUrl'),
    previewSupplements: notStubbed('previewSupplements'),
    applySupplements: notStubbed('applySupplements'),
    undoSupplements: notStubbed('undoSupplements'),
    startChapterPrefetch: vi.fn(),
    startReadingPrefetch: notStubbed('startReadingPrefetch'),
    cancelChapterPrefetch: notStubbed('cancelChapterPrefetch'),
    getChapterPrefetch: notStubbed('getChapterPrefetch'),
    ...overrides,
  }
}
