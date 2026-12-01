#!/usr/bin/env bash
# Fails when two different migrations share a numeric prefix (AGENTS.md § Git, review, and completion).
# A collision merged to the target branch makes the runner either apply both
# files or silently skip one, leaving the schema undefined. 11 renumber-only
# commits landed Apr-Jul 2026 (2 collisions within 24h on PRs #813/#816)
# before this check existed.
#
# Historical collisions already merged before this gate are grandfathered in
# scripts/migration-collision-allowlist.txt. A collision fails the check as
# soon as at least one participating file is NOT in that allowlist, so a new
# migration reusing a grandfathered number still fails.
set -euo pipefail

MIGRATIONS_DIR="${1:-worker-engine/src/db/migrations}"
ALLOWLIST="$(dirname "$0")/migration-collision-allowlist.txt"

if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "Migrations dir not found: $MIGRATIONS_DIR" >&2
  exit 2
fi

list_migrations() {
  find "$MIGRATIONS_DIR" -maxdepth 1 -name '[0-9]*.sql' ! -name '*.down.sql' -exec basename {} \;
}

collisions=$(list_migrations | sed -E 's/^0*([0-9]+)-.*/\1/' | sort -n | uniq -d)

failed=0
for n in $collisions; do
  files=$(list_migrations | grep -E "^0*${n}-" | sort)
  fresh=$files
  if [ -f "$ALLOWLIST" ]; then
    fresh=$(echo "$files" | grep -vxFf "$ALLOWLIST" || true)
  fi
  if [ -n "$fresh" ]; then
    failed=1
    echo "Migration number collision on prefix $n:" >&2
    echo "$files" | sed 's/^/  /' >&2
  fi
done

if [ "$failed" -ne 0 ]; then
  echo "Renumber to the next free number on the target branch (AGENTS.md § Git, review, and completion)." >&2
  exit 1
fi

echo "OK: no new migration number collisions in $MIGRATIONS_DIR"

# Monotonicity. The runner (worker-engine/src/db/migrate.ts) applies whatever is
# not in `_migrations`, ordered by filename — it has no high-water mark. A file
# numbered below what production already applied therefore still runs, but LAST,
# against a schema shaped by every higher number. Production has taken that path
# 7 times already (183/184 landed after 185/186); it was harmless only because
# none of those migrations depended on the order.
#
# A free number is not proof of monotonicity: the collision check above passes
# for a branch holding a number that a later migration has already overtaken on
# the target branch. That is why this compares against the base, not the tree.
BASE_REF="${MIGRATION_BASE_REF:-}"

if [ -z "$BASE_REF" ]; then
  echo "SKIPPED: monotonicity needs MIGRATION_BASE_REF (the target-branch commit); set it in CI."
  exit 0
fi

if ! git cat-file -e "$BASE_REF^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 origin "$BASE_REF" >/dev/null 2>&1 || true
fi
if ! git cat-file -e "$BASE_REF^{commit}" 2>/dev/null; then
  echo "Migration base ref is unavailable: $BASE_REF" >&2
  exit 1
fi

# Two-dot, not three-dot: the base commit alone is enough, so a depth-1 checkout
# needs no shared history. Migrations added to the base after this branch forked
# are present in the base tree and so are never counted as added here.
base_migrations=$(git ls-tree -r --name-only "$BASE_REF" -- "$MIGRATIONS_DIR" |
  sed 's|.*/||' | grep -E '^[0-9]+-.*\.sql$' | grep -v '\.down\.sql$' | sort || true)
base_max=$(echo "$base_migrations" | sed -E 's/^0*([0-9]+)-.*/\1/' | sort -n | tail -1)

if [ -z "$base_max" ]; then
  echo "OK: base $BASE_REF carries no migrations, nothing to order against"
  exit 0
fi

regressed=0
for file in $(list_migrations | sort); do
  # Here-string, not `echo | grep -q`: under `pipefail` that pipeline reports the
  # writer's SIGPIPE (141) whenever grep matches early enough to close the pipe
  # first, so `&& continue` is skipped and a migration that IS on the base gets
  # reported as a new one numbered below the high-water mark. It depends on
  # scheduling, so it passes locally and fails on a busy runner (PR #2017 hit it
  # on 016-waitlist.sql, first in the sorted list).
  if grep -qxF -- "$file" <<<"$base_migrations"; then continue; fi
  n=$(echo "$file" | sed -E 's/^0*([0-9]+)-.*/\1/')
  if [ "$n" -le "$base_max" ]; then
    regressed=1
    echo "Migration $file is numbered $n, at or below $base_max already on the base." >&2
  fi
done

if [ "$regressed" -ne 0 ]; then
  echo "Renumber above $base_max so migrations apply in the order they were written (AGENTS.md § Git, review, and completion)." >&2
  exit 1
fi

echo "OK: every added migration is numbered above $base_max"

# Renames and removals. `_migrations` is keyed by FILENAME (migrate.ts inserts
# `name` and the runner applies whatever is absent from that table), so a
# migration that reached the base has its old name recorded in every database
# that ran it. Renaming the file makes the runner see a new migration and apply
# it again: a `CREATE TYPE` without `IF NOT EXISTS` then raises 42710 and the
# worker cannot boot, because `main.ts` calls `runMigrations` with no catch.
#
# The migrations README has forbidden this in prose since it was written, and
# two commits did it anyway within days of each other (2cc4ce064, 350de373d).
# Production survived only because it did not deploy inside the window.
tree_migrations=$(list_migrations | sort)
disappeared=0
for file in $base_migrations; do
  if grep -qxF -- "$file" <<<"$tree_migrations"; then continue; fi
  disappeared=1
  echo "Migration $file is on the base but not in this tree." >&2
done

if [ "$disappeared" -ne 0 ]; then
  echo "A migration that reached the base has its filename recorded in every database that applied it." >&2
  echo "Renaming or deleting it makes the runner apply it a second time. Keep the file and add a new" >&2
  echo "migration instead (worker-engine/src/db/migrations/README.md)." >&2
  exit 1
fi

echo "OK: no migration on the base disappeared from this tree"
