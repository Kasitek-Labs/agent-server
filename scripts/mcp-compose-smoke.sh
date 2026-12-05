#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

export DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}"
compose=(docker compose -f docker-compose.yml -f docker-compose.mcp-smoke.yml)

cleanup() {
  "${compose[@]}" stop mcp-mock >/dev/null 2>&1 || true
  "${compose[@]}" rm -f mcp-mock >/dev/null 2>&1 || true
  docker compose up -d --no-deps api worker >/dev/null 2>&1 || true
}
trap cleanup EXIT

"${compose[@]}" up -d --build api worker mcp-mock

ready=0
for _ in $(seq 1 45); do
  if curl -fsS http://127.0.0.1:3100/health >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "API did not become healthy" >&2
  docker compose logs --tail=80 api >&2 || true
  exit 1
fi

"${compose[@]}" exec -T api node scripts/mcp-smoke.mjs
