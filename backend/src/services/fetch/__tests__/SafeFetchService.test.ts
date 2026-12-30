import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  FetchBudgetExceededError,
  FetchTimeoutError,
  HostCoolingDownError,
  HostRateLimiter,
  RedirectLimitError,
  ResponseTooLargeError,
  SafeFetchService,
  SsrfBlockedError,
  UnsupportedContentTypeError,
  defaultRequester,
  httpsAgent,
  type RequesterOptions,
  parseRetryAfter,
  runWithFetchBudget,
} from '../SafeFetchService.js'

const publicLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 as const }])

function makeResponse(
  body: string,
  options: { statusCode?: number; headers?: Record<string, string | undefined> } = {},
) {
  return {
    statusCode: options.statusCode ?? 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...options.headers,
    },
    body: Buffer.from(body),
  }
}

describe('SafeFetchService', () => {
  it.each([
    ['127.0.0.1'],
    ['::1'],
    ['localhost'],
    ['169.254.1.10'],
    ['10.0.0.5'],
    ['172.16.0.1'],
    ['172.31.255.255'],
    ['192.168.1.3'],
    ['fc00::1'],
  ])('blocks local or private address %s before request', async (address) => {
    const requester = vi.fn()
    const lookup = vi.fn(async () => [{ address, family: address.includes(':') ? (6 as const) : (4 as const) }])
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText(`http://${address === 'localhost' ? 'localhost' : 'example.test'}/book`)).rejects.toBeInstanceOf(
      SsrfBlockedError,
    )
    expect(requester).not.toHaveBeenCalled()
  })

  it('blocks a hostname if any resolved address is private', async () => {
    const requester = vi.fn()
    const lookup = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 as const },
      { address: '127.0.0.1', family: 4 as const },
    ])
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText('https://example.test/book')).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(requester).not.toHaveBeenCalled()
  })

  it('blocks bracketed IPv6 literals without DNS lookup', async () => {
    const requester = vi.fn()
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 as const }])
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText('http://[::1]/book')).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(lookup).not.toHaveBeenCalled()
    expect(requester).not.toHaveBeenCalled()
  })

  it('fetches supported text content through the resolved public address', async () => {
    const requester = vi.fn(async () => makeResponse('<html>第一序列</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const result = await service.fetchText('https://example.test/book')

    expect(result.text).toBe('<html>第一序列</html>')
    expect(result.bytesRead).toBe(Buffer.byteLength('<html>第一序列</html>'))
    expect(requester).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        address: { address: '93.184.216.34', family: 4 },
        timeoutMs: 8000,
        maxBytes: 20 * 1024 * 1024,
      }),
    )
  })

  it('follows redirects and checks DNS for every target', async () => {
    const lookup = vi.fn(async (hostname: string) => {
      if (hostname === 'evil.test') {
        return [{ address: '127.0.0.1', family: 4 as const }]
      }
      return [{ address: '93.184.216.34', family: 4 as const }]
    })
    const requester = vi
      .fn()
      .mockResolvedValueOnce(makeResponse('', { statusCode: 302, headers: { location: 'https://evil.test/private' } }))
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText('https://example.test/book')).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(lookup).toHaveBeenCalledWith('example.test')
    expect(lookup).toHaveBeenCalledWith('evil.test')
  })

  it('throws after the configured redirect limit', async () => {
    const requester = vi.fn(async (url: URL) =>
      makeResponse('', { statusCode: 302, headers: { location: `https://example.test${url.pathname}/next` } }),
    )
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText('https://example.test/book', { maxRedirects: 3 })).rejects.toBeInstanceOf(
      RedirectLimitError,
    )
    expect(requester).toHaveBeenCalledTimes(4)
  })

  it('rejects responses that exceed the size cap', async () => {
    const requester = vi.fn(async () => makeResponse('abcd'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText('https://example.test/book', { maxBytes: 3 })).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    )
  })

  it('rejects unsupported content types', async () => {
    const requester = vi.fn(async () => makeResponse('%PDF', { headers: { 'content-type': 'application/pdf' } }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText('https://example.test/book')).rejects.toBeInstanceOf(UnsupportedContentTypeError)
  })

  it('fetchBuffer returns raw bytes for binary content types', async () => {
    const rarBytes = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])
    const requester = vi.fn(async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/octet-stream' },
      body: rarBytes,
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const result = await service.fetchBuffer('https://example.test/book.rar', {
      contentTypes: ['application/x-rar-compressed', 'application/octet-stream'],
    })

    expect(result.data).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(result.data).equals(rarBytes)).toBe(true)
    expect(result.bytesRead).toBe(rarBytes.byteLength)
  })

  it('fetchBuffer rejects content types not in the allowlist', async () => {
    const requester = vi.fn(async () => ({
      statusCode: 200,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<html>'),
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(
      service.fetchBuffer('https://example.test/x', {
        contentTypes: ['application/octet-stream'],
      }),
    ).rejects.toBeInstanceOf(UnsupportedContentTypeError)
  })

  it('fetchBuffer enforces the size cap before returning', async () => {
    const requester = vi.fn(async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(64),
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(
      service.fetchBuffer('https://example.test/x', {
        contentTypes: ['application/octet-stream'],
        maxBytes: 32,
      }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it('fetchBuffer follows redirects with DNS re-resolution', async () => {
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 as const }])
    const requester = vi
      .fn()
      .mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'https://example.test/final.rar', 'content-type': 'text/html' },
        body: Buffer.from(''),
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from([1, 2, 3]),
      })
    const service = new SafeFetchService({ lookup, requester })

    const result = await service.fetchBuffer('https://example.test/start.rar', {
      contentTypes: ['application/octet-stream'],
    })

    expect(Buffer.from(result.data).equals(Buffer.from([1, 2, 3]))).toBe(true)
    expect(requester).toHaveBeenCalledTimes(2)
  })

  it('fetchBuffer throws after the configured redirect limit', async () => {
    const requester = vi.fn(async (url: URL) => ({
      statusCode: 302,
      headers: { location: `${url.pathname}/next`, 'content-type': 'application/octet-stream' },
      body: Buffer.from(''),
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(
      service.fetchBuffer('https://example.test/a.rar', { contentTypes: ['application/octet-stream'], maxRedirects: 2 }),
    ).rejects.toBeInstanceOf(RedirectLimitError)
    expect(requester).toHaveBeenCalledTimes(3)
  })

  it('fetchBuffer blocks a redirect to a private address before requesting it', async () => {
    const lookup = vi.fn(async (hostname: string) => [
      { address: hostname === 'evil.test' ? '10.0.0.5' : '93.184.216.34', family: 4 as const },
    ])
    const requester = vi.fn(async () => ({
      statusCode: 301,
      headers: { location: 'https://evil.test/private.rar' },
      body: Buffer.from(''),
    }))
    const service = new SafeFetchService({ lookup, requester })

    await expect(
      service.fetchBuffer('https://example.test/a.rar', { contentTypes: ['application/octet-stream'] }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(requester).toHaveBeenCalledTimes(1)
  })

  it('returns a redirect without a Location header as the response', async () => {
    const requester = vi.fn(async () => makeResponse('moved', { statusCode: 302 }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText('https://example.test/book')).resolves.toMatchObject({
      statusCode: 302,
      text: 'moved',
      url: 'https://example.test/book',
    })
    expect(requester).toHaveBeenCalledTimes(1)
  })

  it('fetchBuffer returns a redirect without a Location header after the content-type check', async () => {
    const requester = vi.fn(async () => ({
      statusCode: 302,
      headers: { 'content-type': 'Application/Octet-Stream; name=a.rar' },
      body: Buffer.from([9]),
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(
      service.fetchBuffer('https://example.test/a.rar', { contentTypes: ['application/octet-stream'] }),
    ).resolves.toMatchObject({ statusCode: 302, bytesRead: 1 })

    requester.mockResolvedValueOnce({ statusCode: 302, headers: { 'content-type': 'text/html' }, body: Buffer.from('') })
    await expect(
      service.fetchBuffer('https://example.test/a.rar', { contentTypes: ['application/octet-stream'] }),
    ).rejects.toBeInstanceOf(UnsupportedContentTypeError)
  })

  it('fetchBuffer rejects a missing content type while fetchText accepts it', async () => {
    const requester = vi.fn(async () => ({ statusCode: 200, headers: {}, body: Buffer.from('plain') }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(
      service.fetchBuffer('https://example.test/a.rar', { contentTypes: ['application/octet-stream'] }),
    ).rejects.toThrow('Unsupported content type: <missing>')
    await expect(service.fetchText('https://example.test/a.txt')).resolves.toMatchObject({ text: 'plain' })
  })

  it('fetchBuffer uses the default timeout and sends no request overrides', async () => {
    const requester = vi.fn(async (_url: URL, _options: RequesterOptions) => ({
      statusCode: 200,
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from([1]),
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await service.fetchBuffer('https://example.test/a.rar', { contentTypes: ['application/octet-stream'] })

    const options = requester.mock.calls[0][1]
    expect(options.timeoutMs).toBe(8000)
    expect(options).not.toHaveProperty('method')
    expect(options).not.toHaveProperty('body')
    expect(options).not.toHaveProperty('headers')
  })

  it('times out slow requests', async () => {
    vi.useFakeTimers()
    const requester = vi.fn(() => new Promise<ReturnType<typeof makeResponse>>(() => undefined))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const promise = service.fetchText('https://example.test/book', { timeoutMs: 25 })
    const assertion = expect(promise).rejects.toBeInstanceOf(FetchTimeoutError)
    await vi.advanceTimersByTimeAsync(25)

    await assertion
    vi.useRealTimers()
  })
})

describe('SafeFetchService absolute timeout', () => {
  it('aborts the requester through the signal it hands out', async () => {
    vi.useFakeTimers()
    let reason: unknown
    const requester = vi.fn((_url: URL, options: { signal?: AbortSignal }) => {
      options.signal?.addEventListener('abort', () => {
        reason = options.signal?.reason
      })
      return new Promise<ReturnType<typeof makeResponse>>(() => undefined)
    })
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const promise = service.fetchText('https://example.test/book', { timeoutMs: 25 })
    const assertion = expect(promise).rejects.toBeInstanceOf(FetchTimeoutError)
    await vi.advanceTimersByTimeAsync(25)

    await assertion
    expect(reason).toBeInstanceOf(FetchTimeoutError)
    vi.useRealTimers()
  })

  it('tears down a slow-drip response instead of leaving it streaming', async () => {
    // One byte every 50 ms keeps the socket busy, so the inactivity timeout never
    // fires: only the absolute deadline can stop this server.
    let drip: ReturnType<typeof setInterval> | undefined
    let markClosed = () => {}
    const responseClosed = new Promise<void>((resolve) => {
      markClosed = resolve
    })
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      drip = setInterval(() => res.write('x'), 50)
      res.on('close', () => {
        clearInterval(drip)
        markClosed()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    // The SSRF checks still run against example.test; only the transport is
    // redirected to the local drip server, which SafeFetch would otherwise block.
    const service = new SafeFetchService({
      lookup: publicLookup,
      requester: (url, options) => defaultRequester(
        new URL(`http://127.0.0.1:${port}${url.pathname}`),
        { ...options, address: { address: '127.0.0.1', family: 4 } },
      ),
    })

    try {
      await expect(service.fetchText('https://example.test/slow', { timeoutMs: 300 }))
        .rejects.toBeInstanceOf(FetchTimeoutError)
      await expect(Promise.race([
        responseClosed,
        new Promise((_resolve, reject) => setTimeout(
          () => reject(new Error('response stream was still streaming 2s after the deadline')),
          2000,
        )),
      ])).resolves.toBeUndefined()
    } finally {
      clearInterval(drip)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 10_000)
})

describe('httpsAgent', () => {
  // Cloudflare answers a resumed TLS session with a challenge on some hosts (site-g):
  // after the keep-alive socket closes, the next socket resuming the cached session got
  // 403 on every request, while full handshakes kept getting 200.
  it('keeps connections alive but never resumes a TLS session', () => {
    expect(httpsAgent.options.keepAlive).toBe(true)
    // Otherwise the same idle-socket timeout as Node's global agent.
    expect(httpsAgent.options.timeout).toBe(5000)
    expect(httpsAgent.options.maxCachedSessions).toBe(0)
  })
})

describe('defaultRequester body', () => {
  async function withServer(
    handler: Parameters<typeof createServer>[1],
    run: (fetchVia: (maxBytes: number) => ReturnType<typeof defaultRequester>) => Promise<void>,
  ) {
    const server = createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      await run((maxBytes) => defaultRequester(new URL(`http://127.0.0.1:${port}/body`), {
        address: { address: '127.0.0.1', family: 4 },
        timeoutMs: 2000,
        maxBytes,
      }))
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it('returns every byte of a multi-chunk body unchanged', async () => {
    const parts = [Buffer.from([0xb5, 0xda, 0xd2, 0xbb]), Buffer.from('第二段'), Buffer.alloc(70_000, 0x61)]
    await withServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      for (const part of parts) res.write(part)
      res.end()
    }, async (fetchVia) => {
      const result = await fetchVia(1_000_000)
      expect(result.statusCode).toBe(200)
      expect(Buffer.compare(Buffer.from(result.body), Buffer.concat(parts))).toBe(0)
    })
  })

  it('stops a streaming body once it passes maxBytes', async () => {
    let timer: ReturnType<typeof setInterval> | undefined
    await withServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      let sent = 0
      timer = setInterval(() => {
        res.write(Buffer.alloc(1000, 0x61))
        if (++sent === 50) {
          clearInterval(timer)
          res.end()
        }
      }, 5)
      res.on('close', () => clearInterval(timer))
    }, async (fetchVia) => {
      await expect(fetchVia(3000)).rejects.toBeInstanceOf(ResponseTooLargeError)
    })
  })
})

describe('SafeFetchService POST support', () => {
  it('passes method, body and extra headers through to the requester', async () => {
    const requester = vi.fn(async () => makeResponse('<li><a href="/read/1/p1.html">第1章</a></li>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await service.fetchText('https://example.test/novel/html/', {
      method: 'POST',
      body: 'bid=261528',
      headers: {
        'x-requested-with': 'XMLHttpRequest',
        referer: 'https://example.test/read/261528/',
      },
    })

    expect(requester).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        method: 'POST',
        body: 'bid=261528',
        headers: {
          'x-requested-with': 'XMLHttpRequest',
          referer: 'https://example.test/read/261528/',
        },
      }),
    )
  })

  it('follows a redirect after a POST with a body-less GET that drops the caller headers', async () => {
    const requester = vi
      .fn()
      .mockResolvedValueOnce(makeResponse('', {
        statusCode: 302,
        headers: { location: 'https://other.test/landing' },
      }))
      .mockResolvedValueOnce(makeResponse('ok'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const result = await service.fetchText('https://example.test/novel/html/', {
      method: 'POST',
      body: 'bid=1',
      headers: { 'x-requested-with': 'XMLHttpRequest', referer: 'https://example.test/novel/' },
    })

    expect(result.text).toBe('ok')
    expect(requester.mock.calls[0][1].headers).toMatchObject({ 'x-requested-with': 'XMLHttpRequest' })
    const secondCall = requester.mock.calls[1]
    expect(secondCall[0].toString()).toBe('https://other.test/landing')
    expect(secondCall[1].method).toBeUndefined()
    expect(secondCall[1].body).toBeUndefined()
    expect(secondCall[1].headers).toBeUndefined()
  })
})

describe('SafeFetchService hardening', () => {
  it.each([
    ['0.0.0.0'],
    ['100.64.0.1'],
    ['100.127.255.254'],
    ['192.0.0.1'],
    ['198.18.0.1'],
    ['198.19.255.255'],
    ['224.0.0.1'],
    ['240.0.0.1'],
  ])('blocks non-routable IPv4 address %s', async (address) => {
    const requester = vi.fn()
    const lookup = vi.fn(async () => [{ address, family: 4 as const }])
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText('http://example.test/book')).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(requester).not.toHaveBeenCalled()
  })

  it.each([
    ['::'],
    ['ff02::1'],
    ['ff00::'],
    ['fe80::1'],
    ['64:ff9b::7f00:1'],
    ['::ffff:127.0.0.1'],
    ['::ffff:10.0.0.1'],
    ['::ffff:169.254.1.1'],
  ])('blocks non-global-unicast IPv6 address %s', async (address) => {
    const requester = vi.fn()
    const lookup = vi.fn(async () => [{ address, family: 6 as const }])
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText('http://example.test/book')).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(requester).not.toHaveBeenCalled()
  })

  it.each([
    ['2606:4700:4700::1111'],
    ['::ffff:8.8.8.8'],
  ])('allows global unicast IPv6 address %s', async (address) => {
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const lookup = vi.fn(async () => [{ address, family: 6 as const }])
    const service = new SafeFetchService({ lookup, requester })

    const result = await service.fetchText('http://example.test/book')
    expect(result.statusCode).toBe(200)
    expect(requester).toHaveBeenCalledTimes(1)
  })

  it('rejects URLs carrying userinfo before any lookup', async () => {
    const requester = vi.fn()
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 as const }])
    const service = new SafeFetchService({ lookup, requester })

    await expect(service.fetchText('http://example.test@127.0.0.1/book')).rejects.toThrow(
      /userinfo/,
    )
    expect(lookup).not.toHaveBeenCalled()
    expect(requester).not.toHaveBeenCalled()
  })

  it.each([['8081'], ['3306'], ['22']])('rejects non-web port %s', async (port) => {
    const requester = vi.fn()
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText(`http://example.test:${port}/book`)).rejects.toBeInstanceOf(
      SsrfBlockedError,
    )
    expect(requester).not.toHaveBeenCalled()
  })

  it.each([['80'], ['443'], ['8080'], ['8443']])('allows web port %s', async (port) => {
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText(`http://example.test:${port}/book`)).resolves.toMatchObject({
      statusCode: 200,
    })
  })

  it('rejects a redirect target on a disallowed port', async () => {
    const requester = vi.fn(async () => makeResponse('', {
      statusCode: 302,
      headers: { location: 'http://example.test:9000/book' },
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(service.fetchText('https://example.test/book')).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(requester).toHaveBeenCalledTimes(1)
  })

  it('honours a caller-supplied maxBytes smaller than the default cap', async () => {
    const requester = vi.fn(async () => makeResponse('x'.repeat(64)))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await service.fetchText('https://example.test/book', { maxBytes: 4 * 1024 * 1024 })

    expect(requester).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ maxBytes: 4 * 1024 * 1024 }),
    )
  })

  it('rejects a body larger than the caller-supplied maxBytes', async () => {
    const requester = vi.fn(async () => makeResponse('x'.repeat(100)))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await expect(
      service.fetchText('https://example.test/book', { maxBytes: 50 }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })
})

describe('fetch budget context', () => {
  it('is inert outside a budget context', async () => {
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    for (let i = 0; i < 5; i += 1) {
      await service.fetchText('https://example.test/book')
    }
    expect(requester).toHaveBeenCalledTimes(5)
  })

  it('stops fetching once the request count is spent and reports usage', async () => {
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    let caught: unknown
    const { usage } = await runWithFetchBudget(
      { maxFetches: 2, maxBytes: 1_000_000, deadlineMs: 60_000 },
      async () => {
        try {
          for (let i = 0; i < 5; i += 1) {
            await service.fetchText('https://example.test/book')
          }
        } catch (error) {
          caught = error
        }
      },
    )

    expect(caught).toBeInstanceOf(FetchBudgetExceededError)
    expect((caught as FetchBudgetExceededError).reason).toBe('fetches')
    expect(requester).toHaveBeenCalledTimes(2)
    expect(usage).toMatchObject({ fetches: 2, exhausted: true, exhaustedReason: 'fetches' })
  })

  it('records usage as exhausted even when the caller swallows the error', async () => {
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const { usage } = await runWithFetchBudget(
      { maxFetches: 1, maxBytes: 1_000_000, deadlineMs: 60_000 },
      async () => {
        await service.fetchText('https://example.test/book')
        // Providers swallow recovery failures; usage must still show the truncation.
        await service.fetchText('https://example.test/book').catch(() => undefined)
      },
    )

    expect(usage.exhausted).toBe(true)
    expect(usage.fetches).toBe(1)
  })

  it('stops fetching once the byte budget is spent', async () => {
    const requester = vi.fn(async () => makeResponse('x'.repeat(600)))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const attempt = runWithFetchBudget(
      { maxFetches: 50, maxBytes: 1000, deadlineMs: 60_000 },
      async () => {
        await service.fetchText('https://example.test/a')
        await service.fetchText('https://example.test/b')
        await service.fetchText('https://example.test/c')
      },
    )

    await expect(attempt).rejects.toMatchObject({ name: 'FetchBudgetExceededError', reason: 'bytes' })
    expect(requester).toHaveBeenCalledTimes(2)
  })

  it('clamps a request cap to the bytes still left in the budget', async () => {
    const requester = vi.fn(async () => makeResponse('x'.repeat(400)))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1000, deadlineMs: 60_000 },
      async () => {
        await service.fetchText('https://example.test/a', { maxBytes: 5000 })
        await service.fetchText('https://example.test/b', { maxBytes: 5000 })
      },
    )

    expect(requester).toHaveBeenNthCalledWith(
      1,
      expect.any(URL),
      expect.objectContaining({ maxBytes: 1000 }),
    )
    expect(requester).toHaveBeenNthCalledWith(
      2,
      expect.any(URL),
      expect.objectContaining({ maxBytes: 600 }),
    )
  })

  it('reports a stream aborted by the clamped cap as a budget failure', async () => {
    // A real requester destroys the response once maxBytes is passed, so the
    // budget must claim that abort instead of leaking a size error.
    const requester = vi.fn(async (_url: URL, options: { maxBytes: number }) => {
      const body = 'x'.repeat(600)
      if (body.length > options.maxBytes) throw new ResponseTooLargeError()
      return makeResponse(body)
    })
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    let caught: unknown
    const { usage } = await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1000, deadlineMs: 60_000 },
      async () => {
        await service.fetchText('https://example.test/a')
        try {
          await service.fetchText('https://example.test/b')
        } catch (error) {
          caught = error
        }
      },
    )

    expect(caught).toBeInstanceOf(FetchBudgetExceededError)
    expect((caught as FetchBudgetExceededError).reason).toBe('bytes')
    expect(usage).toMatchObject({ exhausted: true, exhaustedReason: 'bytes' })
  })

  it('still reports an oversized single page as a size error, not a budget error', async () => {
    const requester = vi.fn(async (_url: URL, options: { maxBytes: number }) => {
      const body = 'x'.repeat(600)
      if (body.length > options.maxBytes) throw new ResponseTooLargeError()
      return makeResponse(body)
    })
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const attempt = runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 60_000 },
      async () => {
        await service.fetchText('https://example.test/a', { maxBytes: 100 })
      },
    )

    await expect(attempt).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it('stops fetching once the deadline passes', async () => {
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })
    let clock = 0
    const now = () => {
      clock += 400
      return clock
    }

    const attempt = runWithFetchBudget(
      { maxFetches: 50, maxBytes: 1_000_000, deadlineMs: 1000 },
      async () => {
        for (let i = 0; i < 10; i += 1) {
          await service.fetchText('https://example.test/book')
        }
      },
      { now },
    )

    await expect(attempt).rejects.toMatchObject({ name: 'FetchBudgetExceededError', reason: 'deadline' })
    expect(requester.mock.calls.length).toBeLessThan(10)
  })

  it('clamps a fetchBuffer request cap to the bytes still left in the budget', async () => {
    const requester = vi.fn(async () => makeResponse('x'.repeat(400), {
      headers: { 'content-type': 'application/octet-stream' },
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1000, deadlineMs: 60_000 },
      async () => {
        await service.fetchBuffer('https://example.test/a', {
          maxBytes: 5000,
          contentTypes: ['application/octet-stream'],
        })
        await service.fetchBuffer('https://example.test/b', {
          maxBytes: 5000,
          contentTypes: ['application/octet-stream'],
        })
      },
    )

    expect(requester).toHaveBeenNthCalledWith(
      1,
      expect.any(URL),
      expect.objectContaining({ maxBytes: 1000 }),
    )
    expect(requester).toHaveBeenNthCalledWith(
      2,
      expect.any(URL),
      expect.objectContaining({ maxBytes: 600 }),
    )
  })

  it('reports a fetchBuffer stream aborted by the clamped cap as a budget failure', async () => {
    const requester = vi.fn(async (_url: URL, options: { maxBytes: number }) => {
      const body = 'x'.repeat(600)
      if (body.length > options.maxBytes) throw new ResponseTooLargeError()
      return makeResponse(body, { headers: { 'content-type': 'application/octet-stream' } })
    })
    const service = new SafeFetchService({ lookup: publicLookup, requester })
    const download = (path: string) => service.fetchBuffer(`https://example.test/${path}`, {
      contentTypes: ['application/octet-stream'],
    })

    let caught: unknown
    const { usage } = await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1000, deadlineMs: 60_000 },
      async () => {
        await download('a')
        try {
          await download('b')
        } catch (error) {
          caught = error
        }
      },
    )

    expect(caught).toBeInstanceOf(FetchBudgetExceededError)
    expect((caught as FetchBudgetExceededError).reason).toBe('bytes')
    expect(usage).toMatchObject({ exhausted: true, exhaustedReason: 'bytes' })
  })

  it('still reports an oversized single download as a size error, not a budget error', async () => {
    const requester = vi.fn(async (_url: URL, options: { maxBytes: number }) => {
      const body = 'x'.repeat(600)
      if (body.length > options.maxBytes) throw new ResponseTooLargeError()
      return makeResponse(body, { headers: { 'content-type': 'application/octet-stream' } })
    })
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const attempt = runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 60_000 },
      async () => {
        await service.fetchBuffer('https://example.test/a', {
          maxBytes: 100,
          contentTypes: ['application/octet-stream'],
        })
      },
    )

    await expect(attempt).rejects.toBeInstanceOf(ResponseTooLargeError)
  })
})

