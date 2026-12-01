#!/bin/sh
# Restore dependencies only when a mount masks them.
#
# The production image ships node_modules at their real paths and mounts nothing
# over them, so both checks below short-circuit and the container execs straight
# into CMD. This used to copy 1.1 GB on every start, which dominated the deploy's
# downtime window: 16s from container create to "Worker Engine ready", of which
# Bun's own boot is 184ms.
#
# docker-compose.yml (local dev) bind-mounts the repository at /app and masks
# both node_modules directories with named volumes. Those start empty, so restore
# them from the pristine copy in the runtime-dev stage.
set -e

restore_if_masked() {
  source_dir="$1"
  target_dir="$2"

  if [ ! -d "$source_dir" ]; then
    return 0
  fi
  if [ -n "$(ls -A "$target_dir" 2>/dev/null)" ]; then
    return 0
  fi

  echo "[entrypoint] $target_dir is empty (masked by a mount) — restoring from $source_dir"
  mkdir -p "$target_dir"
  cp -r "$source_dir/." "$target_dir/"
  echo "[entrypoint] $target_dir restored."
}

restore_if_masked /deps/node_modules /app/node_modules
restore_if_masked /deps/worker-node_modules /app/worker-engine/node_modules

exec "$@"
