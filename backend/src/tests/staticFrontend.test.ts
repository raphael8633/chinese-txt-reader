import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'

const INDEX = '<!doctype html><title>reader</title>'

function makeDist(): string {
  const root = mkdtempSync(join(tmpdir(), 'raph-reader-dist-'))
  const dist = join(root, 'dist')
  mkdirSync(join(dist, 'assets'), { recursive: true })
  writeFileSync(join(dist, 'index.html'), INDEX)
  writeFileSync(join(dist, 'sw.js'), 'self.sw=1')
  writeFileSync(join(dist, 'manifest.webmanifest'), '{"name":"Raph Reader"}')
  writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'console.log(1)')
  writeFileSync(join(root, 'secret.txt'), 'outside dist')
  return dist
}

describe('frontend static serving (staticDir)', () => {
  let dist: string
  let app: FastifyInstance
  let originalEnv: string | undefined

  beforeEach(async () => {
    originalEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    dist = makeDist()
    app = buildApp(undefined, undefined, { staticDir: dist })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    process.env.NODE_ENV = originalEnv
    rmSync(join(dist, '..'), { recursive: true, force: true })
  })

  it('serves index.html at / with no-cache', async () => {
    const res = await app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/^text\/html/)
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.body).toBe(INDEX)
  })

  it('falls back to index.html for deep SPA routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/books/abc?x=1' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/^text\/html/)
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.body).toBe(INDEX)
  })

  it('serves hashed assets as JavaScript with no-cache', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/javascript/)
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.body).toBe('console.log(1)')
  })

  it('returns 404 (not index.html) for a missing asset, so the service worker never precaches HTML as JS', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/missing-zzz.js' })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).not.toMatch(/text\/html/)
  })

  it('serves the web manifest as application/manifest+json', async () => {
    const res = await app.inject({ method: 'GET', url: '/manifest.webmanifest' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/^application\/manifest\+json/)
  })

  it('serves sw.js with no-cache so PWA updates are picked up', async () => {
    const res = await app.inject({ method: 'GET', url: '/sw.js' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-cache')
  })

  it('keeps unknown /api routes as JSON 404 instead of the SPA shell', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/does-not-exist' })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toMatch(/application\/json/)
  })

  it('does not shadow API routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/me', headers: { 'remote-user': 'alice' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ userId: 'alice' })
  })

  it('does not fall back to index.html for non-GET requests', async () => {
    const res = await app.inject({ method: 'POST', url: '/books/abc' })
    expect(res.statusCode).toBe(404)
  })

  it('never serves files outside the dist directory', async () => {
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.body).not.toContain('outside dist')
    }
  })

  it('picks up a rebuilt index.html without restarting', async () => {
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>v2</title>')
    const res = await app.inject({ method: 'GET', url: '/books/abc' })
    expect(res.body).toContain('v2')
  })
})

describe('without staticDir', () => {
  it('does not serve a frontend (API-only process, unchanged behaviour)', async () => {
    const app = buildApp()
    const res = await app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    await app.close()
  })
})
