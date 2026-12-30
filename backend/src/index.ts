import { buildApp } from './app.js'
import { initDb } from './db.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The backend directory, whether this runs from src/ (tsx) or compiled to
// dist/backend/src/ (tsc's rootDir is the repo root, to take in shared/).
const compiled = import.meta.url.includes('/dist/backend/src/')
const backendDir = fileURLToPath(new URL(compiled ? '../../../' : '../', import.meta.url))
const dataDir = process.env.RAPH_READER_DATA_DIR ?? join(backendDir, 'data')
const uploadsDir = process.env.RAPH_READER_UPLOADS_DIR ?? join(backendDir, 'uploads')
const dbPath = process.env.RAPH_READER_DB_PATH ?? join(dataDir, 'raph-reader.db')

const { mkdirSync, readFileSync } = await import('node:fs')
mkdirSync(dataDir, { recursive: true })
mkdirSync(dirname(dbPath), { recursive: true })
mkdirSync(uploadsDir, { recursive: true })

const db = initDb(dbPath)

// Written by scripts/write-build-info.mjs on `npm run build`; absent under tsx and the e2e scratch build.
function readBuild(): string | null {
  if (!compiled) return null
  try {
    return (JSON.parse(readFileSync(join(backendDir, 'dist', 'build-info.json'), 'utf8')) as { build?: string }).build ?? null
  } catch {
    return null
  }
}

const app = buildApp(db, uploadsDir, { staticDir: process.env.RAPH_READER_STATIC_DIR, build: readBuild() })
const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? '3005')

await app.listen({ port, host })
console.log(`Backend listening on ${host}:${port}`)
