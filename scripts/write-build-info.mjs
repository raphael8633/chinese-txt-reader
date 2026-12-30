#!/usr/bin/env node
// backend postbuild: records the commit backend/dist was built from. The backend reads it at
// startup and reports it on /healthz; scripts/smoke-prod.sh compares the running value with this
// file to catch a build that was never followed by a restart.
//
//   node scripts/write-build-info.mjs [outFile] [repoRoot]
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(process.argv[3] ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
const outFile = resolve(process.argv[2] ?? join(repoRoot, 'backend', 'dist', 'build-info.json'))
const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim()

const head = git('rev-parse', 'HEAD')
const dirty = git('status', '--porcelain', '--untracked-files=no') !== ''
mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, `${JSON.stringify({ build: dirty ? `${head}-dirty` : head })}\n`)
