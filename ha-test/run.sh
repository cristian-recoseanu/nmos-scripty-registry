#!/usr/bin/env bash
# Builds the two-registry stack, runs the multi-instance test, and always tears the stack down.
# On failure the registry logs are printed. Usage: ha-test/run.sh   (or: npm run test:ha)
set -uo pipefail
cd "$(dirname "$0")/.."
F=docker-compose-ha-test.yml
trap 'docker compose -f $F down -v >/dev/null 2>&1' EXIT

docker compose -f $F up -d --build --wait || { docker compose -f $F logs --tail 80; exit 1; }
if ! node ha-test/ha-test.mjs; then
  echo; echo "---- registry logs ----"
  docker compose -f $F logs --no-color --tail 120 registry-1 registry-2 nginx
  exit 1
fi
