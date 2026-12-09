// Shared by the backend fetch guard and scripts/probe-web-source.mjs (Node
// imports this file directly via type stripping), so keep it dependency-free
// and limited to erasable TypeScript syntax.
//
// challenge: Cloudflare is asking the client to solve a JS/turnstile check.
//   Probabilistic — a retry may pass, and a browser can be used for a manual probe.
// block: Cloudflare refused the client outright (block page: IP reputation or
//   WAF rule). Retrying from the same host does not help.

export type CloudflareKind = 'challenge' | 'block'

export interface CloudflareResponseLike {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  text: string
}

// Challenge and block pages put their markers near the top; the window only
// bounds the cost of scanning a large non-Cloudflare error body.
const SCAN_WINDOW = 32 * 1024

const CHALLENGE_BODY_PATTERNS: RegExp[] = [
  /\bctype\s*:\s*['"](?:non-interactive|managed|interactive)['"]/i,
  /challenges\.cloudflare\.com\/turnstile\//i,
  /window\._cf_chl_opt\b/i,
  /<title>\s*just a moment\.\.\.\s*<\/title>/i,
]

const BLOCK_BODY_PATTERNS: RegExp[] = [
  /<title>\s*attention required!?\s*\|\s*cloudflare\s*<\/title>/i,
  /\bid=["']cf-error-details["']/i,
]

export function classifyCloudflare(response: CloudflareResponseLike): CloudflareKind | null {
  if (response.statusCode < 400) return null

  const mitigated = firstHeader(response.headers['cf-mitigated'])?.trim().toLowerCase()
  if (mitigated === 'challenge') return 'challenge'

  const body = response.text.slice(0, SCAN_WINDOW)
  if (CHALLENGE_BODY_PATTERNS.some((pattern) => pattern.test(body))) return 'challenge'
  if (BLOCK_BODY_PATTERNS.some((pattern) => pattern.test(body))) return 'block'

  // Any other cf-mitigated value, or a Cloudflare-served 403 with no challenge
  // evidence, gives nothing a retry could pass: report it as a block.
  if (mitigated) return 'block'
  const server = firstHeader(response.headers.server)?.trim().toLowerCase()
  if (response.statusCode === 403 && server === 'cloudflare') return 'block'
  return null
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}
