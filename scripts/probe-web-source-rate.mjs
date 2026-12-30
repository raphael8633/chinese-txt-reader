#!/usr/bin/env node
// Measure a source host's rate limit the way the backend fetches it (same UA and
// accept header as SafeFetchService), to fill in that site's `pacing`.
//
// Usage:
//   node scripts/probe-web-source-rate.mjs <urls.txt> <phases>
//
// <urls.txt>  one chapter URL per line (distinct URLs; the list wraps around)
// <phases>    comma-separated <intervalMs>x<count>, e.g. "1000x60,500x60"
//
// Each phase sends sequential GETs at the given spacing and stops at the first
// non-200, printing the rate-limit headers (Retry-After, cf-mitigated) and the
// body head. After a limited phase it waits Retry-After (20s when absent, 320s
// max) before the next one. To find a long-window quota, run one slow phase for
// longer than the suspected window (e.g. "3500x180") after the host has been
// left alone for that long. Check nobody is downloading from the host first:
// probes and downloads share one egress IP.
import https from 'node:https'
import { readFileSync } from 'node:fs'

const urls = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean)
const phases = process.argv[3].split(',').map((p) => {
  const [interval, count] = p.split('x').map(Number)
  return { interval, count }
})
const HEADERS = {
  'user-agent': 'raph-reader-network-import/0.1',
  accept: 'text/html, text/plain, application/xhtml+xml;q=0.9, application/octet-stream;q=0.8, application/x-rar-compressed;q=0.8, */*;q=0.5',
}
// Same as SafeFetchService's httpsAgent: a resumed TLS session draws a Cloudflare challenge on some hosts.
const AGENT = new https.Agent({ keepAlive: true, maxCachedSessions: 0 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6)

function fetchOnce(url) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const req = https.request(url, { method: 'GET', timeout: 8000, headers: HEADERS, agent: AGENT }, (res) => {
      let size = 0
      let head = ''
      res.on('data', (c) => { size += c.length; if (head.length < 400) head += c.toString('utf8') })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, size, ms: Date.now() - started, head }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

let cursor = 0
for (const [pi, phase] of phases.entries()) {
  console.log(`[${stamp()}s] phase ${pi + 1}/${phases.length}: interval=${phase.interval}ms count=${phase.count}`)
  let ok = 0
  let limited = null
  for (let i = 0; i < phase.count; i += 1) {
    const started = Date.now()
    const url = urls[cursor++ % urls.length]
    let r
    try { r = await fetchOnce(url) } catch (e) { console.log(`[${stamp()}s] ${i + 1}/${phase.count} ERROR ${e.message}`); break }
    if (r.status === 200) {
      ok += 1
      if ((i + 1) % 10 === 0 || i === 0) console.log(`[${stamp()}s] ${i + 1}/${phase.count} 200 ${r.size}B ${r.ms}ms`)
    } else {
      limited = r
      const h = r.headers
      console.log(`[${stamp()}s] ${i + 1}/${phase.count} STATUS ${r.status} after ${ok} ok; retry-after=${h['retry-after']} server=${h.server} cf-mitigated=${h['cf-mitigated']} cf-ray=${h['cf-ray']}`)
      console.log('   headers: ' + JSON.stringify(Object.fromEntries(Object.entries(h).filter(([k]) => /retry|rate|limit|cf-|server|cache|content-type/i.test(k)))))
      console.log('   body head: ' + r.head.replace(/\s+/g, ' ').slice(0, 200))
      break
    }
    const wait = phase.interval - (Date.now() - started)
    if (wait > 0) await sleep(wait)
  }
  console.log(`[${stamp()}s] phase ${pi + 1} result: ok=${ok}/${phase.count} limited=${limited ? limited.status : 'no'}`)
  if (limited) {
    const ra = Number(limited.headers['retry-after'])
    const waitS = Math.min(320, Number.isFinite(ra) && ra > 0 ? ra + 2 : 20)
    console.log(`[${stamp()}s] cooling ${waitS}s before next phase`)
    await sleep(waitS * 1000)
  } else if (pi < phases.length - 1) {
    await sleep(20_000)
  }
}
console.log(`[${stamp()}s] done`)
