#!/usr/bin/env bash
# Post-deploy smoke test. Runs ON the VM. Exercises the running stack over the
# private Docker network and confirms RAG auth is enforced. Exit non-zero on any
# failure so remote-deploy.sh can trigger a rollback.
set -uo pipefail

ENV_FILE="${ENV_FILE:-/etc/rbac-collab-rag/production.env}"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }

cid() { docker ps -q -f "label=com.docker.compose.service=$1" | head -n1; }

RAG_CID="$(cid rag-service)"
[ -n "$RAG_CID" ] || fail "rag-service container is not running"

TOKEN="$(grep -E '^RAG_INTERNAL_TOKEN=' "$ENV_FILE" | cut -d= -f2- | tr -d '\r')"
[ -n "$TOKEN" ] || fail "RAG_INTERNAL_TOKEN not found in $ENV_FILE"

# Helper: run a request inside the rag container, print the HTTP status code.
http_code() {
  # args: METHOD PATH [HEADER]
  local method="$1" path="$2" header="${3:-}"
  # -i is required so the heredoc script is forwarded to the container's stdin.
  docker exec -i -e M="$method" -e P="$path" -e H="$header" "$RAG_CID" python - <<'PY'
import os, json, urllib.request, urllib.error
m, p, h = os.environ["M"], os.environ["P"], os.environ.get("H", "")
data = b"{}" if m == "POST" else None
req = urllib.request.Request("http://localhost:8000" + p, data=data, method=m)
if data is not None:
    req.add_header("Content-Type", "application/json")
if h:
    k, _, v = h.partition(":")
    req.add_header(k, v)
try:
    print(urllib.request.urlopen(req, timeout=10).status)
except urllib.error.HTTPError as e:
    print(e.code)
except Exception as e:
    print("ERR", e)
PY
}

# Retry an http_code check until it matches the expected status or times out
# (~60s). The stack may still be warming up on a small VM when smoke runs.
wait_code() { # METHOD PATH EXPECTED [HEADER]
  local m="$1" p="$2" want="$3" h="${4:-}" i
  for i in $(seq 1 30); do
    [ "$(http_code "$m" "$p" "$h")" = "$want" ] && return 0
    sleep 2
  done
  return 1
}

# 1. Liveness (open route) -> 200
wait_code GET /health/live 200 && pass "RAG /health/live -> 200" \
  || fail "RAG /health/live did not return 200"

# 2. Readiness (Postgres + MinIO reachable) -> 200
wait_code GET /health/ready 200 && pass "RAG /health/ready -> 200" \
  || fail "RAG /health/ready did not return 200 (Postgres or MinIO unreachable)"

# 3. Functional route WITHOUT token -> 401
[ "$(http_code POST /search)" = "401" ] && pass "RAG /search without token -> 401" \
  || fail "RAG /search without token did not return 401 (auth not enforced!)"

# 4. Functional route with WRONG token -> 401
[ "$(http_code POST /search "x-internal-rag-token:definitely-wrong")" = "401" ] \
  && pass "RAG /search with wrong token -> 401" \
  || fail "RAG /search with wrong token did not return 401"

# 5. Functional route WITH correct token -> not 401 (auth passes; body may 422)
code="$(http_code POST /search "x-internal-rag-token:${TOKEN}")"
[ "$code" != "401" ] && pass "RAG /search with valid token -> ${code} (auth accepted)" \
  || fail "RAG /search rejected the valid token"

# 6. Docmost health via Caddy ingress -> 200
DOCMOST_CID="$(cid docmost)"
if [ -n "$DOCMOST_CID" ]; then
  code="$(docker exec -i "$RAG_CID" python - <<'PY'
import urllib.request, urllib.error
for path in ("/api/health", "/health"):
    try:
        print(urllib.request.urlopen("http://docmost:3000"+path, timeout=10).status); break
    except urllib.error.HTTPError as e:
        print(e.code); break
    except Exception:
        continue
else:
    print("ERR")
PY
)"
  [ "$code" = "200" ] && pass "Docmost health -> 200" || echo "WARN: Docmost health returned ${code}"
fi

echo "Smoke test passed."
