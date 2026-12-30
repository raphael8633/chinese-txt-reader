import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scripts = resolve(fileURLToPath(new URL('../../../scripts/', import.meta.url)))

function touch(path: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '')
}

describe('scripts/check-stale-dist.mjs (backend postbuild)', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'stale-dist-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const run = () => spawnSync(process.execPath, [join(scripts, 'check-stale-dist.mjs'), join(root, 'dist'), root], { encoding: 'utf8' })

  it('passes when every dist .js has its .ts source, in backend/ and shared/', () => {
    touch(join(root, 'backend/src/routes/books.ts'))
    touch(join(root, 'shared/src/textParsing.ts'))
    touch(join(root, 'dist/backend/src/routes/books.js'))
    touch(join(root, 'dist/backend/src/routes/books.d.ts'))
    touch(join(root, 'dist/shared/src/textParsing.js'))
    expect(run().status).toBe(0)
  })

  it('fails and lists a .js whose source was removed, so build && restart stops', () => {
    touch(join(root, 'backend/src/app.ts'))
    touch(join(root, 'dist/backend/src/app.js'))
    touch(join(root, 'dist/backend/src/services/oldProvider.js'))
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('backend/src/services/oldProvider.js')
    expect(result.stderr).not.toContain('app.js')
  })
})

describe('scripts/write-build-info.mjs (backend postbuild)', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'build-info-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()

  it('writes the HEAD commit, marked -dirty when tracked files differ from it', () => {
    git('init', '-q')
    writeFileSync(join(root, 'a.txt'), 'one')
    git('add', 'a.txt')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one')
    const head = git('rev-parse', 'HEAD')
    const out = join(root, 'dist', 'build-info.json')

    execFileSync(process.execPath, [join(scripts, 'write-build-info.mjs'), out, root])
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ build: head })

    writeFileSync(join(root, 'a.txt'), 'two')
    execFileSync(process.execPath, [join(scripts, 'write-build-info.mjs'), out, root])
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ build: `${head}-dirty` })
  })
})
