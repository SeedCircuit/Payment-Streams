#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <credentials-env-file> <token-file>" >&2
  exit 2
fi

CREDENTIALS_FILE="$1"
TOKEN_FILE="$2"
STAMP_FILE="${TOKEN_FILE}.fetched-at"
MIN_REMAINING_SECONDS="${MIN_REMAINING_SECONDS:-3600}"
MIN_INTERVAL_SECONDS="${MIN_INTERVAL_SECONDS:-72000}"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

token_expiry() {
  python3 - "$1" <<'PY'
import base64, json, sys
try:
    token = open(sys.argv[1]).read().strip()
    payload = token.split('.')[1]
    payload += '=' * (-len(payload) % 4)
    print(int(json.loads(base64.urlsafe_b64decode(payload))['exp']))
except Exception:
    print(0)
PY
}

now=$(date +%s)

if [ -s "$TOKEN_FILE" ]; then
  exp=$(token_expiry "$TOKEN_FILE")
  if [ $((exp - now)) -gt "$MIN_REMAINING_SECONDS" ]; then
    exit 0
  fi
fi

if [ -s "$STAMP_FILE" ]; then
  last=$(cat "$STAMP_FILE")
  if [ $((now - last)) -lt "$MIN_INTERVAL_SECONDS" ]; then
    log "skip: last token request was $(( (now - last) / 60 )) minutes ago (minimum interval ${MIN_INTERVAL_SECONDS}s)"
    exit 1
  fi
fi

set -a
. "$CREDENTIALS_FILE"
set +a
: "${AUTH0_TOKEN_URL:?}" "${AUTH0_CLIENT_ID:?}" "${AUTH0_CLIENT_SECRET:?}" "${AUTH0_AUDIENCE:?}"

umask 077
echo "$now" > "$STAMP_FILE"
log "requesting a new token"

response=$(curl -sS --fail-with-body --max-time 30 -X POST "$AUTH0_TOKEN_URL" \
  --data-urlencode grant_type=client_credentials \
  --data-urlencode "client_id=$AUTH0_CLIENT_ID" \
  --data-urlencode "client_secret=$AUTH0_CLIENT_SECRET" \
  --data-urlencode "audience=$AUTH0_AUDIENCE") || {
  log "token request failed: $(echo "$response" | head -c 300)"
  exit 1
}

tmp=$(mktemp "${TOKEN_FILE}.XXXXXX")
echo "$response" | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])' > "$tmp" || {
  rm -f "$tmp"
  log "token response had no access_token"
  exit 1
}
chmod 600 "$tmp"
mv "$tmp" "$TOKEN_FILE"
log "token refreshed, expires $(date -u -d "@$(token_expiry "$TOKEN_FILE")" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)"
