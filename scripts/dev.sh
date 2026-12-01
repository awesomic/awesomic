#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

RUNTIME_DIR="${ROOT_DIR}/.context"
PID_FILE="${RUNTIME_DIR}/dev-pids"
LOCK_FILE="${RUNTIME_DIR}/dev.lock"

REPO_ROOT="$ROOT_DIR"
source "${ROOT_DIR}/scripts/script-utils.sh"

set -a
if [ ! -f worker-engine/.env ] || [ ! -f ui/.env ]; then
  echo "Missing local env files: copy worker-engine/.env.example to worker-engine/.env and ui/.env.example to ui/.env, then fill them in." >&2
  exit 1
fi
[ -f .env ] && source .env
source worker-engine/.env
source ui/.env
set +a

port_in_use() {
  local port="$1"

  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$port" >/dev/null 2>&1
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
  else
    return 1
  fi
}

is_reserved_dev_port() {
  local port="$1"

  [ "$port" = "${VITE_PORT:-}" ] ||
    [ "$port" = "${WORKER_PORT:-}" ] ||
    [ "$port" = "${REDIS_PORT:-}" ] ||
    [ "$port" = "${POSTGRES_PORT:-}" ]
}

pick_direct_worker_port() {
  local port="$1"
  local attempts=0

  while [ "$attempts" -lt 50 ]; do
    if ! is_reserved_dev_port "$port" && ! port_in_use "$port"; then
      echo "$port"
      return 0
    fi

    port=$((port + 1))
    attempts=$((attempts + 1))
  done

  return 1
}

stop_recorded_dev_processes() {
  local pid
  local pid_snapshot

  [ -f "$PID_FILE" ] || return 0
  pid_snapshot="$(mktemp)"
  if ! cp "$PID_FILE" "$pid_snapshot" 2>/dev/null; then
    rm -f "$pid_snapshot"
    return 0
  fi

  while IFS= read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    process_exists "$pid" || continue
    is_workspace_process "$pid" || continue
    stop_workspace_process "$pid"
  done < "$pid_snapshot"

  rm -f "$pid_snapshot" "$PID_FILE"
}

report_port_conflict() {
  local port="$1"
  local pid
  local cwd

  pid="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
  if [ -z "$pid" ]; then
    echo "Vite port ${port} is busy but its listener PID could not be read; stop the process using it and retry." >&2
    return
  fi

  cwd="$(process_cwd "$pid")"
  if is_workspace_process "$pid"; then
    echo "Vite port ${port} is already used by another dev session for THIS workspace (PID ${pid}); stop it: kill ${pid}" >&2
  elif [ -n "$cwd" ]; then
    echo "Vite port ${port} is used by a process from another directory (PID ${pid}, cwd ${cwd}); stop it or change VITE_PORT." >&2
  else
    echo "Vite port ${port} is used by PID ${pid} (owner could not be determined); stop it and retry." >&2
  fi
}

stop_existing_dev_processes() {
  stop_recorded_dev_processes
  stop_workspace_listener_on_port "${VITE_PORT:-}"
  if port_in_use "${VITE_PORT:-}"; then
    report_port_conflict "${VITE_PORT:-}"
    exit 1
  fi
  stop_workspace_listener_on_port "${PORT:-}"
  stop_workspace_command_processes "bun.*src/main.ts"
  if ! wait_for_port_free "${VITE_PORT:-}" "${PORT_FREE_TIMEOUT_SECONDS:-10}"; then
    echo "Could not free Vite port ${VITE_PORT}; stop the process using it and retry." >&2
    exit 1
  fi
}

pids=()

write_pid_file() {
  mkdir -p "$RUNTIME_DIR"
  : > "$PID_FILE"
  for pid in "${pids[@]}"; do
    printf "%s\n" "$pid" >> "$PID_FILE"
  done
}

cleanup() {
  if ((${#pids[@]} > 0)); then
    for pid in "${pids[@]}"; do
      stop_workspace_process "$pid"
    done
    wait "${pids[@]}" 2>/dev/null || true

    for pid in "${pids[@]}"; do
      kill_workspace_tree "$pid" KILL
    done
  fi
  stop_workspace_command_processes "bun.*src/main.ts"
  stop_workspace_listener_on_port "${VITE_PORT:-}"
  release_workspace_lock "$LOCK_FILE" "$$"
  rm -f "$PID_FILE"
}

# Refuse to start a second dev session for the same workspace: it would fight
# the running one over the (strict) Vite port. Acquire the lock before wiring
# the cleanup trap so a refusal never tears down the session that owns it.
if ! existing_dev="$(acquire_workspace_lock "$LOCK_FILE" "$$")"; then
  echo "A dev session is already running for this workspace (PID ${existing_dev})." >&2
  echo "Stop it first (kill ${existing_dev}) or use the running server (Vite on :${VITE_PORT:-?})." >&2
  exit 1
fi

trap cleanup INT TERM EXIT

stop_existing_dev_processes

if port_in_use "$PORT"; then
  NEXT_PORT="$(pick_direct_worker_port "$((PORT + 1))")" || {
    echo "Could not find a free direct worker port near ${PORT}." >&2
    exit 1
  }
  echo "Worker direct port ${PORT} is in use; using ${NEXT_PORT} for this dev session." >&2
  export PORT="$NEXT_PORT"
fi

# Root `bun run dev` starts the worker directly, so Vite must proxy to the
# direct worker port rather than the Docker worker host port in ui/.env.
export VITE_API_PORT="$PORT"

bun run --cwd worker-engine dev &
pids+=("$!")

bun run --cwd ui dev &
pids+=("$!")

write_pid_file

while true; do
  for pid in "${pids[@]}"; do
    if ! process_exists "$pid"; then
      wait "$pid"
      exit "$?"
    fi
  done
  sleep 1
done
