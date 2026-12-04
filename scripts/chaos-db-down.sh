#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

export DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}"
BASE_URL="${BASE_URL:-http://127.0.0.1:3100}"

if ! docker compose ps --status running --services | grep -qx postgres; then
  echo "postgres is not running; start the compose stack first" >&2
  exit 1
fi

restore() {
  docker compose start postgres >/dev/null 2>&1 || true
}
trap restore EXIT

docker compose stop postgres >/dev/null
sleep 2

health="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/health" || true)"
ready_down="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/ready" || true)"
[ "$health" = "200" ] || { echo "health expected 200, got $health"; exit 1; }
[ "$ready_down" = "500" ] || { echo "ready expected 500, got $ready_down"; exit 1; }

restore
ready_up=""
for _ in $(seq 1 30); do
  ready_up="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/ready" || true)"
  [ "$ready_up" = "200" ] && break
  sleep 1
done
[ "$ready_up" = "200" ] || { echo "ready did not recover, got $ready_up"; exit 1; }

echo "chaos_db_down_ok health=$health ready_down=$ready_down ready_up=$ready_up"
