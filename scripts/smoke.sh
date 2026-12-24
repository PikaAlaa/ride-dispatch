#!/usr/bin/env bash
# Smoke test: one full ride through Client -> Server -> Redis/Database -> worker.
#
#   ./scripts/smoke.sh http://localhost:8080          # through the client (nginx)
#   ./scripts/smoke.sh http://localhost:3000 ""       # straight to the API
#
# Exits non-zero on the first failed check, so CI stops the deployment.
set -euo pipefail

BASE="${1:-http://localhost:8080}"
API="${2-/api}"
BASE="${BASE%/}"
PASS=0

say()  { printf '%s\n' "$*"; }
pass() { PASS=$((PASS + 1)); say "  ok   $*"; }
fail() { say "  FAIL $*"; exit 1; }

# http <method> <path> [json-body]  -> prints "<status> <body>"
http() {
  local method="$1" path="$2" body="${3-}"
  if [ -n "$body" ]; then
    curl -sS -m 10 -o /tmp/smoke.body -w '%{http_code}' -X "$method" \
      -H 'Content-Type: application/json' -d "$body" "$BASE$path"
  else
    curl -sS -m 10 -o /tmp/smoke.body -w '%{http_code}' -X "$method" "$BASE$path"
  fi
  printf ' '
  cat /tmp/smoke.body
}

field() { sed -n "s/.*\"$1\":\"\\([^\"]*\\)\".*/\\1/p" | head -n1; }

say "Smoke test against $BASE (api prefix: '${API}')"

if [ -n "$API" ]; then
  out=$(http GET /healthz)
  [ "${out%% *}" = "200" ] && pass "client is up (/healthz)" || fail "client /healthz -> $out"
  out=$(http GET /)
  case "$out" in 200*Dispatch26*) pass "rider page is served" ;; *) fail "rider page -> ${out%% *}" ;; esac
fi

# Wait up to 60 s for the API and its dependencies.
for i in $(seq 1 30); do
  out=$(http GET "$API/health" || true)
  case "$out" in 200*'"status":"ok"'*) break ;; esac
  [ "$i" = "30" ] && fail "api health -> $out"
  sleep 2
done
pass "api healthy (redis + database reachable)"

PICKUP='{"lng":31.2357,"lat":30.0444}'
DROPOFF='{"lng":31.33,"lat":30.0561}'
DRIVER="smoke-$$-$(date +%s)"

out=$(http POST "$API/drivers/$DRIVER/location" '{"lng":31.2360,"lat":30.0447}')
case "$out" in 200*available*) pass "driver location stored in Redis GEO index" ;; *) fail "driver update -> $out" ;; esac

out=$(http GET "$API/drivers/nearby?lng=31.2357&lat=30.0444&radius_km=1")
case "$out" in 200*"$DRIVER"*) pass "geo search finds the nearby driver" ;; *) fail "nearby -> $out" ;; esac

out=$(http POST "$API/rides/estimate" "{\"pickup\":$PICKUP,\"dropoff\":$DROPOFF}")
case "$out" in 200*fare_egp*surge*) pass "fare estimate with surge returned" ;; *) fail "estimate -> $out" ;; esac

out=$(http POST "$API/rides/request" \
  "{\"rider_id\":\"smoke-rider\",\"rider_phone\":\"+201001234567\",\"pickup\":$PICKUP,\"dropoff\":$DROPOFF}")
case "$out" in 201*) ;; *) fail "ride request -> $out" ;; esac
TRIP=$(printf '%s' "$out" | field id)
[ -n "$TRIP" ] || fail "no trip id in: $out"
pass "ride assigned (trip $TRIP)"
case "$out" in *'+201001234567'*) fail "raw phone number leaked in response" ;; *) pass "rider phone is masked" ;; esac

out=$(http POST "$API/rides/not-a-uuid/complete")
[ "${out%% *}" = "400" ] && pass "bad input rejected (400)" || fail "bad id -> $out"

out=$(http POST "$API/rides/$TRIP/complete")
case "$out" in 202*queued*) pass "trip completed, payment queued (202)" ;; *) fail "complete -> $out" ;; esac

for i in $(seq 1 30); do
  out=$(http GET "$API/rides/$TRIP/receipt")
  case "$out" in 200*RCP-*) break ;; esac
  [ "$i" = "30" ] && fail "receipt never arrived (is the worker running?) -> $out"
  sleep 1
done
pass "worker billed the trip and wrote the receipt"
case "$out" in *ML-KEM-768*) say "  info receipt was decrypted with ML-KEM-768" ;; *) say "  info receipt encryption is off" ;; esac

out=$(http GET "$API/admin/stats")
case "$out" in 200*map_api*) pass "ops stats available" ;; 302*|401*|403*) pass "ops stats protected at the edge (${out%% *})" ;; *) fail "admin stats -> $out" ;; esac

say "All $PASS checks passed."
