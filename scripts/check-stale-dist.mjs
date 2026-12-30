#!/usr/bin/env node
// backend postbuild: tsc does not delete outputs whose source was removed or renamed, and a
// stale .js left in backend/dist can still be imported at runtime, hiding a missed import fix.
// Lists every dist .js without a matching .ts source and exits 1 so the deploy chain
// (npm run build && systemctl restart) stops before restarting on a stale tree.
//
//   node scripts/check-stale-dist.mjs [distDir] [repoRoot]
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(process.argv[3] ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
const distDir = resolve(process.argv[2] ?? join(repoRoot, 'backend', 'dist'))

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.name.endsWith('.js')) yield path
  }
}

if (!existsSync(distDir)) process.exit(0)
// backend/tsconfig.json has rootDir "..", so dist/<pkg>/src/x.js mirrors <repoRoot>/<pkg>/src/x.ts.
const stale = [...walk(distDir)]
  .map(path => relative(distDir, path))
  .filter(rel => !existsSync(join(repoRoot, rel.replace(/\.js$/, '.ts'))))

if (stale.length > 0) {
  console.error(`stale build output in ${distDir} (source removed or renamed):`)
  for (const rel of stale) console.error(`  ${rel}`)
  console.error(`move ${distDir} to ~/data/trash/ and build again`)
  process.exit(1)
}
