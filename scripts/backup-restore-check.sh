#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
RESTORE_DB="${RESTORE_DB:-kasitek_agent_server_restore_check}"
DUMP_FILE="${DUMP_FILE:-/tmp/kasitek-agent-server-backup.sql}"

database_url() {
  python3 - "$DATABASE_URL" "$1" <<'PY'
import sys
from urllib.parse import urlparse, urlunparse
url, db = sys.argv[1], sys.argv[2]
u = urlparse(url)
print(urlunparse((u.scheme, u.netloc, f"/{db}", "", "", "")))
PY
}

BASE_URL="$(database_url postgres)"
RESTORE_URL="$(database_url "$RESTORE_DB")"

psql "$BASE_URL" -v ON_ERROR_STOP=1 -c "drop database if exists \"$RESTORE_DB\"" >/dev/null
psql "$BASE_URL" -v ON_ERROR_STOP=1 -c "create database \"$RESTORE_DB\"" >/dev/null
"${PG_DUMP:-pg_dump}" "$DATABASE_URL" --no-owner --no-acl >"$DUMP_FILE"
psql "$RESTORE_URL" -v ON_ERROR_STOP=1 <"$DUMP_FILE" >/dev/null
COUNT=$(psql "$RESTORE_URL" -tAc "select count(*) from information_schema.tables where table_schema = 'public';")
echo "backup_restore_ok tables=$COUNT dump=$DUMP_FILE"
