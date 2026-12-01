import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import {
  checkpointUserCutoffDate,
  isTaskActiveForCheckpointSweep,
  runCheckpointRetentionSweep,
  selectAutoCheckpointIdsToPrune,
  selectUserCheckpointIdsToPrune,
} from "../rules/checkpoint-retention.ts";

interface RetentionCheckpoint {
  id: string;
  triggeredBy: "user" | "agent" | "imported";
  createdAt: Date;
}

function cp(id: string, triggeredBy: RetentionCheckpoint["triggeredBy"], createdAtMs: number): RetentionCheckpoint {
  return { id, triggeredBy, createdAt: new Date(createdAtMs) };
}

describe("checkpoint retention pure predicates", () => {
  test("auto/imported keep-N prunes oldest non-user checkpoints only", () => {
    const checkpoints = [
      cp("agent-old", "agent", 1000),
      cp("user-old", "user", 1100),
      cp("imported-mid", "imported", 1200),
      cp("agent-new", "agent", 1300),
      cp("imported-newest", "imported", 1400),
    ];

    expect(selectAutoCheckpointIdsToPrune(checkpoints, 2)).toEqual(["agent-old", "imported-mid"]);
  });

  test("auto/imported keep-N uses id as deterministic newest tie-break", () => {
    const checkpoints = [cp("a", "agent", 1000), cp("c", "agent", 1000), cp("b", "agent", 1000)];

    expect(selectAutoCheckpointIdsToPrune(checkpoints, 1)).toEqual(["a", "b"]);
  });

  test("user age rule prunes old user checkpoints but always keeps the newest user checkpoint", () => {
    const cutoff = new Date(10_000);
    const checkpoints = [
      cp("old-user-a", "user", 1000),
      cp("old-user-b", "user", 2000),
      cp("newest-user", "user", 3000),
      cp("old-agent", "agent", 1000),
    ];

    expect(selectUserCheckpointIdsToPrune(checkpoints, cutoff)).toEqual(["old-user-a", "old-user-b"]);
  });

  test("user age rule keeps recent users and is disabled when cutoff is null", () => {
    const checkpoints = [cp("old-user", "user", 1000), cp("recent-user", "user", 20_000)];

    expect(selectUserCheckpointIdsToPrune(checkpoints, new Date(10_000))).toEqual(["old-user"]);
    expect(selectUserCheckpointIdsToPrune(checkpoints, null)).toEqual([]);
  });

  test("user age cutoff uses whole positive days and null means disabled", () => {
    const now = new Date("2026-07-04T00:00:00Z");

    expect(checkpointUserCutoffDate(null, now)).toBeNull();
    expect(checkpointUserCutoffDate(30, now)?.toISOString()).toBe("2026-06-04T00:00:00.000Z");
  });

  test("active-task exclusion is driven by in-flight session status", () => {
    expect(isTaskActiveForCheckpointSweep(["idle", "archived"])).toBe(false);
    expect(isTaskActiveForCheckpointSweep(["idle", "queued"])).toBe(true);
    expect(isTaskActiveForCheckpointSweep(["running"])).toBe(true);
    expect(isTaskActiveForCheckpointSweep(["awaiting_user"])).toBe(true);
    expect(isTaskActiveForCheckpointSweep(["compacting"])).toBe(true);
  });

  test("auto sweep uses one selected checkpoint set for deletion and failure accounting", async () => {
    let prunableSelects = 0;
    const artifactsRoot = join(tmpdir(), "checkpoint-retention-rule-test");
    const pool = {
      async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
        if (sql.includes("auto_counts AS")) {
          return rows([{ task_id: "task-1", auto_prunable_count: 2, user_prunable_count: 0 } as T]);
        }
        if (sql.includes("FROM agent_sessions")) {
          return rows([]);
        }
        if (sql.includes("id NOT IN")) {
          prunableSelects += 1;
          return rows([
            {
              id: "checkpoint-old-ok",
              cwd_snapshot_path: join(artifactsRoot, "_checkpoints", "task-1", "checkpoint-old-ok"),
            } as T,
            {
              id: "checkpoint-old-fail",
              cwd_snapshot_path: join(artifactsRoot, "_checkpoints", "task-1", "checkpoint-old-fail"),
            } as T,
          ]);
        }
        if (sql.includes("DELETE FROM checkpoints")) {
          if (params[0] === "checkpoint-old-fail") {
            throw new Error("delete failed");
          }
          return rows([]);
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    } as unknown as PgPool;

    const result = await runCheckpointRetentionSweep(pool, {
      artifactsRoot,
      keep: 1,
      now: () => new Date("2026-07-04T00:00:00Z"),
    });

    expect(prunableSelects).toBe(1);
    expect(result.checkpointsPruned).toBe(1);
    expect(result.failures).toBe(1);
  });
});

function rows<T>(rows: T[]): { rows: T[] } {
  return { rows };
}
