import { describe, it, expect } from 'vitest'
import { buildApp } from '../app.js'

describe('GET /healthz', () => {
  it('returns 200 with status ok and no build when started without build info (tsx dev, tests)', async () => {
    const app = buildApp()
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok', build: null })
  })

  it('reports the commit the running process was built from, so a deploy without restart is visible', async () => {
    const app = buildApp(undefined, undefined, { build: '0123abc' })
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.json()).toEqual({ status: 'ok', build: '0123abc' })
  })
})
