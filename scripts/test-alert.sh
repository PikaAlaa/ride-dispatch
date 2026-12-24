#!/bin/bash
# Bonus test: a short simulated map outage, so the Lambda alert email is sent.
# The map is always switched back on at the end. For admins, from the repo root:
#   bash deploy/ssm-run.sh client scripts/test-alert.sh
set -euo pipefail
API="http://127.0.0.1/api"
post() { curl -sS -m 10 -X POST -H 'Content-Type: application/json' -d "$2" "$API$1"; }
restore() { echo "map restored: $(post /admin/chaos/maps '{"fail":false}')"; }
trap restore EXIT

echo "outage on:    $(post /admin/chaos/maps '{"fail":true}')"
for i in 1 2 3 4; do
  out=$(post /rides/estimate '{"pickup":{"lng":31.2357,"lat":30.0444},"dropoff":{"lng":31.33,"lat":30.0561}}')
  echo "estimate $i:   $(grep -o '"fare_egp":[0-9]*' <<< "$out")  $(grep -o '"route_source":"[^"]*"' <<< "$out")"
done
