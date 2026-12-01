import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { withProjectWorkspaceMutationLease } from "@/api/routes/workspace-rollout-mutation-fence.ts";
import type { PgPool as RuntimePgPool } from "@/db/pool.ts";
import { dryRunWorkspaceProjectRollout } from "../workspace-project-rollout-apply.ts";
import { WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE } from "../workspace-project-rollout-manifest.ts";
import type { WorkspaceRolloutPlan } from "../workspace-project-rollout-plan.ts";
import {
  assertProjectWorkspaceRolloutAdmissionAllowed,
  beginProjectWorkspaceQuiesce,
  beginProjectWorkspaceRolloutApply,
  completeProjectWorkspaceQuiesce,
  createNativeProjectWithWorkspaceRollout,
  loadProjectWorkspaceRolloutState,
  ProjectWorkspaceRolloutAdmissionError,
  resolveProjectWorkspaceRolloutAuthorityMode,
  transitionProjectWorkspaceRollout,
  withProjectWorkspaceModelFlagTransition,
} from "../workspace-project-rollout-state.ts";

const DB_AVAILABLE = await isDbReachable();

describe("project workspace rollout admission by origin", () => {
  test("allows a native project whose durable authority starts applied", async () => {
    const client = rolloutAuthorityClient("native_project", "applied");

    expect(await assertProjectWorkspaceRolloutAdmissionAllowed(client, randomUUID())).toBe("applied");
  });

  test("keeps a migrated project admission-blocked while applied", async () => {
    const client = rolloutAuthorityClient("migrated_project", "applied");

    await expect(assertProjectWorkspaceRolloutAdmissionAllowed(client, randomUUID())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
    });
  });

  test("accepts only origin-aware rollout and project-flag authority pairs", () => {
    expect(
      resolveProjectWorkspaceRolloutAuthorityMode({
        origin: "native_project",
        state: "applied",
        workspaceModelEnabled: true,
      }),
    ).toBe("project");
    expect(
      resolveProjectWorkspaceRolloutAuthorityMode({
        origin: "migrated_project",
        state: "enabled",
        workspaceModelEnabled: true,
      }),
    ).toBe("project");
    expect(
      resolveProjectWorkspaceRolloutAuthorityMode({
        origin: null,
        state: null,
        workspaceModelEnabled: false,
      }),
    ).toBe("task");
    expect(
      resolveProjectWorkspaceRolloutAuthorityMode({
        origin: "migrated_project",
        state: "rolled_back",
        workspaceModelEnabled: false,
      }),
    ).toBe("task");

    for (const authority of [
      { origin: "native_project", state: "applied", workspaceModelEnabled: false },
      { origin: "migrated_project", state: "enabled", workspaceModelEnabled: false },
      { origin: null, state: null, workspaceModelEnabled: true },
      { origin: "migrated_project", state: "rolled_back", workspaceModelEnabled: true },
    ] as const) {
      expect(() => resolveProjectWorkspaceRolloutAuthorityMode(authority)).toThrow(
        "Project workspace authority is inconsistent",
      );
    }
  });
});

