import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api.js'
import { AuthExpiredError, SharedProgressStaleError, SourceBusyError, SupplementPreviewStaleError } from '../errors.js'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function respond(res: Response) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('API errors are classes from errors.ts', () => {
  it('an auth redirect is an AuthExpiredError', async () => {
    const res = new Response('<html>login</html>', { status: 200 })
    Object.defineProperty(res, 'redirected', { value: true })
    respond(res)
    await expect(api.listBooks()).rejects.toBeInstanceOf(AuthExpiredError)
  })

  it('a shared-progress 409 is a SharedProgressStaleError carrying the newer state', async () => {
    const current = { workId: 'w1', revision: 9 }
    respond(json({ error: 'stale', current }, 409))
    const error = await api.saveSharedProgress('b1', {
      positionType: 'chapter_index', positionValue: 1, manifestVersion: 1, expectedRevision: 0, expectedWorkId: 'w1',
    } as Parameters<typeof api.saveSharedProgress>[1]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SharedProgressStaleError)
    expect((error as SharedProgressStaleError).current).toEqual(current)
    expect((error as Error).message).toBe('閱讀進度已在其他地方更新')
  })

  it('a preferred-source 409 without a JSON body is stale with no current state', async () => {
    respond(new Response('conflict', { status: 409 }))
    const error = await api.setPreferredSource('b1', { preferredBookId: 'b2', expectedPreferredBookId: 'b1' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SharedProgressStaleError)
    expect((error as SharedProgressStaleError).current).toBeNull()
  })

  it.each([409, 410])('a 補章 apply %i is a SupplementPreviewStaleError', async (status) => {
    respond(json({ error: 'gone' }, status))
    const error = await api.applyWebSourceSupplements('b1', 'tok', ['c1']).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SupplementPreviewStaleError)
    expect((error as Error).message).toBe('預覽已過期，請重新載入')
  })

  it('a rate-limited chapter window is a SourceBusyError', async () => {
    respond(json({ error: '來源站暫時限流', retryAfterSeconds: 42 }, 429))
    const error = await api.fetchWebSourceChapters('b1', { center: 0, before: 0, after: 1 }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SourceBusyError)
    expect((error as SourceBusyError).retryAfterMs).toBe(42_000)
  })
})
