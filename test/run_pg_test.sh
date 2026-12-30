#!/usr/bin/env bash
# Run test/writer_privileges.pg.test.js against a throwaway PostgreSQL 16.
# The server has no volume and no published port, and sits with the test on an
# --internal network of its own, so neither can reach pg_db. Both are removed
# at exit.
set -euo pipefail
cd "$(dirname "$0")/.."
NAME="hhm_rpp_ge_pgtest_$$"
IMAGE="hhm_rpp:${IMAGE_TAG:-$(id -un)}"
PW="throwaway"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker network rm "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create --internal "$NAME" >/dev/null
docker run -d --rm --name "$NAME" --network "$NAME" --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=pgtest_throwaway \
  postgres:16 -c shared_preload_libraries=pg_stat_statements >/dev/null
# Over TCP: the image's init phase listens on the socket only.
for _ in $(seq 60); do
  docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U postgres && break
  sleep 1
done
docker run --rm --network "$NAME" -e RUN_USER="$(id -un)" -e TEST_PG_HOST="$NAME" -e TEST_PG_PASSWORD="$PW" \
  -v "$PWD":/workspace:ro -w /workspace "$IMAGE" node --test test/writer_privileges.pg.test.js
