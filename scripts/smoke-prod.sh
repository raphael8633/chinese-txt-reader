#!/usr/bin/env bash
# Read-only production smoke: anonymous GET/HEAD only, no auth, no writes.
#
#   scripts/smoke-prod.sh <public reader URL ending in /reader/>
#
# The public URL is an argument because this script ships in the public repo.
# Local checks hit the backend on this host (READER_LOCAL_URL, default 127.0.0.1:3005)
# because /reader/healthz and SPA routes sit behind auth on the public side.
set -euo pipefail

PUBLIC="${1:-${READER_PUBLIC_URL:-}}"
LOCAL="${READER_LOCAL_URL:-http://127.0.0.1:3005}"
if [ -z "$PUBLIC" ]; then
  echo "usage: $0 <public reader URL, e.g. https://host/reader/>" >&2
  exit 2
fi
PUBLIC="${PUBLIC%/}/"

fail() { echo "FAIL $1" >&2; exit 1; }
ok() { echo "ok   $1"; }

# probe <url> → "<status>|<content-type>|<redirect-url>"; HEAD when $2 = head
probe() {
  local method=()
  [ "${2:-}" = head ] && method=(-I)
  curl -s -o /dev/null -m 15 "${method[@]}" -w '%{http_code}|%{content_type}|%{redirect_url}' "$1" || true
}

expect() { # name url want_status want_type_prefix [head]
  local name=$1 url=$2 want=$3 type=$4 out status ctype
  out=$(probe "$url" "${5:-}")
  IFS='|' read -r status ctype _ <<<"$out"
  [ "$status" = "$want" ] || fail "$name: $url → $status (want $want)"
  case "$ctype" in "$type"*) ;; *) fail "$name: $url → content-type $ctype (want $type*)" ;; esac
  ok "$name: $status $ctype"
}

# Local backend (serves API and frontend/dist).
body=$(curl -s -m 10 "$LOCAL/healthz" || true)
case "$body" in '{"status":"ok"'*) ;; *) fail "local healthz: $LOCAL/healthz → ${body:-no response}" ;; esac
ok "local healthz: $body"
# backend/dist/build-info.json is written on every backend build; the running process reports the
# one it started with. A mismatch means the build was never followed by a restart.
info="$(dirname "$0")/../backend/dist/build-info.json"
if [ -f "$info" ]; then
  running=$(sed -nE 's/.*"build":"([^"]*)".*/\1/p' <<<"$body")
  built=$(sed -nE 's/.*"build":"([^"]*)".*/\1/p' "$info")
  [ "$running" = "$built" ] || fail "local backend runs build ${running:-unknown}, backend/dist is ${built:-unknown}: restart the backend"
  ok "local backend runs the current build: $built"
fi
expect "local SPA fallback" "$LOCAL/books/smoke-nonexistent" 200 text/html
expect "local missing asset is 404 (not HTML)" "$LOCAL/assets/smoke-nonexistent.js" 404 application/json

# Gateway config: the auth-gated routes cannot be checked anonymously. The checker is
# host-specific and left out of the public repo, so this step runs only where it exists.
gateway_check="$(dirname "$0")/test-reader-api-compression.sh"
if [ -f "$gateway_check" ] && command -v caddy >/dev/null; then
  out=$(bash "$gateway_check" 2>&1) || fail "gateway config: $out"
  ok "gateway config: $out"
fi

# Public, anonymous.
out=$(probe "$PUBLIC" head)
IFS='|' read -r status _ location <<<"$out"
[ "$status" = 302 ] || fail "anonymous ${PUBLIC} → $status (want 302 to auth)"
case "$location" in *"/auth/?rd="*) ;; *) fail "anonymous ${PUBLIC} redirects to $location (want /auth/?rd=…)" ;; esac
ok "anonymous app → 302 $location"
expect "public index.html" "${PUBLIC}index.html" 200 text/html
expect "public manifest" "${PUBLIC}manifest.webmanifest" 200 application/manifest+json
expect "public service worker" "${PUBLIC}sw.js" 200 application/javascript

# The JS entry referenced by the public index.html must be served: catches a half-deployed build.
asset=$(curl -s -m 15 "${PUBLIC}index.html" | grep -oE 'assets/index-[^"]+\.js' | head -n1 || true)
[ -n "$asset" ] || fail "public index.html references no assets/index-*.js"
expect "public entry asset" "${PUBLIC}${asset}" 200 application/javascript
# The gateway compresses Reader responses (web chapter manifests are large); the public asset
# handle shares the encode setting with the auth-gated API.
encoding=$(curl -s -o /dev/null -m 15 -H 'Accept-Encoding: zstd, gzip' -w '%header{content-encoding}' "${PUBLIC}${asset}" || true)
case "$encoding" in zstd|gzip) ok "public entry asset is compressed: $encoding" ;; *) fail "public entry asset not compressed (content-encoding: ${encoding:-none})" ;; esac

echo "all checks passed"
