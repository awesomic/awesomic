import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL } from "@/workspace-rollout/workspace-project-rollout-state.ts";
import { runApiRetentionPass, startApiRetentionService } from "../retention-service";

describe("api retention service", () => {
  test("owns the session, conversion, tombstone, and receipt retention pass", async () => {
    const statements: string[] = [];
    const query = async (sql: string) => {
      statements.push(sql.replace(/\s+/g, " ").trim());
      return { rows: [], rowCount: sql.includes("DELETE FROM sessions") ? 2 : 0 };
    };
    const pool = {
      query,
      async connect() {
        return { query, release() {} };
      },
    } as unknown as PgPool;
    const storage = { kind: "local" } as unknown as StorageDriver;

    await runApiRetentionPass(pool, storage);

    expect(statements.some((sql) => sql.startsWith("DELETE FROM sessions"))).toBe(true);
    expect(statements.some((sql) => sql.startsWith("DELETE FROM product_conversion_events"))).toBe(true);
    // The tombstone claim must keep BOTH halves of its contract: the row lock it
    // takes (`OF f`, required because the fence exclusion joins a nullable side)
    // and the fence exclusion itself. Asserting only the lock string let the
    // exclusion be deleted while this test stayed green.
    const normalizedExclusion = WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL.replace(/\s+/g, " ").trim();
    expect(
      statements.some((sql) => sql.includes("FOR UPDATE OF f SKIP LOCKED") && sql.includes(normalizedExclusion)),
    ).toBe(true);
    // The claim runs as the canonical projector, or migration 196 refuses it
    // for every project that finished its workspace-model rollout.
    expect(statements.some((sql) => sql.includes("set_config"))).toBe(true);
    expect(statements.some((sql) => sql.startsWith("DELETE FROM project_file_mutation_operations"))).toBe(true);
  });

  test("returns an idempotent stop handle for server shutdown", () => {
    const service = startApiRetentionService({} as PgPool);
    service.stop();
    service.stop();
  });
});
