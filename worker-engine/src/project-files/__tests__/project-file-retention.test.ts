import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL } from "@/workspace-rollout/workspace-project-rollout-state.ts";
import { runProjectFileTombstoneGc } from "../project-file-retention.ts";

const FILE_ID = "11111111-1111-4111-8111-111111111111";

/**
 * The join the claim needs for the rollout-fence exclusion to mean anything.
 * LEFT, not INNER: an INNER join silently drops every project with no rollout
 * row, which is most of them.
 */
const FENCE_JOIN = "LEFT JOIN project_workspace_rollout_state s ON s.project_id = f.project_id";

interface RetentionState {
  present: boolean;
  claimed: boolean;
  shared: boolean;
  /** The claim statement this run actually issued, for the contract test below. */
  claimSql?: string;
  /** Statements that set the canonical-projector marker, in order. */
  projectorMarks?: number;
}

function retentionPool(state: RetentionState): PgPool {
  const query = async (sql: string) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.includes("set_config")) {
      state.projectorMarks = (state.projectorMarks ?? 0) + 1;
      return { rows: [] };
    }
    // Observability only, and throttled per process, so it may or may not run
    // in any given test — answer it either way rather than letting it fall
    // through to the unexpected-query guard.
    if (sql.includes("AS oldest_deleted_at")) {
      return { rows: [{ files: 0, projects: 0, oldest_deleted_at: null }] };
    }
    // Deliberately strict. Matching on the lock clause alone let the whole
    // fence exclusion be deleted with every case in this file still green —
    // the exclusion IS the fix (issue #2203), so a claim without it is not a
    // claim this mock recognises, and every test here goes red on the
    // unexpected-query guard below.
    if (
      sql.includes("FROM project_files") &&
      sql.includes("FOR UPDATE OF f SKIP LOCKED") &&
      sql.includes(FENCE_JOIN) &&
      sql.includes(WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL)
    ) {
      state.claimSql = sql;
      return { rows: state.present ? [{ id: FILE_ID }] : [] };
    }
    if (sql.includes("UPDATE project_files") && sql.includes("SET purge_started_at")) {
      state.claimed = true;
      return { rows: [{ id: FILE_ID, purge_started_at: "2026-08-02 12:00:00+00" }] };
    }
    if (sql.includes("FROM project_file_versions victim")) {
      return { rows: state.shared ? [] : [{ storage_path: "projects/file/v1" }] };
    }
    if (sql.includes("UPDATE project_file_upload_sessions")) return { rows: [] };
    if (sql.includes("DELETE FROM project_files")) {
      if (!state.present || !state.claimed) return { rows: [] };
      state.present = false;
      return { rows: [{ id: FILE_ID }] };
    }
    if (sql.includes("DELETE FROM project_file_mutation_operations")) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  };
  return {
    query,
    async connect() {
      return { query, release() {} };
    },
  } as unknown as PgPool;
}

function retentionStorage(onDelete: (path: string) => void | Promise<void>): StorageDriver {
  return { kind: "local", delete: onDelete } as unknown as StorageDriver;
}

describe("project-file tombstone retention", () => {
  test("purges storage and row once, then an overlapping/repeated owner is idempotent", async () => {
    const state: RetentionState = { present: true, claimed: false, shared: false };
    const deleted: string[] = [];
    const pool = retentionPool(state);
    const storage = retentionStorage((path) => {
      deleted.push(path);
    });

    expect(await runProjectFileTombstoneGc(pool, storage)).toEqual({ claimed: 1, purged: 1, failed: 0 });
    expect(await runProjectFileTombstoneGc(pool, storage)).toEqual({ claimed: 0, purged: 0, failed: 0 });
    expect(deleted).toEqual(["projects/file/v1"]);
  });

  test("keeps the claimed row on storage failure and safely retries later", async () => {
    const state: RetentionState = { present: true, claimed: false, shared: false };
    let attempts = 0;
    const storage = retentionStorage(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("storage unavailable");
    });

    expect(await runProjectFileTombstoneGc(retentionPool(state), storage)).toEqual({
      claimed: 1,
      purged: 0,
      failed: 1,
    });
    expect(state.present).toBe(true);
    expect(await runProjectFileTombstoneGc(retentionPool(state), storage)).toEqual({
      claimed: 1,
      purged: 1,
      failed: 0,
    });
    expect(attempts).toBe(2);
  });

  test("claims through the projector rollout-fence exclusion, on a LEFT join, as the projector", async () => {
    const state: RetentionState = { present: true, claimed: false, shared: true };
    await runProjectFileTombstoneGc(
      retentionPool(state),
      retentionStorage(() => {}),
    );

    // The real behavioural proof is the .db.test.ts sibling against the live
    // trigger; this is the copy that runs without a database, so it must at
    // least be incapable of passing with the fix removed.
    expect(state.claimSql).toBeDefined();
    expect(state.claimSql).toContain(FENCE_JOIN);
    expect(state.claimSql).toContain(WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL);
    // Once for the claim transaction, once for the row delete: an enabled
    // project admits both only from the canonical projector (migration 196).
    expect(state.projectorMarks).toBe(2);
    // The join adds a second, nullable table; without OF f the claim would
    // also try to lock the rollout side.
    expect(state.claimSql).toContain("FOR UPDATE OF f SKIP LOCKED");
  });

  test("never deletes a storage object still referenced by another file", async () => {
    const state: RetentionState = { present: true, claimed: false, shared: true };
    const deleted: string[] = [];

    expect(
      await runProjectFileTombstoneGc(
        retentionPool(state),
        retentionStorage((path) => {
          deleted.push(path);
        }),
      ),
    ).toEqual({ claimed: 1, purged: 1, failed: 0 });
    expect(deleted).toEqual([]);
    expect(state.present).toBe(false);
  });
});
