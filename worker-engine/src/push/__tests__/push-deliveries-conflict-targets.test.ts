/**
 * `ON CONFLICT (cols) WHERE pred` is resolved by index inference: Postgres needs
 * a partial unique index whose columns AND predicate match exactly, or it raises
 * 42P10 at runtime. That makes every conflict target a producer/consumer pair
 * spanning a migration file and a store — and nothing else checks it.
 *
 * Migration 218 moved `push_deliveries_decision_unique` from
 * `(task_id, transition_key)` to `(user_id, task_id, transition_key)` while
 * `web-push-delivery-store.ts` kept the old target. The covering behaviour test
 * lives behind `describe.skipIf(!DB_REACHABLE)` and CI gives it no Postgres, so
 * every suppression decision threw in production for three days, unnoticed.
 *
 * This test reconstructs the final index state from the migration chain and
 * matches it against the store's conflict targets, with no database.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";

const MIGRATIONS_DIR = "src/db/migrations";
const TABLE = "push_deliveries";
const STORE_PATH = "src/push/web-push-delivery-store.ts";

interface PartialUniqueIndex {
  columns: string[];
  predicate: string;
}

function normalize(sql: string): string {
  return sql.replaceAll(/\s+/g, " ").trim().toLowerCase();
}

function splitColumns(raw: string): string[] {
  return raw
    .split(",")
    .map((column) => normalize(column))
    .filter((column) => column.length > 0);
}

/**
 * Replay every forward migration in order and return the partial unique indexes
 * on `push_deliveries` that still exist at the end of the chain.
 */
function resolveFinalPartialUniqueIndexes(files: { name: string; sql: string }[]): Map<string, PartialUniqueIndex> {
  const indexes = new Map<string, PartialUniqueIndex>();
  const createPattern = new RegExp(
    String.raw`CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\s+${TABLE}\s*\(([^)]*)\)\s*WHERE\s+([^;]+);`,
    "gis",
  );
  const dropPattern = /DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(\w+)\s*;/gis;

  for (const file of files) {
    for (const [, name] of file.sql.matchAll(dropPattern)) {
      if (name) indexes.delete(name.toLowerCase());
    }
    for (const [, name, columns, predicate] of file.sql.matchAll(createPattern)) {
      if (!name || !columns || !predicate) continue;
      indexes.set(name.toLowerCase(), { columns: splitColumns(columns), predicate: normalize(predicate) });
    }
  }
  return indexes;
}

function extractConflictTargets(source: string): PartialUniqueIndex[] {
  const pattern = /ON\s+CONFLICT\s*\(([^)]*)\)\s*WHERE\s+(.+?)\s+DO\s+(?:NOTHING|UPDATE)/gis;
  const targets: PartialUniqueIndex[] = [];
  for (const [, columns, predicate] of source.matchAll(pattern)) {
    if (!columns || !predicate) continue;
    targets.push({ columns: splitColumns(columns), predicate: normalize(predicate) });
  }
  return targets;
}

const migrationFiles = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
  .sort();

const migrations = await Promise.all(
  migrationFiles.map(async (name) => ({ name, sql: await Bun.file(`${MIGRATIONS_DIR}/${name}`).text() })),
);

const finalIndexes = resolveFinalPartialUniqueIndexes(migrations);
const storeSource = await Bun.file(STORE_PATH).text();
const conflictTargets = extractConflictTargets(storeSource);

describe("push_deliveries conflict targets", () => {
  test("the parsers actually found something", () => {
    // A parser that silently matches nothing would make every assertion below
    // vacuously true — the exact failure mode that let 42P10 ship.
    expect(finalIndexes.size).toBeGreaterThan(0);
    expect(conflictTargets.length).toBeGreaterThan(0);
  });

  test("migration 218 is the surviving decision index, not 216", () => {
    expect(finalIndexes.get("push_deliveries_decision_unique")).toEqual({
      columns: ["user_id", "task_id", "transition_key"],
      predicate: "endpoint_hash is null",
    });
  });

  test("every store conflict target matches a surviving partial unique index", () => {
    const available = [...finalIndexes.values()];
    for (const target of conflictTargets) {
      const matched = available.some(
        (index) =>
          index.predicate === target.predicate &&
          index.columns.length === target.columns.length &&
          index.columns.every((column, position) => column === target.columns[position]),
      );
      expect({
        target: `ON CONFLICT (${target.columns.join(", ")}) WHERE ${target.predicate}`,
        matched,
      }).toEqual({
        target: `ON CONFLICT (${target.columns.join(", ")}) WHERE ${target.predicate}`,
        matched: true,
      });
    }
  });
});
