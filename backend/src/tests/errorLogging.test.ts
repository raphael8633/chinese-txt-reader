import { describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app.js'
import { fakeWebSourceService } from './fakeWebSourceService.js'

function captureLogs() {
  const lines: Record<string, unknown>[] = []
  return {
    lines,
    stream: { write: (line: string) => { lines.push(JSON.parse(line)) } },
  }
}

async function failSearch(error: unknown) {
  const logs = captureLogs()
  const app = buildApp(undefined, undefined, {
    webSourceService: fakeWebSourceService({
      search: vi.fn().mockRejectedValue(error),
    }),
    logStream: logs.stream,
  })
  const res = await app.inject({
    method: 'POST',
    url: '/api/web-sources/search',
    headers: { 'content-type': 'application/json', 'remote-user': 'reader-1' },
    payload: { title: '藍白社' },
  })
  await app.close()
  return { res, logs: logs.lines }
}

describe('web source route error logs', () => {
  it('records the error type, message and stack of a 500', async () => {
    const { res, logs } = await failSearch(new Error('search parser crashed'))

    expect(res.statusCode).toBe(500)
    const entry = logs.find((line) => line.msg === 'Web source search failed')
    expect(entry).toBeDefined()
    expect(entry!.err).toMatchObject({ type: 'Error', message: 'search parser crashed' })
    expect(String((entry!.err as { stack: string }).stack)).toContain('search parser crashed')
  })

  it('cuts every URL down to its origin, including properties and causes', async () => {
    const error = Object.assign(
      new Error('fetch https://www.example.com/book/123?token=abc failed', {
        cause: new Error('redirected to https://cdn.example.org/u/42/ch1.html'),
      }),
      { url: 'https://www.example.com/book/123/dir' },
    )
    const { logs } = await failSearch(error)

    const entry = logs.find((line) => line.msg === 'Web source search failed')
    const serialized = JSON.stringify(entry!.err)
    expect(entry!.err).toMatchObject({
      message: 'fetch https://www.example.com/… failed',
      url: 'https://www.example.com/…',
      cause: { message: 'redirected to https://cdn.example.org/…' },
    })
    expect(serialized).not.toContain('/book/123')
    expect(serialized).not.toContain('token=abc')
    expect(serialized).not.toContain('/u/42')
  })

  it('redacts upper-case schemes, nested values, URL objects and aggregated errors', async () => {
    const error = Object.assign(
      new AggregateError([new Error('child https://a.example.com/x/1')], 'fetch HTTPS://www.example.com/book/123 failed'),
      {
        details: { urls: ['https://b.example.com/y/2'] },
        target: new URL('https://c.example.com/z/3?t=s'),
      },
    )
    const { logs } = await failSearch(error)

    const entry = logs.find((line) => line.msg === 'Web source search failed')
    const serialized = JSON.stringify(entry!.err)
    expect(entry!.err).toMatchObject({ message: 'fetch HTTPS://www.example.com/… failed' })
    expect(serialized).toContain('child https://a.example.com/…')
    expect(serialized).not.toMatch(/\/book\/123|\/x\/1|\/y\/2|\/z\/3/)
  })

  it('keeps the route response and a log line when the thrown value is not an Error or cycles', async () => {
    const cyclic = new Error('loop at https://www.example.com/book/9') as Error & { self?: unknown }
    cyclic.cause = cyclic
    cyclic.self = cyclic
    for (const thrown of ['plain https://www.example.com/book/1', null, cyclic]) {
      const { res, logs } = await failSearch(thrown)

      expect(res.json()).toEqual({ error: 'Web source search failed' })
      const entry = logs.find((line) => line.msg === 'Web source search failed')
      expect(entry).toBeDefined()
      expect(JSON.stringify(entry)).not.toMatch(/\/book\/\d/)
    }
  })

  it('redacts the message Fastify logs for an unhandled 500', async () => {
    const logs = captureLogs()
    const app = buildApp(undefined, undefined, {
      webSourceService: fakeWebSourceService({
        listProviders: vi.fn(() => { throw new Error('registry https://www.example.com/book/123 broke') }),
      }),
      logStream: logs.stream,
    })
    await app.inject({ method: 'GET', url: '/api/web-sources/providers', headers: { 'remote-user': 'reader-1' } })
    await app.close()

    const entry = logs.lines.find((line) => line.level === 50)
    expect(entry).toBeDefined()
    expect(JSON.stringify(entry)).not.toContain('/book/123')
    expect(entry!.msg).toBe('registry https://www.example.com/… broke')
  })
})
