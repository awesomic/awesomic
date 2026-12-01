#!/usr/bin/env bash
#
# dev-infra.sh - start local services needed by the Awesomic Studio dev workspace.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

source "${REPO_ROOT}/scripts/script-utils.sh"

warn() {
  printf "  !! %s\n" "$*" >&2
}

if ! command -v docker >/dev/null 2>&1; then
  warn "docker not found; cannot start local infra"
  exit 1
fi

if ! run_with_timeout "${DOCKER_INFO_TIMEOUT_SECONDS:-15}" docker info >/dev/null 2>&1; then
  warn "docker daemon unavailable or timed out; start/restart Docker Desktop and try again"
  exit 1
fi

# Container creation alone does not mean Postgres/Redis can serve the migrations
# chained by dev:infra:seed. Use their existing Compose health checks and retain
# the outer timeout for pulls, startup, and readiness together.
if ! run_with_timeout "${DOCKER_COMPOSE_TIMEOUT_SECONDS:-180}" docker compose up -d --wait redis postgres; then
  warn "Postgres/Redis did not become healthy: docker compose up --wait timed out or failed"
  exit 1
fi