describe("project workspace rollout receipt persistence", () => {
  test("persists the complete receipt plan in bounded ordered inserts", async () => {
    const projectId = randomUUID();
    const operationId = randomUUID();
    const fingerprint = "a".repeat(64);
    const receiptInsertParams: unknown[][] = [];
    const current = {
      project_id: projectId,
      operation_id: operationId,
      cohort_key: "manual",
      origin: "migrated_project",
      state: "quiesced",
      created_at: new Date(),
      updated_at: new Date(),
      quiesce_started_at: new Date(),
      quiesced_at: new Date(),
      apply_started_at: null,
      applied_at: null,
      enabled_at: null,
      rolled_back_at: null,
      failed_at: null,
      error_code: null,
      report_fingerprint: fingerprint,
      plan_fingerprint: fingerprint,
      manifest_fingerprint: "b".repeat(64),
      applied_file_count: 0,
      retained_copy_status: "none",
    } as const;
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT id FROM projects")) return { rows: [{ id: projectId }] };
        if (sql.includes("SELECT * FROM project_workspace_rollout_state")) return { rows: [current] };
        if (sql.includes("INSERT INTO project_workspace_rollout_receipts")) receiptInsertParams.push(params);
        if (sql.includes("UPDATE project_workspace_rollout_state")) {
          return { rows: [{ ...current, state: "applying", apply_started_at: new Date() }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as never;
    const entries: WorkspaceRolloutPlan["entries"] = Array.from(
      { length: WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE + 1 },
      (_, ordinal) => ({
        ordinal,
        entryKind: "file",
        sourceKind: "legacy_task",
        sourceId: randomUUID(),
        sourceRelativePath: `source-${ordinal}.txt`,
        destinationRelativePath: `destination-${ordinal}.txt`,
        sha256: ordinal.toString(16).padStart(64, "0"),
        sizeBytes: ordinal,
        mode: 0o644,
      }),
    );
    const plan: WorkspaceRolloutPlan = {
      schemaVersion: 1,
      status: "ready",
      blockers: [],
      entries,
      sourceFingerprint: "c".repeat(64),
      targetFingerprint: "d".repeat(64),
      targetExisted: false,
      manifestFingerprint: current.manifest_fingerprint,
      planFingerprint: fingerprint,
      review: { renames: [], collisions: [], skipped: [] },
      summary: {
        projectFolderCount: 0,
        projectFileCount: 0,
        legacyTaskCount: entries.length,
        plannedDirectoryCount: 0,
        plannedFileCount: entries.length,
        totalBytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
        renamedRootIndexes: 0,
        renamedLegacyEntries: 0,
        skippedFileCount: 0,
      },
    };

    await beginProjectWorkspaceRolloutApply(pool, { projectId, operationId, plan });

    expect(receiptInsertParams).toHaveLength(2);
    expect((receiptInsertParams[0]?.[2] as number[]).length).toBe(WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE);
    expect(receiptInsertParams[0]?.[2]).toEqual(
      Array.from({ length: WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE }, (_, ordinal) => ordinal),
    );
    expect(receiptInsertParams[1]?.[2]).toEqual([WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE]);
  });
});

describe("project workspace flag transition pre-lock hook", () => {
  test("runs the archive hook after BEGIN and before the project row lock", async () => {
    const order: string[] = [];
    const query = async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") order.push(sql);
      if (sql.includes("SELECT id FROM projects") && sql.includes("FOR UPDATE")) {
        order.push("PROJECT_ROW_LOCK");
        return { rows: [{ id: "project-1" }] };
      }
      if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [] };
      return { rows: [] };
    };
    const connectedClient = { query, release() {} };
    const pool = { query, connect: async () => connectedClient };

    await withProjectWorkspaceModelFlagTransition(
      pool as never,
      {
        projectId: "project-1",
        enabled: false,
        beforeProjectLock: async (client) => {
          expect(client as unknown).toBe(connectedClient);
          order.push("ARCHIVE_HOOK");
        },
      },
      async () => {
        order.push("PROJECT_MUTATION");
      },
    );

    expect(order).toEqual(["BEGIN", "ARCHIVE_HOOK", "PROJECT_ROW_LOCK", "PROJECT_MUTATION", "COMMIT"]);
  });

  test("rolls back and never invokes the project mutation when the pre-lock hook fails", async () => {
    const order: string[] = [];
    const query = async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") order.push(sql);
      if (sql.includes("SELECT id FROM projects") && sql.includes("FOR UPDATE")) {
        order.push("PROJECT_ROW_LOCK");
        return { rows: [{ id: "project-1" }] };
      }
      return { rows: [] };
    };
    const pool = { query, connect: async () => ({ query, release() {} }) };

    await expect(
      withProjectWorkspaceModelFlagTransition(
        pool as never,
        {
          projectId: "project-1",
          enabled: false,
          beforeProjectLock: async () => {
            order.push("ARCHIVE_HOOK");
            throw new Error("archive hook failed");
          },
        },
        async () => {
          order.push("PROJECT_MUTATION");
        },
      ),
    ).rejects.toThrow("Project workspace rollout transaction failed");

    expect(order).toEqual(["BEGIN", "ARCHIVE_HOOK", "ROLLBACK"]);
  });
});

