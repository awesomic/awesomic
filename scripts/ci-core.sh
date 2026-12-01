#!/usr/bin/env bash
# Core CI in one command: the same checks on the private tree and on the open-source export
# (the editions guide). Runs from its own repo root, runs every step, reports every failure and
# exits 1 if any failed. Expects installed dependencies (`bun install --frozen-lockfile`).
#
#   bash scripts/ci-core.sh
#
# Sequential on purpose: the CI instances are ~3.5 GB and the UI build alone peaks ~3.4 GB (3 GB V8 heap cap, same as lint.yml).
# The governed database suites (worker-engine/scripts/ci-test-suites.ts, as the export filtered it)
# run against a throwaway PostgreSQL 16 cluster (+ Redis when present) this script starts in a temp
# dir and removes on exit. Tool locations: PG_BIN (default /usr/lib/postgresql/16/bin, pgvector
# installed) and REDIS_SERVER (default redis-server on PATH).
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
unset DATABASE_URL REDIS_URL # only the throwaway cluster below, never an inherited database
pg_bin="${PG_BIN:-/usr/lib/postgresql/16/bin}"
redis_server="${REDIS_SERVER:-redis-server}"
work="$(mktemp -d "${TMPDIR:-/tmp}/ci-core.XXXX")"
failed=()
started=$SECONDS

cleanup() {
  if [ -f "$work/pg/PG_VERSION" ]; then "$pg_bin/pg_ctl" -D "$work/pg" -m immediate -w stop >/dev/null 2>&1 || true; fi
  if [ -f "$work/redis.pid" ]; then kill "$(cat "$work/redis.pid")" 2>/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT

step() {
  local name="$1" rc=0 at=$SECONDS
  shift
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::group::$name"; else echo "== $name"; fi
  "$@" || rc=$?
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::endgroup::"; fi
  echo "-- $name: $([ "$rc" -eq 0 ] && echo ok || echo "FAILED (exit $rc)") in $((SECONDS - at))s"
  [ "$rc" -eq 0 ] || failed+=("$name")
  return 0
}

free_port() {
  bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)'
}

start_services() {
  local port
  port="$(free_port)" || return 1
  "$pg_bin/initdb" -D "$work/pg" --auth=trust --encoding=UTF8 --username=worker >/dev/null || return 1
  "$pg_bin/pg_ctl" -D "$work/pg" -l "$work/pg.log" -o "-p $port -h 127.0.0.1 -c unix_socket_directories=" -w start >/dev/null ||
    { tail -20 "$work/pg.log"; return 1; }
  "$pg_bin/createdb" -h 127.0.0.1 -p "$port" -U worker worker_engine || return 1
  "$pg_bin/psql" -q -h 127.0.0.1 -p "$port" -U worker -d worker_engine -c 'CREATE EXTENSION IF NOT EXISTS vector' || return 1
  export DATABASE_URL="postgresql://worker@127.0.0.1:$port/worker_engine"
  if command -v "$redis_server" >/dev/null 2>&1; then
    port="$(free_port)" || return 1
    "$redis_server" --bind 127.0.0.1 --port "$port" --dir "$work" --save "" --appendonly no \
      --pidfile "$work/redis.pid" --logfile "$work/redis.log" --daemonize yes || return 1
    export REDIS_URL="redis://127.0.0.1:$port/14"
  else
    echo "redis-server not found: suites that need Redis will fail"
  fi
}

# One governed suite: resolve its files, run them, then demand the run accounted for every file.
db_suite() {
  local id="$1"
  local rc=0
  cd "$root/worker-engine"
  bun scripts/ci-test-suites.ts "$id" >"$work/$id.paths" || return 1
  # shellcheck disable=SC2046 # resolved worker-relative paths without whitespace
  REQUIRE_DB=1 SOMIC_SECRET_ENC_KEY=0000000000000000000000000000000000000000000000000000000000000000 \
    bun test --timeout 30000 $(cat "$work/$id.paths") 2>&1 | tee "$work/$id.log" || rc=$?
  bun scripts/assert-suite-executed.ts "$work/$id.log" "$id" || rc=1
  cd "$root"
  return "$rc"
}

step "worker tsc" bash -c "cd worker-engine && NODE_OPTIONS=--max-old-space-size=3584 bunx tsc --noEmit"
step "ui build (tsc -b + vite)" bash -c "cd ui && NODE_OPTIONS=--max-old-space-size=3072 bun run build"
step "biome" bunx biome check .
step "design system" bash scripts/check-design-system.sh
step "migration collisions" bash scripts/check-migration-collisions.sh
step "knip" bunx knip --no-progress --reporter compact
step "worker unit tests" bash scripts/ci-unit-tests.sh worker
step "ui unit tests" bash scripts/ci-unit-tests.sh ui

step "start PostgreSQL" start_services
if [ -n "${DATABASE_URL:-}" ]; then
  mapfile -t suites < <(cd worker-engine && bun -e \
    'import { CI_TEST_SUITES } from "./scripts/ci-test-suites.ts"; for (const s of CI_TEST_SUITES) console.log(s.id)')
  echo "governed database suites: ${#suites[@]}"
  for id in "${suites[@]}"; do step "db suite $id" db_suite "$id"; done
fi

echo "ci-core: $((SECONDS - started))s, ${#failed[@]} failed step(s)${failed[*]:+: ${failed[*]}}"
[ "${#failed[@]}" -eq 0 ]
