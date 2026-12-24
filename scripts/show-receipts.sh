#!/bin/bash
# Bonus evidence: what the database really stores for the newest receipts.
# Read only. Runs on the database instance:
#   bash deploy/ssm-run.sh database scripts/show-receipts.sh
set -euo pipefail
docker exec ride-db psql -U ride -d ride -c "
  SELECT receipt_no,
         to_char(created_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD HH24:MI') AS cairo_time,
         coalesce(body->>'alg', 'none') AS encryption,
         left(coalesce(body->>'data', body::text), 48) AS stored_text
    FROM receipts ORDER BY id DESC LIMIT 3;"