describe('HostRateLimiter', () => {
  function fakeTimers() {
    let clock = 0
    const sleeps: number[] = []
    return {
      sleeps,
      now: () => clock,
      sleep: async (delayMs: number) => {
        sleeps.push(delayMs)
        clock += delayMs
      },
      advance: (ms: number) => {
        clock += ms
      },
    }
  }

  it('lets the burst through, then paces to the configured rate', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 4, now: timers.now, sleep: timers.sleep })

    for (let i = 0; i < 4; i += 1) {
      await limiter.acquire('example.test')
    }
    expect(timers.sleeps).toEqual([])

    await limiter.acquire('example.test')
    await limiter.acquire('example.test')
    // Each extra request beyond the burst waits 1/rate seconds; the fake sleep
    // advances the clock, so the bucket refills exactly one token per wait.
    expect(timers.sleeps).toEqual([500, 500])
  })

  it('refills over elapsed time', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 4, now: timers.now, sleep: timers.sleep })

    for (let i = 0; i < 4; i += 1) {
      await limiter.acquire('example.test')
    }
    timers.advance(2000)
    for (let i = 0; i < 4; i += 1) {
      await limiter.acquire('example.test')
    }

    expect(timers.sleeps).toEqual([])
  })

  it('keeps separate buckets per host', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 4, now: timers.now, sleep: timers.sleep })

    for (let i = 0; i < 4; i += 1) {
      await limiter.acquire('a.test')
      await limiter.acquire('b.test')
    }

    expect(timers.sleeps).toEqual([])
  })

  it('paces SafeFetchService requests running under a budget', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 4, now: timers.now, sleep: timers.sleep })
    const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 600_000 },
      async () => {
        for (let i = 0; i < 6; i += 1) {
          await service.fetchText('https://example.test/book')
        }
      },
      { limiter, now: timers.now },
    )

    expect(requester).toHaveBeenCalledTimes(6)
    expect(timers.sleeps).toEqual([500, 500])
  })

  it('fails fast while a host cools down instead of sleeping through it', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    expect(limiter.penalize('Example.TEST', null)).toBe(15_000)
    timers.advance(4_000)

    const attempt = limiter.acquire('example.test')
    await expect(attempt).rejects.toBeInstanceOf(HostCoolingDownError)
    await expect(attempt).rejects.toMatchObject({
      host: 'example.test',
      retryAfterMs: 11_000,
      message: '來源站暫時限流，約 11 秒後可再試',
    })
    expect(timers.sleeps).toEqual([])
    expect(limiter.cooldownRemainingMs('EXAMPLE.test')).toBe(11_000)
    // Other hosts keep their own lane.
    await limiter.acquire('other.test')
    expect(limiter.cooldownRemainingMs('other.test')).toBe(0)
  })

  it('uses Retry-After when given and doubles the fallback cooldown on consecutive penalties', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    expect(limiter.penalize('example.test', 300_000)).toBe(300_000)
    timers.advance(300_000)
    expect(limiter.penalize('example.test', null)).toBe(30_000)
    timers.advance(30_000)
    expect(limiter.penalize('example.test', null)).toBe(60_000)
    timers.advance(60_000)
    limiter.noteSuccess('example.test')
    expect(limiter.penalize('example.test', null)).toBe(15_000)
  })

  it('caps the fallback cooldown at maxCooldownMs', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({
      now: timers.now,
      sleep: timers.sleep,
      fallbackCooldownMs: 15_000,
      maxCooldownMs: 40_000,
    })

    const cooldowns: number[] = []
    for (let i = 0; i < 4; i += 1) {
      const cooldownMs = limiter.penalize('example.test', null)
      cooldowns.push(cooldownMs)
      timers.advance(cooldownMs)
    }

    expect(cooldowns).toEqual([15_000, 30_000, 40_000, 40_000])
  })

  it('slows the host down once per cooldown no matter how many concurrent 429s land', () => {
    const timers = fakeTimers()
    const onPenalty = vi.fn()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep, onPenalty })

    for (let i = 0; i < 4; i += 1) limiter.penalize('example.test', null)

    expect(limiter.describe('example.test')).toEqual({ intervalMs: 800, cooldownRemainingMs: 15_000 })
    expect(onPenalty).toHaveBeenCalledTimes(1)
    expect(onPenalty).toHaveBeenCalledWith({
      host: 'example.test',
      cooldownMs: 15_000,
      intervalMs: 800,
      retryAfterMs: null,
    })
    // The next real penalty after the cooldown is the second consecutive one.
    timers.advance(15_000)
    expect(limiter.penalize('example.test', null)).toBe(30_000)
    expect(limiter.describe('example.test').intervalMs).toBe(1280)
    expect(onPenalty).toHaveBeenCalledTimes(2)
  })

  it('lets an explicit Retry-After extend an active cooldown but never shorten it', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    limiter.penalize('example.test', 20_000)
    timers.advance(5_000)
    expect(limiter.penalize('example.test', 2_000)).toBe(15_000)
    expect(limiter.penalize('example.test', 60_000)).toBe(60_000)
    expect(limiter.describe('example.test')).toEqual({ intervalMs: 800, cooldownRemainingMs: 60_000 })
  })

  it('paces a penalized host one request at a time at the slower interval', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 4, now: timers.now, sleep: timers.sleep })

    limiter.penalize('example.test', 1_000)
    timers.advance(10_000)
    for (let i = 0; i < 3; i += 1) {
      await limiter.acquire('example.test')
    }

    // Burst drops to 1 after a penalty, so only the first request skips the wait.
    expect(timers.sleeps).toEqual([800, 800])
  })

  it('re-checks the cooldown after a pacing wait instead of sending into it', async () => {
    let clock = 0
    let wake: () => void = () => {}
    const limiter = new HostRateLimiter({
      ratePerSecond: 1,
      burst: 1,
      now: () => clock,
      sleep: (delayMs) => new Promise<void>((resolve) => {
        wake = () => {
          clock += delayMs
          resolve()
        }
      }),
    })

    await limiter.acquire('example.test')
    const paced = limiter.acquire('example.test')
    limiter.penalize('example.test', 30_000)
    wake()

    await expect(paced).rejects.toMatchObject({ name: 'HostCoolingDownError', retryAfterMs: 29_000 })
  })

  it('speeds back up after 30 straight successes but stays above the floor while it is fresh', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    limiter.penalize('example.test', 1_000)
    timers.advance(1_000)
    limiter.penalize('example.test', 1_000)
    // 500 -> 800 -> 1280; floor = 800 * 1.25 = 1000.
    expect(limiter.describe('example.test').intervalMs).toBe(1280)

    const intervals: number[] = []
    for (let round = 0; round < 4; round += 1) {
      for (let i = 0; i < 29; i += 1) limiter.noteSuccess('example.test')
      expect(limiter.describe('example.test').intervalMs).toBe(intervals.at(-1) ?? 1280)
      limiter.noteSuccess('example.test')
      intervals.push(limiter.describe('example.test').intervalMs)
    }

    expect(intervals).toEqual([1152, 1036.8, 1000, 1000])
  })

  it('steps down from the floor gradually once the floor expires', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    limiter.penalize('example.test', 1_000)
    // 500 -> 800; floor = 625.
    timers.advance(30 * 60_000 + 1)
    const intervals: number[] = []
    for (let round = 0; round < 6; round += 1) {
      for (let i = 0; i < 30; i += 1) limiter.noteSuccess('example.test')
      intervals.push(limiter.describe('example.test').intervalMs)
    }

    expect(intervals.map((value) => Math.round(value * 100) / 100)).toEqual([720, 648, 583.2, 524.88, 500, 500])
  })

  it('keeps the floor for the full 30 minutes after the penalty', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    limiter.penalize('example.test', 1_000)
    // 500 -> 800; floor = 625, still fresh one millisecond before 30 minutes.
    timers.advance(30 * 60_000 - 1)
    const intervals: number[] = []
    for (let round = 0; round < 4; round += 1) {
      for (let i = 0; i < 30; i += 1) limiter.noteSuccess('example.test')
      intervals.push(limiter.describe('example.test').intervalMs)
    }

    expect(intervals).toEqual([720, 648, 625, 625])
  })

  it('counts only consecutive successes toward a speed-up; a 429 restarts the count', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    limiter.penalize('example.test', 1_000)
    timers.advance(1_000)
    for (let i = 0; i < 20; i += 1) limiter.noteSuccess('example.test')
    limiter.penalize('example.test', 1_000)
    expect(limiter.describe('example.test').intervalMs).toBe(1280)

    for (let i = 0; i < 10; i += 1) limiter.noteSuccess('example.test')
    expect(limiter.describe('example.test').intervalMs).toBe(1280)
    for (let i = 0; i < 20; i += 1) limiter.noteSuccess('example.test')
    expect(limiter.describe('example.test').intervalMs).toBe(1152)
  })

  it('defaults to a burst of 4 at 2 requests per second', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    for (let i = 0; i < 5; i += 1) {
      await limiter.acquire('example.test')
    }

    expect(timers.sleeps).toEqual([500])
  })

  it('caps the default fallback cooldown at 300 seconds', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })

    const cooldowns: number[] = []
    for (let i = 0; i < 7; i += 1) {
      const cooldownMs = limiter.penalize('example.test', null)
      cooldowns.push(cooldownMs)
      timers.advance(cooldownMs)
    }

    expect(cooldowns).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000])
  })

  it('caps the interval at maxIntervalMs', () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep, maxIntervalMs: 2_000 })

    for (let i = 0; i < 5; i += 1) {
      limiter.penalize('example.test', 1_000)
      timers.advance(1_000)
    }
    expect(limiter.describe('example.test').intervalMs).toBe(2_000)
    for (let i = 0; i < 300; i += 1) limiter.noteSuccess('example.test')
    expect(limiter.describe('example.test').intervalMs).toBe(2_000)
  })

  describe('per-host pacing', () => {
    it('uses the host base interval and burst instead of the global ones', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 4, now: timers.now, sleep: timers.sleep })
      limiter.configureHost('Slow.TEST', { intervalMs: 1500, burst: 2 })

      expect(limiter.describe('slow.test').intervalMs).toBe(1500)
      for (let i = 0; i < 4; i += 1) await limiter.acquire('slow.test')
      for (let i = 0; i < 4; i += 1) await limiter.acquire('fast.test')

      expect(timers.sleeps).toEqual([1500, 1500])
    })

    it('recovers from a penalty no further than the host base interval', () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
      limiter.configureHost('slow.test', { intervalMs: 1500 })

      limiter.penalize('slow.test', 1_000)
      // 1500 -> 2400; floor = 1875 while fresh.
      expect(limiter.describe('slow.test').intervalMs).toBe(2400)
      timers.advance(30 * 60_000 + 1)
      for (let i = 0; i < 30 * 20; i += 1) limiter.noteSuccess('slow.test')

      expect(limiter.describe('slow.test').intervalMs).toBe(1500)
    })

    it('lets the quota capacity through, then releases at the refill rate', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
      limiter.configureHost('quota.test', {
        intervalMs: 1,
        burst: 100,
        quota: { capacity: 3, refillPerSecond: 0.5 },
      })

      for (let i = 0; i < 5; i += 1) await limiter.acquire('quota.test')

      expect(timers.sleeps).toEqual([2000, 2000])
    })

    it('waits for whichever of the interval and quota buckets is slower', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
      limiter.configureHost('quota.test', {
        intervalMs: 1000,
        burst: 1,
        quota: { capacity: 2, refillPerSecond: 0.25 },
      })

      for (let i = 0; i < 4; i += 1) await limiter.acquire('quota.test')

      // 2nd: interval 1000 vs quota 0; 3rd: interval 1000 vs quota 3000; 4th: interval 0 vs quota 4000.
      expect(timers.sleeps).toEqual([1000, 3000, 4000])
    })

    it('never releases more than capacity + refill x 300 in any five-minute window', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
      const quota = { capacity: 20, refillPerSecond: 0.25 }
      limiter.configureHost('quota.test', { intervalMs: 50, burst: 10, quota })

      const releases: number[] = []
      for (let i = 0; i < 400; i += 1) {
        // Idle gaps let the bucket refill to capacity now and then.
        if (i % 97 === 0) timers.advance(200_000)
        await limiter.acquire('quota.test')
        releases.push(timers.now())
      }

      const windowMs = 300_000
      const limit = quota.capacity + quota.refillPerSecond * 300
      let maxInWindow = 0
      for (let start = 0; start < releases.length; start += 1) {
        let count = 0
        for (let j = start; j < releases.length && releases[j] < releases[start] + windowMs; j += 1) count += 1
        maxInWindow = Math.max(maxInWindow, count)
      }
      expect(maxInWindow).toBeLessThanOrEqual(limit)
      // The bound is tight: a full bucket plus five minutes of refill is actually reached.
      expect(maxInWindow).toBeGreaterThanOrEqual(limit - 1)
    })

    it('empties the quota bucket on a real penalty and refills it at the slowed pace', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
      limiter.configureHost('quota.test', {
        intervalMs: 10,
        burst: 100,
        quota: { capacity: 10, refillPerSecond: 1 },
      })

      limiter.penalize('quota.test', 1_000)
      // The penalty stretched the interval 10ms -> 16ms, so the quota refills at 1/1.6 per second.
      expect(limiter.describe('quota.test').intervalMs).toBe(16)
      timers.advance(1_000)
      await limiter.acquire('quota.test')

      // 0.625 of a token came back during the 1s cooldown; the rest takes 600ms more.
      expect(timers.sleeps).toEqual([600])
    })

    it('keeps the background reserve for interactive requests', async () => {
      let clock = 0
      const sleeps: number[] = []
      let wake: () => void = () => {}
      const limiter = new HostRateLimiter({
        now: () => clock,
        sleep: (delayMs) => new Promise<void>((resolve) => {
          sleeps.push(delayMs)
          wake = () => {
            clock += delayMs
            resolve()
          }
        }),
      })
      limiter.configureHost('quota.test', {
        intervalMs: 1,
        burst: 100,
        quota: { capacity: 10, refillPerSecond: 0.5, backgroundReserve: 8 },
      })

      // Two background requests bring the bucket down to the reserve without waiting.
      await limiter.acquire('quota.test', { background: true })
      await limiter.acquire('quota.test', { background: true })
      expect(sleeps).toEqual([])
      expect(limiter.backgroundDelayMs('quota.test')).toBe(2000)

      // A third background request waits until the bucket is back above the reserve...
      let backgroundDone = false
      const background = limiter.acquire('quota.test', { background: true }).then(() => {
        backgroundDone = true
      })
      expect(sleeps).toEqual([2000])

      // ...while interactive requests still get the reserved tokens at once.
      for (let i = 0; i < 7; i += 1) await limiter.acquire('quota.test')
      expect(sleeps).toEqual([2000])
      expect(backgroundDone).toBe(false)

      wake()
      await background
      expect(backgroundDone).toBe(true)
    })

    it('treats background and interactive requests alike on a host without a quota', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ ratePerSecond: 2, burst: 2, now: timers.now, sleep: timers.sleep })

      for (let i = 0; i < 3; i += 1) await limiter.acquire('plain.test', { background: true })
      for (let i = 0; i < 2; i += 1) await limiter.acquire('plain.test')

      expect(timers.sleeps).toEqual([500, 500, 500])
      expect(limiter.backgroundDelayMs('plain.test')).toBe(0)
    })

    it('passes the background flag from the budget context to the limiter', async () => {
      const timers = fakeTimers()
      const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
      limiter.configureHost('example.test', {
        intervalMs: 1,
        burst: 100,
        quota: { capacity: 2, refillPerSecond: 1, backgroundReserve: 1 },
      })
      const requester = vi.fn(async () => makeResponse('<html>ok</html>'))
      const service = new SafeFetchService({ lookup: publicLookup, requester })
      const budget = { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 600_000 }

      await runWithFetchBudget(budget, async () => {
        await service.fetchText('https://example.test/a')
        await service.fetchText('https://example.test/b')
      }, { limiter, now: timers.now, background: true })

      // The first leaves exactly the reserve; the second waits for one more token.
      expect(timers.sleeps).toEqual([1000])
    })
  })

  it('cools a host down when a budgeted fetchText gets a 429, and fails the next request fast', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
    const requester = vi.fn(async () => makeResponse('<html>slow down</html>', {
      statusCode: 429,
      headers: { 'retry-after': '120' },
    }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const { result } = await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 600_000 },
      async () => {
        const first = await service.fetchText('https://example.test/a')
        const second = await service.fetchText('https://example.test/b').catch((error: unknown) => error)
        return { first, second }
      },
      { limiter, now: timers.now },
    )

    expect(result.first.statusCode).toBe(429)
    expect(result.second).toBeInstanceOf(HostCoolingDownError)
    expect(requester).toHaveBeenCalledTimes(1)
    expect(limiter.describe('example.test')).toEqual({ intervalMs: 800, cooldownRemainingMs: 120_000 })
  })

  it('cools a host down when a budgeted fetchBuffer gets an HTML 429 page', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
    const requester = vi.fn(async () => makeResponse('<html>slow down</html>', { statusCode: 429 }))
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    const attempt = runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 600_000 },
      () => service.fetchBuffer('https://example.test/file.zip', { contentTypes: ['application/zip'] }),
      { limiter, now: timers.now },
    )

    await expect(attempt).rejects.toBeInstanceOf(UnsupportedContentTypeError)
    expect(limiter.cooldownRemainingMs('example.test')).toBe(15_000)
  })

  it('counts budgeted successes toward recovery but not redirect hops or other errors', async () => {
    const timers = fakeTimers()
    const limiter = new HostRateLimiter({ now: timers.now, sleep: timers.sleep })
    const noteSuccess = vi.spyOn(limiter, 'noteSuccess')
    const penalize = vi.spyOn(limiter, 'penalize')
    const requester = vi.fn(async (url: URL) => {
      if (url.pathname === '/old') return makeResponse('', { statusCode: 302, headers: { location: '/new' } })
      if (url.pathname === '/missing') return makeResponse('<html>404</html>', { statusCode: 404 })
      return makeResponse('<html>ok</html>')
    })
    const service = new SafeFetchService({ lookup: publicLookup, requester })

    await runWithFetchBudget(
      { maxFetches: 10, maxBytes: 1_000_000, deadlineMs: 600_000 },
      async () => {
        await service.fetchText('https://example.test/old')
        await service.fetchText('https://example.test/missing')
      },
      { limiter, now: timers.now },
    )
    await service.fetchText('https://example.test/unbudgeted')

    expect(noteSuccess).toHaveBeenCalledTimes(1)
    expect(noteSuccess).toHaveBeenCalledWith('example.test')
    expect(penalize).not.toHaveBeenCalled()
  })
})

describe('parseRetryAfter', () => {
  it('reads delta seconds and HTTP dates, clamped to 1s..1h', () => {
    expect(parseRetryAfter('30')).toBe(30_000)
    expect(parseRetryAfter(['0'])).toBe(1_000)
    // Cloudflare's long-window block answers Retry-After: 600.
    expect(parseRetryAfter('600')).toBe(600_000)
    // ...and its hourly block answers Retry-After: 3600.
    expect(parseRetryAfter('3600')).toBe(3_600_000)
    expect(parseRetryAfter('86400')).toBe(3_600_000)
    expect(parseRetryAfter(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(50_000)
    expect(parseRetryAfter('soon')).toBeNull()
    expect(parseRetryAfter(undefined)).toBeNull()
  })
})
