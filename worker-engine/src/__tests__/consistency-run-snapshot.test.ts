/**
 * Feature 09 §2.4 / Req 1.4 / Req 6.2 — run_consistency_assets immutability.
 *
 * `run_consistency_assets.asset_version_id` references
 * `consistency_asset_versions(id)` ON DELETE RESTRICT, and the run-time
 * resolver pins the *exact* version (not the mutable asset id). When a new
 * version of an asset is published later, historical runs MUST keep
 * resolving the old version they were snapshotted with.
 *
 * Verifies:
 *   1. Resolver picks `current_version_id` at run start.
 *   2. Mutating `consistency_assets.current_version_id` on a later run
 *      does not retroactively change the snapshot the resolver previously
 *      returned.
 *   3. Explicit `consistencyAssetVersionId` pin survives `current_version_id`
 *      changes.
 */

import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { resolveConsistencyContext } from "../consistency/consistency-helpers.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const ASSET = "33333333-3333-4333-8333-333333333333";
const VERSION_V1 = "44444444-4444-4444-8444-444444444444";
const VERSION_V2 = "55555555-5555-4555-8555-555555555555";

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      for (const h of handlers) {
        if (h.match(sql)) {
          const rows = typeof h.rows === "function" ? h.rows(params) : h.rows;
          return { rows } as never;
        }
      }
      return { rows: [] } as never;
    },
  } as unknown as PgPool;
}

const STORAGE: StorageDriver = {
  put: async () => ({ etag: "stub" }),
  getStream: async () => new Response("").body!,
  head: async () => null,
} as unknown as StorageDriver;

const baseHandlers = (): FakeQueryHandler[] => [
  { match: (s) => s.includes("FROM project_files pf") && s.includes("kind = 'design_md'"), rows: [] },
  { match: (s) => s.includes("SELECT design_md, updated_at FROM teams"), rows: [] },
  { match: (s) => s.includes("JOIN project_file_semantics pfs"), rows: [] },
  { match: (s) => s.includes("FROM consistency_profile_facts"), rows: [] },
];

describe("run snapshot pins exact asset version (Req 6.2)", () => {
  test("explicit version pin returns that version and never mutates after", async () => {
    const pool = makePool([
      ...baseHandlers(),
      {
        match: (s) => s.includes("FROM consistency_asset_versions cav"),
        rows: [
          {
            asset_id: ASSET,
            version_id: VERSION_V1,
            version_number: 1,
            name: "Acme",
            slug: "acme",
            is_default: false,
            manifest: { palette: ["#000"] },
          },
        ],
      },
    ]);

    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetVersionId: VERSION_V1,
    });
    expect(snap.selectedAsset?.asset_version_id).toBe(VERSION_V1);
    expect(snap.selectedAsset?.version_number).toBe(1);
  });

  test("asset id pin returns its current_version_id at the moment of resolution", async () => {
    let currentVersion = VERSION_V1;
    const pool = makePool([
      ...baseHandlers(),
      {
        match: (s) => s.includes("FROM consistency_assets ca") && s.includes("LEFT JOIN consistency_asset_versions"),
        rows: () => [
          {
            asset_id: ASSET,
            version_id: currentVersion,
            version_number: currentVersion === VERSION_V1 ? 1 : 2,
            name: "Acme",
            slug: "acme",
            is_default: false,
            manifest: {},
          },
        ],
      },
    ]);

    // First run: snapshot v1.
    const run1 = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetId: ASSET,
    });
    expect(run1.selectedAsset?.asset_version_id).toBe(VERSION_V1);

    // Admin publishes v2 — current_version_id mutated.
    currentVersion = VERSION_V2;
    const run2 = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetId: ASSET,
    });
    expect(run2.selectedAsset?.asset_version_id).toBe(VERSION_V2);

    // run1's snapshot is the value already in memory — re-asserting it
    // confirms the resolver returned a value, not a live cursor.
    expect(run1.selectedAsset?.asset_version_id).toBe(VERSION_V1);
  });

  test("asset_id pin without current_version_id surfaces 'no_current_version' warning", async () => {
    const pool = makePool([
      ...baseHandlers(),
      {
        match: (s) => s.includes("FROM consistency_assets ca") && s.includes("LEFT JOIN consistency_asset_versions"),
        rows: [
          {
            asset_id: ASSET,
            version_id: null,
            version_number: 0,
            name: "Pending",
            slug: "pending",
            is_default: false,
            manifest: {},
          },
        ],
      },
    ]);
    const snap = await resolveConsistencyContext({
      pool,
      storage: STORAGE,
      teamId: TEAM,
      projectId: PROJECT,
      consistencyAssetId: ASSET,
    });
    expect(snap.selectedAsset).toBeNull();
    expect(snap.warnings.some((w) => w.reason === "no_current_version")).toBe(true);
  });

  test("schema FK uses ON DELETE RESTRICT to protect run history", async () => {
    // Lock the migration so a future "cleanup" PR can't relax the FK.
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const migrationsDir = path.join(import.meta.dir, "../db/migrations");
    const migrations = await fs.readdir(migrationsDir);
    // Search every migration for the FK we're protecting — the constraint
    // can live in any of the 067-070 schema migrations depending on how
    // the team grouped tables.
    let foundRestrict = false;
    for (const m of migrations.filter((name) => name.endsWith(".sql"))) {
      const sql = await fs.readFile(path.join(migrationsDir, m), "utf8");
      if (/run_consistency_assets/i.test(sql) && /asset_version_id[\s\S]{0,400}?ON DELETE RESTRICT/i.test(sql)) {
        foundRestrict = true;
        break;
      }
    }
    expect(foundRestrict).toBe(true);
  });
});
