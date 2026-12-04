#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export EXECUTION_MODE="${EXECUTION_MODE:-engine}"
export DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}"
docker compose --profile engine up -d --build
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:3100/health >/dev/null 2>&1 \
    && curl -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
curl -fsS http://127.0.0.1:3100/health
echo
curl -fsS http://127.0.0.1:3100/ready
echo
curl -fsS -o /dev/null -w 'ui:%{http_code}\n' http://127.0.0.1:3100/ui
docker compose --profile engine ps
