import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { recoverOrphanedAgentSessions } from "@/agent/orphan-session-recovery.ts";
import {
  buildWorkspaceSettlementReceipt,
  type WorkspaceSettlementReceipt,
} from "@/agent/workspace-settlement-receipt.ts";
import { buildSiteAutoPublishFailureNotice, type WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import { type SandboxHandle, SandboxPersistentReplacementError } from "@/sandbox/backend.ts";
import { WorkspaceBridgeContextIncompleteError } from "@/sandbox/bridge-diagnosis.ts";
import { loadWorkspaceBridgeDiagnosis } from "@/sandbox/bridge-diagnosis-store.ts";
import { SandboxUnavailableError } from "@/sandbox/lifecycle.ts";
import { saveWorkspacePushBaseline } from "@/sandbox/workspace-push-baseline-store.ts";
import {
  resumeTurnSettlement,
  retireExhaustedTurnSettlement,
  SettlementRecoveryHistoryUnavailableError,
  type SettlementRecoveryOutcome,
} from "../settlement-recovery.ts";
import { assertSettlementProjectActive } from "../settlement-sandbox-checkout.ts";
import {
  claimTurnSettlementResume,
  InvalidTurnSettlementRowError,
  loadTurnSettlement,
  MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS,
  markTurnSettlementPending,
  saveTurnSettlementReceipt,
  settlementResumeRetryDelayMs,
} from "../turn-settlement-store.ts";

const DB_AVAILABLE = await isDbReachable();

interface RepliedTurn {
  sessionId: string;
  turnId: string;
  taskId: string;
  replyId: string;
}

/**
 * Seed a turn whose provider already ran: the reply is durable, and the worker
 * died before settling. That is exactly the state redelivery meets — session
 * `running`, task `running`, nothing driving either.
 */
async function seedRepliedTurn(pool: PgPool): Promise<RepliedTurn> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const replyId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'recovery', $2)`, [teamId, `recovery-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `recovery-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 'recovery', $2, $3, $4)`, [
    taskId,
    TASK_IN_FLIGHT,
    teamId,
    userId,
  ]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'cursor', $3, 'running')`,
    [sessionId, taskId, `/tmp/${taskId}`],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Test"}'::jsonb, NOW())`,
    [turnId, sessionId],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 2, 'assistant', 'message', '{"type":"message","role":"assistant","text":"done"}'::jsonb, NOW())`,
    [replyId, sessionId],
  );
  return { sessionId, turnId, taskId, replyId };
}

const NOOP_SANDBOX = { sandbox: {} as never, sandboxName: "settlement-recovery-test" };
/** The task status a claimed turn leaves behind (`claimAgentSessionForTurn`). */
const TASK_IN_FLIGHT = "running";
const PENDING_RECEIPT = buildWorkspaceSettlementReceipt({
  pull: {
    status: "pending",
    manifestComplete: false,
    truncation: null,
    changedPaths: [],
    deletedPaths: [],
    skipped: [],
  },
  projectFiles: {
    status: "pending",
    mode: "successful",
    manifest: [{ path: "index.html", deleted: false, kind: "file" }],
    syncedPaths: [],
    updatedPaths: [],
    deletedPaths: [],
    skipped: [],
  },
  publications: { status: "pending", artifacts: [], failures: [] },
});
const EMPTY_SYNC: WorkspaceSyncResult = {
  projectId: null,
  synced: 0,
  syncedPaths: [],
  confirmedPaths: ["index.html"],
  deletedPaths: [],
  deletedFolderPaths: [],
  createdFolderPaths: [],
  skipped: { unchanged: 1 },
  skippedFiles: [{ path: "index.html", reason: "unchanged" }],
};

async function readStatuses(pool: PgPool, turn: RepliedTurn): Promise<{ session: string; task: string }> {
  const session = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [
    turn.sessionId,
  ]);
  const task = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [turn.taskId]);
  return { session: session.rows[0]?.status ?? "missing", task: task.rows[0]?.status ?? "missing" };
}

/** A Redis that has forgotten every job — the watchdog's live-jobs read returns nothing. */
function forgetfulRedis(): Redis {
  return { eval: async () => [] } as unknown as Redis;
}

async function resume(
  pool: PgPool,
  turn: RepliedTurn,
  pull: () => Promise<unknown>,
  released: unknown[] = [],
): Promise<SettlementRecoveryOutcome> {
  return resumeTurnSettlement({
    pool,
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    taskId: turn.taskId,
    workspaceDir: "/tmp/settlement-recovery",
    chatContextRoot: null,
    snapshotId: null,
    receipt: PENDING_RECEIPT,
    settleWorkspace: async () => EMPTY_SYNC,
    signal: AbortSignal.timeout(30_000),
    acquire: async () => NOOP_SANDBOX,
    pull: pull as never,
    release: (async (acq: unknown, options: unknown) => {
      released.push({ acq, options });
    }) as never,
  });
}

/**
 * The real pool, except that one statement fails.
 *
 * Matching on SQL rather than stubbing the function keeps the genuine
 * `finalizeSessionAndTask` — and its `withDbRetry` wrapper, which fast-fails a
 * non-transient error into a `DatabaseError` — in the path under test.
 */
function poolFailingStatement(pool: PgPool, sqlFragment: string): PgPool {
  return {
    ...pool,
    async query(sql: string, params?: unknown[]) {
      if (typeof sql === "string" && sql.includes(sqlFragment)) {
        throw new Error("settlement database write failed");
      }
      return pool.query(sql, params);
    },
  } as unknown as PgPool;
}

/** Unique to `finalizeSessionAndTask`'s statement. */
const SESSION_AND_TASK_STATEMENT = "AS session_updated";
/** Unique to `saveTurnSettlementReceipt`'s compare-and-set write. */
const RECEIPT_WRITE_STATEMENT = "SET receipt = $3::jsonb";

const COMPLETED_PULL = async () => ({
  count: 0,
  bytes: 0,
  deleted: 0,
  skipped: {},
  completion: "completed" as const,
  changedPaths: [],
  deletedPaths: [],
  failedPaths: [],
});

describe.skipIf(!DB_AVAILABLE)("settlement recovery", () => {
  test("the pending mark binds the turn's own reply, resolved by id and sequence", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    expect(await markTurnSettlementPending(pool, turn)).toBe(true);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(turn.replyId);
  });

  test("a zero-text turn uses its user row as a non-visible recovery anchor", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await pool.query(`DELETE FROM agent_messages WHERE id = $1`, [turn.replyId]);
    expect(await markTurnSettlementPending(pool, turn)).toBe(true);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(turn.turnId);
    // Old-shape readers still receive a non-null UUID and therefore cannot
    // replay the provider, but transcript joins cannot attach it to a visible
    // assistant bubble because the anchor row is the user turn.
    expect(await claimTurnSettlementResume(pool, turn)).toMatchObject({
      claim: "resume_settlement",
      replyMessageId: turn.turnId,
    });
    const anchor = await pool.query<{ role: string }>(`SELECT role FROM agent_messages WHERE id = $1`, [turn.turnId]);
    expect(anchor.rows[0]?.role).toBe("user");
  });

  test("a rolling-upgrade NULL receipt pulls once and derives the exact manifest before projection", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const projected: unknown[] = [];
    let pulls = 0;

    expect(
      await resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => NOOP_SANDBOX,
        pull: (async () => {
          pulls += 1;
          return {
            ...(await COMPLETED_PULL()),
            changedPaths: ["index.html"],
            deletedPaths: ["old.txt"],
            changedDirectoryPaths: ["empty"],
            deletedDirectoryPaths: ["old-empty"],
          };
        }) as never,
        settleWorkspace: async (input) => {
          projected.push(input);
          return {
            ...EMPTY_SYNC,
            confirmedPaths: ["empty", "index.html", "old-empty", "old.txt"],
          };
        },
        release: (async () => {}) as never,
      }),
    ).toEqual({ outcome: "settled" });

    expect(pulls).toBe(1);
    expect(projected).toEqual([
      {
        mode: "successful",
        touchedFiles: [
          { path: "empty", deleted: false, kind: "directory" },
          { path: "index.html", deleted: false },
          { path: "old-empty", deleted: true, kind: "directory" },
          { path: "old.txt", deleted: true },
        ],
        wholeProject: false,
      },
    ]);
    expect((await loadTurnSettlement(pool, turn))?.receipt?.stage).toBe("complete");
  });

  test("a Drive turn with its pull still owed never pulls into the host copy and settles the whole project", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const projected: unknown[] = [];
    let pulls = 0;
    let acquires = 0;

    expect(
      await resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        projectOnDrive: true,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          acquires += 1;
          return NOOP_SANDBOX;
        },
        pull: (async () => {
          pulls += 1;
          return COMPLETED_PULL();
        }) as never,
        settleWorkspace: async (input) => {
          projected.push(input);
          return EMPTY_SYNC;
        },
        release: (async () => {}) as never,
      }),
    ).toEqual({ outcome: "settled" });

    expect(pulls).toBe(0);
    // Only the retirement step reacquires; the settlement itself reads no sandbox.
    expect(acquires).toBe(1);
    expect(projected).toEqual([{ mode: "successful", touchedFiles: [], wholeProject: true }]);
    expect((await loadTurnSettlement(pool, turn))?.receipt?.pull.status).toBe("not_required");
  });

  test("a failed empty receipt merges pulled file effects, saves safe writes, and withholds deletes and directories", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const emptyFailedReceipt = buildWorkspaceSettlementReceipt({
      ...PENDING_RECEIPT,
      projectFiles: { ...PENDING_RECEIPT.projectFiles, mode: "failed", manifest: [] },
    });
    await saveTurnSettlementReceipt(pool, { ...turn, receipt: emptyFailedReceipt });
    const claim = await claimTurnSettlementResume(pool, turn);
    if (claim.claim !== "resume_settlement") throw new Error(`unexpected claim: ${claim.claim}`);
    const projected: unknown[] = [];

    expect(
      await resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: claim.receipt,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => NOOP_SANDBOX,
        pull: (async () => ({
          ...(await COMPLETED_PULL()),
          changedPaths: ["draft.md"],
          deletedPaths: ["old.txt"],
          changedDirectoryPaths: ["new-empty"],
          deletedDirectoryPaths: ["old-empty"],
        })) as never,
        settleWorkspace: async (input) => {
          projected.push(input);
          return {
            projectId: null,
            synced: 1,
            syncedPaths: ["draft.md"],
            confirmedPaths: ["draft.md"],
            deletedPaths: [],
            deletedFolderPaths: [],
            createdFolderPaths: [],
            skipped: {},
            skippedFiles: [],
          };
        },
        release: (async () => {}) as never,
      }),
    ).toEqual({ outcome: "settlement_failed" });

    expect(projected).toEqual([
      {
        mode: "failed",
        touchedFiles: [
          { path: "draft.md", deleted: false },
          { path: "new-empty", deleted: false, kind: "directory" },
          { path: "old-empty", deleted: true, kind: "directory" },
          { path: "old.txt", deleted: true },
        ],
        wholeProject: false,
      },
    ]);
    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_failed",
      receipt: {
        projectFiles: {
          mode: "failed",
          syncedPaths: ["draft.md"],
          deletedPaths: [],
          skipped: [
            {
              reason: "failed_turn_mutation_withheld",
              count: 3,
              paths: ["new-empty", "old-empty", "old.txt"],
            },
          ],
        },
      },
    });
  });

  test("a rolling-upgrade NULL receipt records unknown loss and terminalizes after one failed pull", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const released: unknown[] = [];

    let pulls = 0;
    expect(
      await resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => NOOP_SANDBOX,
        pull: (async () => {
          pulls += 1;
          throw new Error("legacy pull unavailable");
        }) as never,
        release: (async (acq: unknown) => {
          released.push(acq);
        }) as never,
      }),
    ).toEqual({ outcome: "settlement_failed" });

    expect(pulls).toBe(1);
    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_failed",
      receipt: { stage: "failed", loss: { certainty: "unknown", knownPaths: [] } },
    });
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({
      claim: "already_terminal",
      state: "settlement_failed",
    });
    expect(released).toHaveLength(1);
  });

  test("redelivery resumes settlement only, and a completed pull settles the turn", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const claim = await claimTurnSettlementResume(pool, turn);
    expect(claim.claim).toBe("resume_settlement");

    const pulls: unknown[] = [];
    const released: unknown[] = [];
    const releaseStates: unknown[] = [];
    const result = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: null,
      receipt: PENDING_RECEIPT,
      settleWorkspace: async () => EMPTY_SYNC,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => NOOP_SANDBOX,
      pull: (async (_sandbox: unknown, _dir: string, opts: unknown) => {
        pulls.push(opts);
        return {
          count: 0,
          bytes: 0,
          deleted: 0,
          skipped: {},
          completion: "completed",
          changedPaths: [],
          deletedPaths: [],
          failedPaths: [],
        } as never;
      }) as never,
      release: (async (acq: unknown, options: unknown) => {
        released.push(acq);
        released.push(options);
        releaseStates.push(await loadTurnSettlement(pool, turn));
      }) as never,
    });

    expect(result).toEqual({ outcome: "settled" });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settled");
    // Recovery never proposes host deletions. This sandbox holds no stored push
    // baseline, and the turn worked in its own task tree, which no sibling chat
    // shares, so nothing is judged against Files history.
    expect(pulls[0]).toMatchObject({ allowHostDeletions: false, pushFailedPaths: [] });
    expect(pulls[0]).not.toHaveProperty("baselineLostHistory");
    expect(released).toEqual([NOOP_SANDBOX, { permanent: true }]);
    expect(releaseStates).toMatchObject([{ state: "settlement_pending", receipt: { stage: "complete" } }]);
  });

  test("a failed Files history lookup leaves the settlement owed and the sandbox, with the turn's work, kept", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const projectId = randomUUID();
    const released: unknown[] = [];
    let historyOffered = false;
    const resumed = resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      projectId,
      // The project's shared tree, with no stored push baseline in the sandbox.
      workspaceDir: `/tmp/settlement-recovery/projects/${projectId}`,
      chatContextRoot: null,
      snapshotId: null,
      receipt: PENDING_RECEIPT,
      settleWorkspace: async () => EMPTY_SYNC,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => NOOP_SANDBOX,
      pull: (async (_sandbox: unknown, _dir: string, opts: { baselineLostHistory?: unknown }) => {
        historyOffered = typeof opts.baselineLostHistory === "function";
        // What the bridge surfaces when the loader's database read fails.
        throw new SettlementRecoveryHistoryUnavailableError(new Error("database unavailable"));
      }) as never,
      release: (async (acq: unknown, options: unknown) => {
        released.push(acq, options);
      }) as never,
    });

    await expect(resumed).rejects.toBeInstanceOf(SettlementRecoveryHistoryUnavailableError);
    expect(historyOffered).toBe(true);
    // Not marked failed and not retired: the worker's bounded retry pulls again.
    expect(released).toEqual([]);
    const row = await loadTurnSettlement(pool, turn);
    expect(row?.state).toBe("settlement_pending");
    // No failed receipt was written over the still-owed pull.
    expect(row).not.toHaveProperty("receipt");
  });

  test("recovery pulls against the seed's stored baseline and tells the chat what it saved over, once", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const files = new Map<string, Buffer>();
    const sandbox = {
      async readFile(path: string) {
        return files.get(path) ?? null;
      },
      async writeFile(path: string, content: Buffer) {
        files.set(path, content);
      },
      async removeFile(path: string) {
        files.delete(path);
      },
    } as unknown as SandboxHandle;
    const digest = "a".repeat(64);
    await saveWorkspacePushBaseline(sandbox, "/tmp/settlement-recovery", null, {
      project: { files: [{ path: "x.html", size: 2, digest }], directories: [], selectionComplete: true },
      chatContext: { files: [], directories: [], selectionComplete: true },
      projectIgnore: [],
    });
    const pulls: Array<{
      pushDeletionBaseline?: unknown;
      baselineLostHistory?: unknown;
    }> = [];
    const notices: string[] = [];
    const outcome = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: null,
      receipt: PENDING_RECEIPT,
      settleWorkspace: async () => EMPTY_SYNC,
      publishTurnNotice: async (notice) => {
        notices.push(notice);
      },
      signal: AbortSignal.timeout(30_000),
      acquire: async () => ({ sandbox, sandboxName: "settlement-recovery-test" }) as never,
      pull: (async (_sandbox: unknown, _dir: string, opts: (typeof pulls)[number]) => {
        pulls.push(opts);
        return { ...(await COMPLETED_PULL()), deletedPaths: ["x.html"], overwrittenDeletedPaths: ["x.html"] };
      }) as never,
      release: (async () => {}) as never,
    });

    expect(outcome).toEqual({ outcome: "settled" });
    expect(pulls).toHaveLength(1);
    expect(pulls[0]?.baselineLostHistory).toBeUndefined();
    expect(pulls[0]?.pushDeletionBaseline).toMatchObject({
      project: { files: [{ path: "x.html", size: 2, digest }], selectionComplete: true },
      projectIgnore: [],
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("`x.html`");
    // The notice follows the durable pulled receipt, and a later redelivery
    // finds the turn settled, so it is never pulled or told twice.
    expect((await claimTurnSettlementResume(pool, turn)).claim).toBe("already_terminal");
  });

  test.each([
    "failed",
    "incomplete",
  ] as const)("a durable %s pull is not replayed while retirement is still proven", async (pullStatus) => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const receipt = buildWorkspaceSettlementReceipt({
      ...PENDING_RECEIPT,
      pull: {
        ...PENDING_RECEIPT.pull,
        status: pullStatus,
        manifestComplete: pullStatus === "incomplete",
      },
    });
    await saveTurnSettlementReceipt(pool, { ...turn, receipt });
    let acquired = 0;
    let pulled = 0;
    let released = 0;

    expect(
      await resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          acquired += 1;
          return NOOP_SANDBOX;
        },
        pull: (async () => {
          pulled += 1;
          return COMPLETED_PULL();
        }) as never,
        settleWorkspace: async () => null,
        release: (async () => {
          released += 1;
        }) as never,
      }),
    ).toEqual({ outcome: "settlement_failed" });
    expect({ acquired, pulled, released }).toEqual({ acquired: 1, pulled: 0, released: 1 });
  });

  test("a recovered turn whose site publish failed is saved and still tells the chat the publish failed", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await saveTurnSettlementReceipt(pool, {
      ...turn,
      receipt: buildWorkspaceSettlementReceipt({
        ...PENDING_RECEIPT,
        pull: { ...PENDING_RECEIPT.pull, status: "completed", manifestComplete: true, changedPaths: ["index.html"] },
      }),
    });
    const claim = await claimTurnSettlementResume(pool, turn);
    if (claim.claim !== "resume_settlement") throw new Error(`unexpected claim: ${claim.claim}`);

    const notices: string[] = [];
    const result = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: null,
      receipt: claim.receipt,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => NOOP_SANDBOX,
      release: (async () => {}) as never,
      settleWorkspace: async () => ({
        ...EMPTY_SYNC,
        autoPublishFailures: [{ path: "index.html", message: "connection terminated" }],
      }),
      publishTurnNotice: async (notice) => {
        notices.push(notice);
      },
    });

    // The files are durable, so the turn settles complete. Its receipt is
    // `complete` with no loss, which shows no settlement notice — so the
    // recovery lane must say the publish failed itself, as the live lanes do.
    expect(result).toEqual({ outcome: "settled" });
    const receipt = (await loadTurnSettlement(pool, turn))?.receipt;
    expect(receipt?.stage).toBe("complete");
    expect(receipt?.publications.status).toBe("failed");
    expect(notices).toEqual([buildSiteAutoPublishFailureNotice([{ path: "index.html", message: "" }]) ?? ""]);
  });

  test("a host crash after durable reply and pull resumes exact-manifest projection with zero remote/provider replay", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const pulledReceipt = buildWorkspaceSettlementReceipt({
      ...PENDING_RECEIPT,
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
    });
    await saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledReceipt });
    const claim = await claimTurnSettlementResume(pool, turn);
    if (claim.claim !== "resume_settlement") throw new Error(`unexpected claim: ${claim.claim}`);

    let acquired = 0;
    const projected: unknown[] = [];
    const result = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: null,
      receipt: claim.receipt,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => {
        acquired += 1;
        return NOOP_SANDBOX;
      },
      release: (async () => {}) as never,
      settleWorkspace: async (input) => {
        projected.push(input);
        return EMPTY_SYNC;
      },
    });

    expect(result).toEqual({ outcome: "settled" });
    expect(acquired).toBe(1);
    expect(projected).toEqual([
      {
        mode: "successful",
        touchedFiles: [{ path: "index.html", deleted: false, kind: "file" }],
        wholeProject: false,
      },
    ]);
    expect((await loadTurnSettlement(pool, turn))?.receipt?.stage).toBe("complete");
  });

  test("a failed recovery receipt write stays pending and a later redelivery retires before settling", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const pulledReceipt = buildWorkspaceSettlementReceipt({
      ...PENDING_RECEIPT,
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
    });
    await saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledReceipt });
    const firstClaim = await claimTurnSettlementResume(pool, turn);
    if (firstClaim.claim !== "resume_settlement") throw new Error(`unexpected claim: ${firstClaim.claim}`);

    let projected = 0;
    await expect(
      resumeTurnSettlement({
        pool: poolFailingStatement(pool, RECEIPT_WRITE_STATEMENT),
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: firstClaim.receipt,
        settleWorkspace: async () => {
          projected += 1;
          return EMPTY_SYNC;
        },
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          throw new Error("a durable pull must not reacquire the sandbox");
        },
      }),
    ).rejects.toThrow("settlement database write failed");

    expect(projected).toBe(1);
    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_pending",
      receipt: { stage: "pulled", projectFiles: { status: "pending" } },
    });
    expect(await readStatuses(pool, turn)).toEqual({ session: "running", task: TASK_IN_FLIGHT });

    const retryClaim = await claimTurnSettlementResume(pool, turn);
    if (retryClaim.claim !== "resume_settlement") throw new Error(`unexpected claim: ${retryClaim.claim}`);
    let retirementAcquires = 0;
    const retirementReleases: unknown[] = [];
    await expect(
      resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: retryClaim.receipt,
        settleWorkspace: async () => EMPTY_SYNC,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          retirementAcquires += 1;
          return NOOP_SANDBOX;
        },
        release: (async (acquired: unknown, options: unknown) => {
          retirementReleases.push({ acquired, options });
        }) as never,
      }),
    ).resolves.toEqual({ outcome: "settled" });
    expect(retirementAcquires).toBe(1);
    expect(retirementReleases).toEqual([{ acquired: NOOP_SANDBOX, options: { permanent: true } }]);
    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settled",
      receipt: { stage: "complete", projectFiles: { status: "completed" } },
    });
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  test("a genuine project sync failure persists an honest terminal receipt", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    const pulledReceipt = buildWorkspaceSettlementReceipt({
      ...PENDING_RECEIPT,
      pull: { ...PENDING_RECEIPT.pull, status: "completed", manifestComplete: true },
    });
    await saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledReceipt });
    const claim = await claimTurnSettlementResume(pool, turn);
    if (claim.claim !== "resume_settlement") throw new Error(`unexpected claim: ${claim.claim}`);
    let retirementAcquires = 0;
    const retirementReleases: unknown[] = [];

    expect(
      await resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: claim.receipt,
        settleWorkspace: async () => {
          throw new Error("project sync failed");
        },
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          retirementAcquires += 1;
          return NOOP_SANDBOX;
        },
        release: (async (acquired: unknown, options: unknown) => {
          retirementReleases.push({ acquired, options });
        }) as never,
      }),
    ).toEqual({ outcome: "settlement_failed" });
    expect(retirementAcquires).toBe(1);
    expect(retirementReleases).toEqual([{ acquired: NOOP_SANDBOX, options: { permanent: true } }]);
    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_failed",
      receipt: { stage: "failed", projectFiles: { status: "failed" } },
    });
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
  });

  test("a bridge failure during recovery marks the turn failed and records its cause", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    const released: unknown[] = [];
    const result = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: "/tmp/settlement-recovery/.context/chat-a",
      snapshotId: null,
      receipt: PENDING_RECEIPT,
      settleWorkspace: async () => EMPTY_SYNC,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => NOOP_SANDBOX,
      pull: (async () => {
        throw new WorkspaceBridgeContextIncompleteError("pull", {
          phase: "sandbox_context_archive",
          reason: "sandbox_selection_incomplete",
          limits: { maxFiles: 5000, maxBytes: 1, maxFileBytes: 1, enumerationTimeoutMs: 30_000 },
        });
      }) as never,
      release: (async (acq: unknown, options: unknown) => {
        released.push({ acq, options });
      }) as never,
    });

    expect(result).toEqual({ outcome: "settlement_failed" });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
    // The reply stays visible; the cause is durable rather than log-only.
    expect((await loadWorkspaceBridgeDiagnosis(pool, turn))?.primary).toMatchObject({
      phase: "sandbox_context_archive",
      reason: "sandbox_selection_incomplete",
    });
    // The sandbox is released even on the failure path.
    expect(released).toEqual([
      {
        acq: NOOP_SANDBOX,
        options: { permanent: true },
      },
    ]);
  });

  test("a replacement runtime is not pulled from, and the turn is not called saved", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    // What `sandbox/backends/vercel.ts` hands back when the task's named runtime
    // expired, lost its snapshot, or failed provenance: a live sandbox built
    // from the base image, announcing that its workspace is not canonical. A
    // pull from it would transfer a clean tree and SUCCEED, which is how a
    // recovery that recovered nothing reported `settled`.
    const pulls: unknown[] = [];
    const released: unknown[] = [];
    const result = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: "snap-base",
      receipt: PENDING_RECEIPT,
      settleWorkspace: async () => EMPTY_SYNC,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => ({
        sandbox: { workspaceRestoreRequired: true } as never,
        sandboxName: "settlement-recovery-replaced",
      }),
      pull: (async (_sandbox: unknown, _dir: string, opts: unknown) => {
        pulls.push(opts);
        return {
          count: 0,
          bytes: 0,
          deleted: 0,
          skipped: {},
          completion: "completed",
          changedPaths: [],
          deletedPaths: [],
          failedPaths: [],
        } as never;
      }) as never,
      release: (async (acq: unknown, options: unknown) => {
        released.push({ acq, options });
      }) as never,
    });

    expect(result).toEqual({ outcome: "settlement_failed" });
    expect(pulls).toHaveLength(0);
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
    // The notice needs a cause, not just a failure: "we could not confirm the
    // save" with no reason is the undiagnosable shape #1801 exists to remove.
    expect((await loadWorkspaceBridgeDiagnosis(pool, turn))?.primary).toMatchObject({
      direction: "pull",
      phase: "sandbox_runtime_reached",
      reason: "sandbox_runtime_replaced",
    });
    // The rule pinned for #1888: a turn that did not deliver its work is failed,
    // never completed.
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
    expect(released).toEqual([
      {
        acq: { sandbox: { workspaceRestoreRequired: true }, sandboxName: "settlement-recovery-replaced" },
        options: { permanent: true },
      },
    ]);
  });

  test("a runtime that kept its canonical workspace is still pulled from and settles", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    // The counterpart: the resumed runtime IS the one the turn ran in. Without
    // this case the check above would be satisfied by refusing every recovery.
    const pulls: unknown[] = [];
    const result = await resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: "snap-base",
      receipt: PENDING_RECEIPT,
      settleWorkspace: async () => EMPTY_SYNC,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => ({
        sandbox: { workspaceRestoreRequired: false } as never,
        sandboxName: "settlement-recovery-resumed",
      }),
      pull: (async (_sandbox: unknown, _dir: string, opts: unknown) => {
        pulls.push(opts);
        return {
          count: 3,
          bytes: 12,
          deleted: 0,
          skipped: {},
          completion: "completed",
          changedPaths: ["index.html"],
          deletedPaths: [],
          failedPaths: [],
        } as never;
      }) as never,
      release: (async () => {}) as never,
    });

    expect(result).toEqual({ outcome: "settled" });
    expect(pulls).toHaveLength(1);
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  // #2200: a recreated runtime without base-snapshot provenance (and every
  // DigitalOcean runtime) never sets `workspaceRestoreRequired`, so the check
  // above cannot see it. The turn's own durable manifest can: it names what
  // the turn wrote, and the pull reports what the runtime still holds.
  const RECOVERED_RUNTIME = { sandbox: { workspaceRestoreRequired: false } as never, sandboxName: "recovered" };
  /** A complete pull from a runtime whose project tree holds no files at all. */
  const EMPTY_RUNTIME_PULL = async () => ({ ...(await COMPLETED_PULL()), sandboxProjectFiles: 0 });

  async function resumeOnRecoveredRuntime(
    pool: PgPool,
    turn: RepliedTurn,
    input: { receipt: WorkspaceSettlementReceipt; pull: () => Promise<unknown>; released?: unknown[] },
  ): Promise<SettlementRecoveryOutcome> {
    return resumeTurnSettlement({
      pool,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      taskId: turn.taskId,
      workspaceDir: "/tmp/settlement-recovery",
      chatContextRoot: null,
      snapshotId: null,
      receipt: input.receipt,
      settleWorkspace: async () => EMPTY_SYNC,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => RECOVERED_RUNTIME,
      pull: input.pull as never,
      release: (async (acq: unknown, options: unknown) => {
        input.released?.push({ acq, options });
      }) as never,
    });
  }

  function pendingReceiptFor(manifest: WorkspaceSettlementReceipt["projectFiles"]["manifest"]) {
    return buildWorkspaceSettlementReceipt({
      pull: PENDING_RECEIPT.pull,
      projectFiles: { ...PENDING_RECEIPT.projectFiles, manifest },
      publications: PENDING_RECEIPT.publications,
    });
  }

  test("a recovered runtime holding none of the files the turn wrote is not called saved", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    // The #2200 capture: the turn wrote and verified hello.txt, the worker died
    // in the settlement window, and the runtime recovery reached held an empty
    // project tree. The pull "succeeded" because an empty tree transfers cleanly.
    const released: unknown[] = [];
    const result = await resumeOnRecoveredRuntime(pool, turn, {
      receipt: pendingReceiptFor([{ path: "hello.txt", deleted: false, kind: "file" }]),
      pull: EMPTY_RUNTIME_PULL,
      released,
    });

    expect(result).toEqual({ outcome: "settlement_failed" });
    const settlement = await loadTurnSettlement(pool, turn);
    expect(settlement?.state).toBe("settlement_failed");
    expect(settlement?.receipt?.stage).toBe("failed");
    // Support gets a cause and the notice gets a support id, instead of the
    // silent "settled by recovery" the capture recorded.
    const diagnosis = await loadWorkspaceBridgeDiagnosis(pool, turn);
    expect(diagnosis?.primary).toMatchObject({
      direction: "pull",
      phase: "sandbox_runtime_reached",
      reason: "sandbox_workspace_empty",
    });
    expect(diagnosis?.supportId).toMatch(/^[0-9a-f]{16}$/);
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
    // The runtime holds nothing of the turn's, so retiring it loses nothing.
    expect(released).toEqual([{ acq: RECOVERED_RUNTIME, options: { permanent: true } }]);
  });

  test("a runtime that still holds the project settles although the pull had nothing new to copy", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    // The common crash window: the live pull already copied the turn's files to
    // the host, then the worker died before recording it. The recovery pull
    // finds nothing to change, yet nothing is lost, so this must stay settled.
    const result = await resumeOnRecoveredRuntime(pool, turn, {
      receipt: pendingReceiptFor([{ path: "hello.txt", deleted: false, kind: "file" }]),
      pull: async () => ({ ...(await COMPLETED_PULL()), sandboxProjectFiles: 1 }),
    });

    expect(result).toEqual({ outcome: "settled" });
    expect(await loadWorkspaceBridgeDiagnosis(pool, turn)).toBeNull();
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  test.each([
    ["wrote nothing", []],
    ["only deleted a file", [{ path: "old.txt", deleted: true, kind: "file" as const }]],
    ["only made a folder", [{ path: "empty", deleted: false, kind: "directory" as const }]],
  ])("a turn that %s settles even when the recovered runtime is empty", async (_label, manifest) => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    // No recorded file write means an empty tree proves no loss: a no-op turn
    // must never be reported as a failed save.
    const result = await resumeOnRecoveredRuntime(pool, turn, {
      receipt: pendingReceiptFor(manifest),
      pull: EMPTY_RUNTIME_PULL,
    });

    expect(result).toEqual({ outcome: "settled" });
    expect(await loadWorkspaceBridgeDiagnosis(pool, turn)).toBeNull();
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  test("a pull whose runtime contents are unknown keeps settling as before", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    // No complete sandbox manifest, no count: absence is not evidence of loss.
    const result = await resumeOnRecoveredRuntime(pool, turn, {
      receipt: pendingReceiptFor([{ path: "hello.txt", deleted: false, kind: "file" }]),
      pull: COMPLETED_PULL,
    });

    expect(result).toEqual({ outcome: "settled" });
    expect(await loadWorkspaceBridgeDiagnosis(pool, turn)).toBeNull();
  });

  test("a row that is not a real settlement fails closed before provider admission", async () => {
    // Regression: the claim decides whether a turn skips provider work
    // entirely, so it must validate the row's fields rather than its presence.
    // A pool returning an unrelated row previously produced a bogus
    // resume_settlement claim and silently swallowed the whole turn.
    const unrelated = {
      query: async () => ({ rows: [{ sandbox_name: null, team_id: null, created_by: null }] }),
    } as never;
    await expect(
      claimTurnSettlementResume(unrelated, { sessionId: randomUUID(), turnId: randomUUID() }),
    ).rejects.toBeInstanceOf(InvalidTurnSettlementRowError);
  });

  test("a settled turn is not resumed again by a later redelivery", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    await resume(pool, turn, COMPLETED_PULL);
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({ claim: "already_terminal", state: "settled" });
  });

  test("a resumed settlement takes the turn out of running on the session AND its task", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    expect(await readStatuses(pool, turn)).toEqual({ session: "running", task: TASK_IN_FLIGHT });

    expect(await resume(pool, turn, COMPLETED_PULL)).toEqual({ outcome: "settled" });

    // Settlement is the turn's second durable stage; finishing it is what makes
    // the turn over. Leaving `running` behind is what let the watchdog decide.
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  test("a settlement that could not complete still leaves a terminal session and task", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    const released: unknown[] = [];
    expect(
      await resume(
        pool,
        turn,
        async () => {
          throw new Error("bridge lost");
        },
        released,
      ),
    ).toEqual({ outcome: "settlement_failed" });

    // The reply stays visible and the notice explains the save; the lifecycle
    // still has to stop claiming the turn is in progress.
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
    expect(released).toEqual([{ acq: NOOP_SANDBOX, options: { permanent: true } }]);
  });

  test("indeterminate permanent retirement stays durable and retries exact destruction before terminal admission", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    await expect(
      resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: PENDING_RECEIPT,
        settleWorkspace: async () => EMPTY_SYNC,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => NOOP_SANDBOX,
        pull: COMPLETED_PULL as never,
        release: (async (_acq: unknown, options: unknown) => {
          expect(options).toEqual({ permanent: true });
          throw new Error("permanent destroy indeterminate");
        }) as never,
      }),
    ).rejects.toThrow("permanent destroy indeterminate");

    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_pending");
    expect(await readStatuses(pool, turn)).toEqual({ session: "running", task: TASK_IN_FLIGHT });
    const retry = await claimTurnSettlementResume(pool, turn);
    expect(retry).toMatchObject({ claim: "resume_settlement", resumeAttempts: 2 });
    if (retry.claim !== "resume_settlement") throw new Error(`unexpected claim: ${retry.claim}`);

    let reacquired = 0;
    let repulled = 0;
    let destroyed = 0;
    await expect(
      resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: retry.receipt,
        settleWorkspace: async () => EMPTY_SYNC,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          reacquired += 1;
          return NOOP_SANDBOX;
        },
        pull: (async () => {
          repulled += 1;
          return COMPLETED_PULL();
        }) as never,
        release: (async (_acq: unknown, options: unknown) => {
          expect(options).toEqual({ permanent: true });
          destroyed += 1;
        }) as never,
      }),
    ).resolves.toEqual({ outcome: "settled" });

    expect({ reacquired, repulled, destroyed }).toEqual({ reacquired: 1, repulled: 0, destroyed: 1 });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settled");
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  test("a failed status write leaves the turn claimable instead of terminal", async () => {
    // This is the whole reason the lifecycle is settled BEFORE the settlement
    // row. If the row went terminal first, a failed status write would strand a
    // finished turn on a `running` session that only the orphan watchdog ever
    // resolves — by contradicting it. Ordering makes the same failure a retry.
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);

    const released: unknown[] = [];
    await expect(
      resume(poolFailingStatement(pool, SESSION_AND_TASK_STATEMENT), turn, COMPLETED_PULL, released),
    ).rejects.toThrow(/Failed to finalize agent_session/);

    // finishTurnSettlement was never reached, so the row is still pending...
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_pending");
    // ...redelivery still owns the resume rather than acking a terminal turn...
    expect(await claimTurnSettlementResume(pool, turn)).toMatchObject({ claim: "resume_settlement" });
    // ...and nothing was half-written.
    expect(await readStatuses(pool, turn)).toEqual({ session: "running", task: TASK_IN_FLIGHT });
    // The sandbox is still released on the way out.
    expect(released).toHaveLength(1);
  });

  test("a later redelivery settles the turn the failed status write left pending", async () => {
    // The retry the ordering buys is worth nothing unless it actually closes.
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    await expect(
      resume(poolFailingStatement(pool, SESSION_AND_TASK_STATEMENT), turn, COMPLETED_PULL),
    ).rejects.toThrow();

    await claimTurnSettlementResume(pool, turn);
    expect(await resume(pool, turn, COMPLETED_PULL)).toEqual({ outcome: "settled" });
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
  });

  test("the orphan watchdog cannot contradict a turn recovery already settled", async () => {
    // The user-visible defect: recovery posted its calm "finished saving after
    // an interruption" notice, left the session `running`, and the watchdog
    // then wrote "The AI couldn't complete this request." above it — two
    // statements about one turn, both durable, in one transcript.
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    await resume(pool, turn, COMPLETED_PULL);

    const sweep = await recoverOrphanedAgentSessions(
      { pool, redis: forgetfulRedis(), logger: { info: () => undefined, error: () => undefined } },
      { minIdleMs: 0 },
    );

    expect(sweep.orphan_session_ids).not.toContain(turn.sessionId);
    expect(await readStatuses(pool, turn)).toEqual({ session: "idle", task: "completed" });
    const errors = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM agent_messages WHERE session_id = $1 AND message_type = 'error'`,
      [turn.sessionId],
    );
    expect(errors.rows[0]?.count).toBe("0");
  });

  test("a previous-base sandbox that settlement may never retire terminalizes instead of redelivering forever", async () => {
    // Production 2026-10-01: a base-snapshot repin left a chat's sandbox on the
    // old base. Settlement holds no replacement authority, so every acquire is
    // refused `unsafe`; the post-pull redelivery never charged an attempt and
    // looped about 7 times a second, waking a paid VM each time.
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    const run = (receipt: WorkspaceSettlementReceipt | undefined, acquireError: Error, acquires: { count: number }) =>
      resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: "snap-current-base",
        receipt,
        settleWorkspace: async () => EMPTY_SYNC,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          acquires.count += 1;
          throw new SandboxUnavailableError(acquireError);
        },
        pull: COMPLETED_PULL as never,
        release: (async () => {
          throw new Error("an unacquired sandbox must not be released");
        }) as never,
      });

    // A retryable refusal stays pending, and the redelivery that follows is
    // charged against the attempt budget even though it no longer owes a pull.
    const retryable = { count: 0 };
    await expect(
      run(PENDING_RECEIPT, new SandboxPersistentReplacementError("session owned by a live lease"), retryable),
    ).rejects.toThrow("Isolated sandbox unavailable");
    expect(retryable.count).toBe(2);
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_pending");
    const redelivery = await claimTurnSettlementResume(pool, turn);
    expect(redelivery).toMatchObject({ claim: "resume_settlement", resumeAttempts: 2 });
    if (redelivery.claim !== "resume_settlement") throw new Error(`unexpected claim: ${redelivery.claim}`);
    expect(redelivery.receipt?.pull.status).toBe("failed");

    const unsafe = { count: 0 };
    const refusal = new SandboxPersistentReplacementError("cannot retire concrete session", { disposition: "unsafe" });
    await expect(run(redelivery.receipt, refusal, unsafe)).resolves.toEqual({ outcome: "settlement_failed" });
    expect(unsafe.count).toBe(1);
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({
      claim: "already_terminal",
      state: "settlement_failed",
    });
  });

  test("an unsafe refusal on the owed pull terminalizes without a second acquire", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    let acquires = 0;
    await expect(
      resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: "snap-current-base",
        receipt: PENDING_RECEIPT,
        settleWorkspace: async () => EMPTY_SYNC,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          acquires += 1;
          throw new SandboxUnavailableError(
            new SandboxPersistentReplacementError("cannot retire concrete session", { disposition: "unsafe" }),
          );
        },
        pull: COMPLETED_PULL as never,
      }),
    ).resolves.toEqual({ outcome: "settlement_failed" });
    expect(acquires).toBe(1);
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
  });

  test("exhausted settlement terminalizes when retirement is refused as unsafe", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await expect(
      retireExhaustedTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        snapshotId: "snap-current-base",
        receipt: PENDING_RECEIPT,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          throw new SandboxUnavailableError(
            new SandboxPersistentReplacementError("cannot retire concrete session", { disposition: "unsafe" }),
          );
        },
      }),
    ).resolves.toEqual({ outcome: "settlement_failed" });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
  });

  test("exhausted settlement terminalizes even when retirement keeps failing", async () => {
    // Production 2026-10: one task logged ~3.5M acquire failures because a spent
    // budget still requeued every retirement failure. Exhaustion is final.
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await expect(
      retireExhaustedTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        snapshotId: "snap-current-base",
        receipt: PENDING_RECEIPT,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          throw new SandboxUnavailableError(new SandboxPersistentReplacementError("session owned by a live lease"));
        },
      }),
    ).resolves.toEqual({ outcome: "settlement_failed" });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
  });

  test("a deterministic acquire failure ends after the attempt cap with growing delays", async () => {
    // Production 2026-10: a resume that kept failing to acquire was requeued with
    // zero delay and stopped counting after the pull receipt, ~12.5k times per
    // sandbox. Every redelivery must count, back off, and end terminal.
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    let acquires = 0;
    const delays: number[] = [];
    const failingAcquire = async (): Promise<never> => {
      acquires += 1;
      throw new SandboxUnavailableError(new Error("Drive is not bootstrapped"));
    };
    for (let delivery = 0; delivery < MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS + 5; delivery++) {
      const claim = await claimTurnSettlementResume(pool, turn);
      if (claim.claim === "attempts_exhausted") {
        await retireExhaustedTurnSettlement({
          pool,
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          taskId: turn.taskId,
          snapshotId: null,
          ...(claim.receipt ? { receipt: claim.receipt } : {}),
          signal: AbortSignal.timeout(30_000),
          acquire: failingAcquire,
        });
        continue;
      }
      if (claim.claim !== "resume_settlement") break;
      await expect(
        resumeTurnSettlement({
          pool,
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          taskId: turn.taskId,
          workspaceDir: "/tmp/settlement-recovery",
          chatContextRoot: null,
          snapshotId: null,
          receipt: claim.receipt ?? PENDING_RECEIPT,
          settleWorkspace: async () => EMPTY_SYNC,
          signal: AbortSignal.timeout(30_000),
          acquire: failingAcquire,
          pull: COMPLETED_PULL as never,
        }),
      ).rejects.toThrow("Isolated sandbox unavailable");
      delays.push(settlementResumeRetryDelayMs(claim.resumeAttempts));
    }

    expect(delays).toHaveLength(MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS);
    expect(delays[0]).toBe(5_000);
    expect(delays.every((delay, index) => index === 0 || delay >= (delays[index - 1] as number))).toBe(true);
    expect(delays.at(-1)).toBe(10 * 60_000);
    // At most one acquire per pull plus one per retirement try, never a hot loop.
    expect(acquires).toBeLessThanOrEqual(2 * MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS + 1);
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
    expect(await readStatuses(pool, turn)).toEqual({ session: "error", task: "failed" });
  });

  test("an archived chat's settlement terminalizes in one pass without acquiring a VM", async () => {
    const pool = await getTestPool();
    const turn = await seedRepliedTurn(pool);
    await markTurnSettlementPending(pool, turn);
    await claimTurnSettlementResume(pool, turn);
    await pool.query(`UPDATE tasks SET archived_at = NOW() WHERE id = $1`, [turn.taskId]);
    let created = 0;
    await expect(
      resumeTurnSettlement({
        pool,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        taskId: turn.taskId,
        workspaceDir: "/tmp/settlement-recovery",
        chatContextRoot: null,
        snapshotId: null,
        receipt: PENDING_RECEIPT,
        settleWorkspace: async () => EMPTY_SYNC,
        signal: AbortSignal.timeout(30_000),
        acquire: async () => {
          await assertSettlementProjectActive(pool, turn.taskId);
          created += 1;
          return NOOP_SANDBOX;
        },
        pull: COMPLETED_PULL as never,
      }),
    ).resolves.toEqual({ outcome: "settlement_failed" });
    expect(created).toBe(0);
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_failed");
  });
});
