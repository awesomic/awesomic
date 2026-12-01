# Migrations

Forward-only SQL migrations run by `src/db/migrate.ts` at worker boot. The
directory contains the applied history as well as new migrations; do not rewrite
or renumber a migration that has reached an environment.

## Filename convention

`{NNN}-{kebab-description}.sql`

- `NNN` is a three-digit numeric prefix.
- New migrations must use a free prefix greater than the highest prefix on the
  target branch.
- Descriptions use kebab-case and describe the change.

The repository contains a small set of historical prefix collisions. They are
grandfathered in `scripts/migration-collision-allowlist.txt`; the collision gate
rejects any new collision or any reuse of a grandfathered prefix by a new file.
Never add an allowlist entry to avoid renumbering a new migration.

## Before adding a migration

From the repository root, run the enforced check against the target branch:

```bash
MIGRATION_BASE_REF="$(git merge-base origin/main HEAD)" \
  ./scripts/check-migration-collisions.sh
```

The check validates both historical allowlist membership and monotonicity. A
database migration is a separately gated change under `AGENTS.md`; schema work
must include its focused tests and review evidence.

## Driver

PostgreSQL uses `pg.Pool` (see `src/db/pool.ts`). Migrations are plain SQL strings
passed to `pool.query`; `Bun.sql` is not used for this path.