describe.skipIf(!DB_AVAILABLE)("project workspace rollout durable state", () => {
  let pool: PgPool;
  const teamIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (teamIds.length === 0) return;
    await pool.query(
      `DELETE FROM project_workspace_rollout_state
        WHERE project_id IN (SELECT id FROM projects WHERE team_id = ANY($1::uuid[]))`,
      [teamIds],
    );
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
  });

  test("missing project fails before creating rollout authority", async () => {
    await expect(beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: randomUUID() })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("native creation commits the enabled project, applied authority, and audit event together", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const projectId = randomUUID();

    const created = await createNativeProjectWithWorkspaceRollout(runtimePool(pool), async (client) => {
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, workspace_model_enabled, created_by)
         VALUES ($1, $2, 'Native', $3, TRUE, $4)`,
        [projectId, fixture.teamId, `native-${projectId}`, fixture.userId],
      );
      return { projectId, value: projectId };
    });

    expect(created).toBe(projectId);
    const authority = await pool.query<{
      workspace_model_enabled: boolean;
      origin: string;
      state: string;
      quiesced_at: Date | null;
      apply_started_at: Date | null;
      applied_at: Date | null;
    }>(
      `SELECT p.workspace_model_enabled, r.origin, r.state, r.quiesced_at, r.apply_started_at, r.applied_at
         FROM projects p
         JOIN project_workspace_rollout_state r ON r.project_id = p.id
        WHERE p.id = $1`,
      [projectId],
    );
    expect(authority.rows).toEqual([
      {
        workspace_model_enabled: true,
        origin: "native_project",
        state: "applied",
        quiesced_at: null,
        apply_started_at: null,
        applied_at: expect.any(Date),
      },
    ]);
    const audit = await pool.query<{ from_state: string | null; to_state: string }>(
      `SELECT from_state, to_state FROM project_workspace_rollout_events WHERE project_id = $1`,
      [projectId],
    );
    expect(audit.rows).toEqual([{ from_state: null, to_state: "applied" }]);
    expect(await assertProjectWorkspaceRolloutAdmissionAllowed(pool, projectId)).toBe("applied");
  });

  test("native creation rolls the project back when durable authority seeding fails", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const projectId = randomUUID();
    const missingAuthorityProjectId = randomUUID();

    await expect(
      createNativeProjectWithWorkspaceRollout(runtimePool(pool), async (client) => {
        await client.query(
          `INSERT INTO projects (id, team_id, name, slug, workspace_model_enabled, created_by)
           VALUES ($1, $2, 'Native rollback', $3, TRUE, $4)`,
          [projectId, fixture.teamId, `native-rollback-${projectId}`, fixture.userId],
        );
        return { projectId: missingAuthorityProjectId, value: projectId };
      }),
    ).rejects.toThrow("Project workspace rollout transaction failed");

    expect((await pool.query(`SELECT workspace_model_enabled FROM projects WHERE id = $1`, [projectId])).rows).toEqual(
      [],
    );
    expect(
      (
        await pool.query(`SELECT project_id FROM project_workspace_rollout_state WHERE project_id = ANY($1::uuid[])`, [
          [projectId, missingAuthorityProjectId],
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await pool.query(`SELECT project_id FROM project_workspace_rollout_events WHERE project_id = ANY($1::uuid[])`, [
          [projectId, missingAuthorityProjectId],
        ])
      ).rows,
    ).toEqual([]);
  });

  test("begin is server-keyed, restart-persistent, resumable, and rejects a competing operation", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const first = await beginProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      cohortKey: "internal_10",
    });
    expect(first.operation_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(first.cohort_key).toBe("internal_10");

    const resumed = await beginProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      resumeOperationId: first.operation_id,
      cohortKey: "internal_10",
    });
    expect(resumed.operation_id).toBe(first.operation_id);
    await expect(
      beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA }),
    ).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE",
    });
    await expect(
      beginProjectWorkspaceQuiesce(runtimePool(pool), {
        projectId: fixture.projectA,
        resumeOperationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE" });

    const persisted = await pool.query<{ operation_id: string; state: string }>(
      `SELECT operation_id, state FROM project_workspace_rollout_state WHERE project_id = $1`,
      [fixture.projectA],
    );
    expect(persisted.rows[0]).toEqual({ operation_id: first.operation_id, state: "quiescing" });
    const events = await pool.query(`SELECT * FROM project_workspace_rollout_events WHERE project_id = $1`, [
      fixture.projectA,
    ]);
    expect(events.rows).toHaveLength(1);
    expect(Object.keys(events.rows[0] ?? {}).sort()).toEqual(
      [
        "actor_kind",
        "actor_user_id",
        "cohort_key",
        "created_at",
        "error_code",
        "from_state",
        "id",
        "operation_id",
        "planned_entry_count",
        "planned_total_bytes",
        "project_id",
        "report_fingerprint",
        "retained_copy_status",
        "rollback_source",
        "to_state",
      ].sort(),
    );
    expect(events.rows[0]?.cohort_key).toBe("internal_10");
    await expect(
      beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectB, cohortKey: "Bad cohort" }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_INVALID_COHORT" });
  });

  test("quiesce rejects every in-flight status, remains project-isolated, then atomically reaches zero", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const operation = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA });
    const statuses = ["queued", "running", "awaiting_user", "compacting"] as const;
    for (const status of statuses) {
      const taskId = await insertTask(pool, fixture, fixture.projectA);
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', '/tmp/rollout', $3)`,
        [randomUUID(), taskId, status],
      );
    }
    const siblingTask = await insertTask(pool, fixture, fixture.projectB);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', '/tmp/sibling', 'running')`,
      [randomUUID(), siblingTask],
    );

    await expect(
      completeProjectWorkspaceQuiesce(runtimePool(pool), {
        projectId: fixture.projectA,
        operationId: operation.operation_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_NOT_DRAINED" });
    expect(await assertProjectWorkspaceRolloutAdmissionAllowed(pool, fixture.projectB)).toBeNull();

    await pool.query(
      `UPDATE agent_sessions s SET status = 'idle'
        FROM tasks t WHERE t.id = s.task_id AND t.project_id = $1`,
      [fixture.projectA],
    );
    const quiesced = await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
    });
    expect(quiesced.state).toBe("quiesced");
    await expect(assertProjectWorkspaceRolloutAdmissionAllowed(pool, fixture.projectA)).rejects.toBeInstanceOf(
      ProjectWorkspaceRolloutAdmissionError,
    );
  });

  test("generic transitions are diagnostic-only and failed authority must roll back before replacement", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const operation = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA });
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
    });
    await expect(
      transitionProjectWorkspaceRollout(runtimePool(pool), {
        projectId: fixture.projectA,
        operationId: operation.operation_id,
        toState: "applied",
      } as never),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_DEDICATED_TRANSITION_REQUIRED" });
    await expect(
      transitionProjectWorkspaceRollout(runtimePool(pool), {
        projectId: fixture.projectA,
        operationId: operation.operation_id,
        toState: "failed",
        errorCode: "raw message with path /tmp/private",
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_INVALID_DIAGNOSTIC" });

    const failed = await transitionProjectWorkspaceRollout(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
      toState: "failed",
      errorCode: "DRY_RUN_FAILED",
      reportFingerprint: "a".repeat(64),
    });
    expect(failed.state).toBe("failed");
    await expect(
      transitionProjectWorkspaceRollout(runtimePool(pool), {
        projectId: fixture.projectA,
        operationId: operation.operation_id,
        toState: "failed",
        errorCode: "DRY_RUN_FAILED",
        reportFingerprint: "b".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_RETRY_MISMATCH" });
    expect(
      (
        await transitionProjectWorkspaceRollout(runtimePool(pool), {
          projectId: fixture.projectA,
          operationId: operation.operation_id,
          toState: "failed",
          errorCode: "DRY_RUN_FAILED",
          reportFingerprint: "a".repeat(64),
        })
      ).report_fingerprint,
    ).toBe("a".repeat(64));
    await expect(assertProjectWorkspaceRolloutAdmissionAllowed(pool, fixture.projectA)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
    });
    expect(
      (
        await pool.query<{ origin: string }>(
          `SELECT origin FROM project_workspace_rollout_state WHERE project_id = $1`,
          [fixture.projectA],
        )
      ).rows[0]?.origin,
    ).toBe("migrated_project");
    await expect(
      beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA }),
    ).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE",
    });
    await transitionProjectWorkspaceRollout(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
      toState: "rolled_back",
    });
    expect(await assertProjectWorkspaceRolloutAdmissionAllowed(pool, fixture.projectA)).toBe("rolled_back");
    const replacement = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA });
    expect(replacement.operation_id).not.toBe(operation.operation_id);
  });

  test("manual flag-on enables exactly one applied project and keeps pre-apply projects fail-closed", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const operation = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA });
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
    });
    await seedRolloutState(pool, fixture.projectA, operation.operation_id, "applied");

    await withProjectWorkspaceModelFlagTransition(
      runtimePool(pool),
      { projectId: fixture.projectA, enabled: true },
      async (client) => {
        await client.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectA]);
      },
    );
    const enabled = await pool.query<{ id: string; workspace_model_enabled: boolean }>(
      `SELECT id, workspace_model_enabled FROM projects WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[fixture.projectA, fixture.projectB]],
    );
    expect(new Map(enabled.rows.map((row) => [row.id, row.workspace_model_enabled]))).toEqual(
      new Map([
        [fixture.projectA, true],
        [fixture.projectB, false],
      ]),
    );
    expect((await loadProjectWorkspaceRolloutState(pool, fixture.projectA))?.state).toBe("enabled");

    const blocked = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectB });
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectB,
      operationId: blocked.operation_id,
    });
    let updateInvoked = false;
    await expect(
      withProjectWorkspaceModelFlagTransition(
        runtimePool(pool),
        { projectId: fixture.projectB, enabled: true },
        async () => {
          updateInvoked = true;
        },
      ),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_NOT_APPLIED" });
    expect(updateInvoked).toBe(false);
  });

  test("flag-off retains canonical copies and records the typed retained status", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const operation = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA });
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
    });
    await seedRolloutState(pool, fixture.projectA, operation.operation_id, "enabled");
    await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectA]);
    await withProjectWorkspaceModelFlagTransition(
      runtimePool(pool),
      { projectId: fixture.projectA, enabled: false },
      async (client) => {
        await client.query(`UPDATE projects SET workspace_model_enabled = FALSE WHERE id = $1`, [fixture.projectA]);
      },
    );
    const state = await pool.query(
      `SELECT state, retained_copy_status FROM project_workspace_rollout_state WHERE project_id = $1`,
      [fixture.projectA],
    );
    expect(state.rows[0]).toEqual({ state: "rolled_back", retained_copy_status: "retained_enabled_rollback" });
  });

  test("mutation lease serializes the quiesce snapshot boundary in both race orders", async () => {
    const fixture = await seedFixture(pool, teamIds);
    const folderId = randomUUID();
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    let admitted!: () => void;
    const admittedGate = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    const mutation = withProjectWorkspaceMutationLease(runtimePool(pool), fixture.projectA, async () => {
      admitted();
      await mutationGate;
      await pool.query(`INSERT INTO project_folders (id, project_id, name) VALUES ($1, $2, 'Arrived')`, [
        folderId,
        fixture.projectA,
      ]);
    });
    await admittedGate;
    let beginSettled = false;
    const begin = beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectA }).finally(() => {
      beginSettled = true;
    });
    await waitUntilBlocked(() => beginSettled);
    releaseMutation();
    await mutation;
    const operation = await begin;
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectA,
      operationId: operation.operation_id,
    });
    const artifactsRoot = await mkdtemp(join(tmpdir(), "workspace-rollout-lease-"));
    try {
      const plan = await dryRunWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectA,
        operationId: operation.operation_id,
        artifactsRoot,
      });
      expect(
        plan.entries.some((entry) => entry.sourceId === folderId && entry.destinationRelativePath === "Arrived"),
      ).toBe(true);
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
    await expect(
      withProjectWorkspaceMutationLease(runtimePool(pool), fixture.projectA, async () => undefined),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED" });
  });
});

interface Fixture {
  teamId: string;
  userId: string;
  projectA: string;
  projectB: string;
}

async function seedFixture(pool: PgPool, teamIds: string[]): Promise<Fixture> {
  const fixture = { teamId: randomUUID(), userId: randomUUID(), projectA: randomUUID(), projectB: randomUUID() };
  teamIds.push(fixture.teamId);
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'rollout-state', $2)`, [
    fixture.teamId,
    `rollout-state-${fixture.teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'rollout', $3)`, [
    fixture.userId,
    `rollout-${fixture.userId}@test.local`,
    fixture.teamId,
  ]);
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by) VALUES
       ($1, $3, 'A', $4, $5), ($2, $3, 'B', $6, $5)`,
    [
      fixture.projectA,
      fixture.projectB,
      fixture.teamId,
      `a-${fixture.projectA}`,
      fixture.userId,
      `b-${fixture.projectB}`,
    ],
  );
  return fixture;
}

async function insertTask(pool: PgPool, fixture: Fixture, projectId: string): Promise<string> {
  const taskId = randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'rollout task', $2, $3, $4)`,
    [taskId, fixture.teamId, fixture.userId, projectId],
  );
  return taskId;
}

