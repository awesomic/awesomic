#!/usr/bin/env bash

run_with_timeout() {
  local seconds="$1"
  shift
  local pid
  local elapsed=0

  "$@" &
  pid="$!"

  while kill -0 "$pid" >/dev/null 2>&1; do
    if [ "$elapsed" -ge "$seconds" ]; then
      kill "$pid" 2>/dev/null || true
      sleep 1
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi

    sleep 1
    elapsed=$((elapsed + 1))
  done

  wait "$pid"
}

process_exists() {
  kill -0 "$1" >/dev/null 2>&1
}

process_cwd() {
  local pid="$1"
  local attempt
  local cwd

  command -v lsof >/dev/null 2>&1 || return 0

  # lsof can transiently fail under process churn (e.g. two dev sessions
  # racing over a port). Retry briefly before reporting an empty cwd; otherwise
  # callers misclassify a live workspace process as foreign and refuse to stop
  # it, which surfaces as a bogus "used by another process" abort.
  for attempt in 1 2 3; do
    cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    if [ -n "$cwd" ]; then
      printf "%s\n" "$cwd"
      return 0
    fi
    process_exists "$pid" || return 0
    sleep 0.2
  done

  return 0
}

is_workspace_process() {
  local pid="$1"
  local cwd

  cwd="$(process_cwd "$pid")"
  case "$cwd" in
    "$REPO_ROOT"|"$REPO_ROOT"/*) return 0 ;;
  esac

  return 1
}

kill_workspace_tree() {
  local pid="$1"
  local signal="${2:-TERM}"
  local child

  process_exists "$pid" || return 0

  if command -v pgrep >/dev/null 2>&1; then
    while IFS= read -r child; do
      [ -n "$child" ] || continue
      kill_workspace_tree "$child" "$signal"
    done < <(pgrep -P "$pid" 2>/dev/null || true)
  fi

  if is_workspace_process "$pid"; then
    kill "-${signal}" "$pid" 2>/dev/null || true
  fi
}

wait_for_process_exit() {
  local pid="$1"
  local timeout="${2:-10}"
  local elapsed=0

  while process_exists "$pid"; do
    if [ "$elapsed" -ge "$timeout" ]; then
      return 1
    fi

    sleep 1
    elapsed=$((elapsed + 1))
  done

  return 0
}

stop_workspace_process() {
  local pid="$1"

  process_exists "$pid" || return 0
  is_workspace_process "$pid" || return 0

  kill_workspace_tree "$pid" TERM
  if ! wait_for_process_exit "$pid" "${PROCESS_STOP_TIMEOUT_SECONDS:-5}"; then
    kill_workspace_tree "$pid" KILL
    wait_for_process_exit "$pid" 2 || true
  fi
}

wait_for_port_free() {
  local port="$1"
  local timeout="${2:-10}"
  local elapsed=0

  [[ "$port" =~ ^[0-9]+$ ]] || return 0
  command -v lsof >/dev/null 2>&1 || return 0

  while lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; do
    if [ "$elapsed" -ge "$timeout" ]; then
      return 1
    fi

    sleep 1
    elapsed=$((elapsed + 1))
  done

  return 0
}

stop_workspace_listener_on_port() {
  local port="$1"
  local pid
  local pids=()

  [[ "$port" =~ ^[0-9]+$ ]] || return 0
  command -v lsof >/dev/null 2>&1 || return 0

  while IFS= read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    process_exists "$pid" || continue
    is_workspace_process "$pid" || continue
    pids+=("$pid")
  done < <(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)

  if ((${#pids[@]} == 0)); then
    return 0
  fi

  for pid in "${pids[@]}"; do
    stop_workspace_process "$pid"
  done

  wait_for_port_free "$port" "${PORT_FREE_TIMEOUT_SECONDS:-10}"
}

stop_workspace_command_processes() {
  local pattern="$1"
  local pid
  local pids=()

  command -v pgrep >/dev/null 2>&1 || return 0

  while IFS= read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    [ "$pid" != "$$" ] || continue
    process_exists "$pid" || continue
    is_workspace_process "$pid" || continue
    pids+=("$pid")
  done < <(pgrep -f "$pattern" 2>/dev/null || true)

  if ((${#pids[@]} > 0)); then
    for pid in "${pids[@]}"; do
      stop_workspace_process "$pid"
    done
  fi
}

# Cooperative single-instance lock for a workspace dev session. The lock file
# holds the owning supervisor PID. acquire prints the live holder PID and
# returns non-zero when another live workspace process already owns the lock;
# otherwise it claims the lock for "$owner_pid". release only removes a lock it
# still owns, so a refused second session never deletes the first one's lock.
acquire_workspace_lock() {
  local lock_file="$1"
  local owner_pid="$2"
  local existing

  mkdir -p "$(dirname "$lock_file")" 2>/dev/null || true

  if [ -f "$lock_file" ]; then
    existing="$(cat "$lock_file" 2>/dev/null || true)"
    if [[ "$existing" =~ ^[0-9]+$ ]] &&
      [ "$existing" != "$owner_pid" ] &&
      process_exists "$existing" &&
      is_workspace_process "$existing"; then
      printf "%s\n" "$existing"
      return 1
    fi
  fi

  printf "%s\n" "$owner_pid" >"$lock_file"
}

release_workspace_lock() {
  local lock_file="$1"
  local owner_pid="$2"

  [ -f "$lock_file" ] || return 0
  [ "$(cat "$lock_file" 2>/dev/null || true)" = "$owner_pid" ] || return 0
  rm -f "$lock_file"
}