async function seedRolloutState(
  pool: PgPool,
  projectId: string,
  operationId: string,
  state: "applied" | "enabled",
): Promise<void> {
  await pool.query(
    `UPDATE project_workspace_rollout_state
        SET state = $3, apply_started_at = NOW(), applied_at = NOW(),
            enabled_at = CASE WHEN $3 = 'enabled' THEN NOW() ELSE NULL END
      WHERE project_id = $1 AND operation_id = $2`,
    [projectId, operationId, state],
  );
}

function runtimePool(pool: PgPool): RuntimePgPool {
  return pool as unknown as RuntimePgPool;
}

function rolloutAuthorityClient(origin: "migrated_project" | "native_project", state: "applied") {
  return {
    query: async (sql: string) => ({
      rows: [
        sql.includes("SELECT workspace_model_enabled FROM projects")
          ? { workspace_model_enabled: origin === "native_project" }
          : {
              project_id: randomUUID(),
              operation_id: randomUUID(),
              cohort_key: "manual",
              origin,
              state,
              created_at: new Date(),
              updated_at: new Date(),
              quiesce_started_at: new Date(),
              quiesced_at: null,
              apply_started_at: null,
              applied_at: new Date(),
              enabled_at: null,
              rolled_back_at: null,
              failed_at: null,
              error_code: null,
              report_fingerprint: null,
            },
      ],
    }),
  } as never;
}

async function waitUntilBlocked(isSettled: () => boolean): Promise<void> {
  for (let index = 0; index < 20; index++) {
    if (isSettled()) throw new Error("concurrent operation unexpectedly settled while project lock was held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
