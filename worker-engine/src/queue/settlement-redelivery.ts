import type { Logger } from "@/shared/logger.ts";
import { projectVmLifecycleLockKey } from "./project-vm-lifecycle-lock.ts";
import {
  DIGITALOCEAN_RUNTIME_TURN_LOCK_WAIT_MS,
  projectTreeRuntimeTurnLockId,
  type RuntimeTurnLockClient,
  type RuntimeTurnLockLease,
  RuntimeTurnTryLockStatus,
  tryAcquireRuntimeAndProjectTurnLocks,
  vercelRuntimeTurnLockId,
} from "./runtime-turn-lock.ts";
import type { claimTurnSettlementResume } from "./turn-settlement-store.ts";

type SettlementClaim = Awaited<ReturnType<typeof claimTurnSettlementResume>>;
type ResumeClaim = Extract<SettlementClaim, { claim: "resume_settlement" }>;
type ExhaustedClaim = Extract<SettlementClaim, { claim: "attempts_exhausted" }>;

export type SettlementRedeliveryOutcome = "not_settling" | "settled" | "requeued" | "project_busy";

/** PostgreSQL's SQLSTATE for a lock wait cut short by `lock_timeout`. */
const LOCK_NOT_AVAILABLE = "55P03";

/**
 * A lock session whose `pg_advisory_lock` gives up after `waitMs`. The setting
 * is session-scoped, so the connection is always destroyed on release instead
 * of returning to the pool carrying it.
 */
async function connectWithLockTimeout(
  connect: () => Promise<RuntimeTurnLockClient>,
  waitMs: number,
): Promise<RuntimeTurnLockClient> {
  const client = await connect();
  try {
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [`${waitMs}ms`]);
  } catch (error) {
    client.release(true);
    throw error;
  }
  return { query: (sql, params) => client.query(sql, params), release: () => client.release(true) };
}

/**
 * Serialize and route one receipt-bearing redelivery without provider authority.
 *
 * The task lock identity deliberately reuses the existing Vercel runtime-turn
 * key, while the project key is the same rolling-compatible fence used by live
 * writers. Both keys are held on one PostgreSQL session during recovery.
 *
 * The project key is taken the way live turns take it for their save window: a
 * blocking `pg_advisory_lock` on the pinned session, so recovery queues in
 * PostgreSQL's FIFO line with sibling saves instead of polling a lock that is
 * always handed to a queued waiter first. The wait is bounded by `waitMs`;
 * past it the job requeues as `project_busy`.
 *
 * A Drive turn takes no project key, like its live settle: Files follows the
 * Drive row by row (compare-and-set), so the task key (no race with the same
 * chat's live turn) and the shared VM lifecycle key (no destroy underneath)
 * are all it needs.
 */
export async function handleSettlementRedelivery(input: {
  connect?: () => Promise<RuntimeTurnLockClient>;
  sessionId: string;
  taskId: string;
  projectId: string | null;
  /** Set for a project-mode chat on Vercel: recovery holds its shared VM's lifecycle key shared. */
  projectVmProjectId?: string | null;
  /** The project runs on its Drive: recovery settles from the Drive and takes no project tree key. */
  projectOnDrive: boolean;
  signal: AbortSignal;
  waitMs?: number;
  pollMs?: number;
  log: Pick<Logger, "info" | "warn" | "error">;
  claim(): Promise<SettlementClaim>;
  resume(claim: ResumeClaim): Promise<boolean>;
  /** False when the terminal bundle was not saved: the redelivery is retried, never acknowledged. */
  reconcileTerminal(state: "settled" | "settlement_failed" | "archived"): Promise<boolean>;
  terminalizeExhausted(claim: ExhaustedClaim): Promise<void>;
}): Promise<SettlementRedeliveryOutcome> {
  if (!input.connect) {
    input.log.warn("settlement recovery fence unavailable", {
      session_id: input.sessionId,
      task_id: input.taskId,
    });
    return "requeued";
  }
  const connect = input.connect;
  const waitMs = Math.max(1, input.waitMs ?? DIGITALOCEAN_RUNTIME_TURN_LOCK_WAIT_MS);
  const locks = await tryAcquireRuntimeAndProjectTurnLocks({
    connect: () => connectWithLockTimeout(connect, waitMs),
    runtimeServerId: vercelRuntimeTurnLockId(input.taskId),
    projectServerId: null,
    // A waiting drain or a running sleep owns the shared VM: back off like a busy project.
    sharedTryKey: input.projectVmProjectId ? projectVmLifecycleLockKey(input.projectVmProjectId) : null,
    signal: input.signal,
    waitMs,
    pollMs: input.pollMs,
  });
  // Only the shared VM lifecycle key reports Busy (a held task key throws at its wait limit).
  if (locks.status !== RuntimeTurnTryLockStatus.Acquired) {
    input.log.info("settlement project VM lifecycle busy; requeueing", {
      session_id: input.sessionId,
      task_id: input.taskId,
      project_id: input.projectId,
    });
    return "project_busy";
  }
  let projectLease: RuntimeTurnLockLease | null = null;
  try {
    if (!input.projectOnDrive) {
      projectLease = await locks.lockOnSession(projectTreeRuntimeTurnLockId(input.projectId ?? input.taskId));
    }
  } catch (error) {
    // A failed blocking acquire destroys the session, which releases the task key too.
    await locks.sharedTryLease?.release();
    await locks.runtimeLease?.release();
    if ((error as { code?: unknown } | null)?.code !== LOCK_NOT_AVAILABLE) throw error;
    input.log.info("settlement project-tree lease wait timed out; requeueing", {
      session_id: input.sessionId,
      task_id: input.taskId,
      project_id: input.projectId,
      wait_ms: waitMs,
    });
    return "project_busy";
  }
  try {
    const claim = await input.claim().catch((error) => {
      input.log.warn("settlement claim failed", { session_id: input.sessionId, error: String(error) });
      return null;
    });
    if (!claim) return "requeued";
    if (claim.claim === "not_settling") return "not_settling";
    if (claim.claim === "resume_settlement") {
      if (!(await input.resume(claim))) return "requeued";
      input.log.info("turn settlement resumed", {
        session_id: input.sessionId,
        task_id: input.taskId,
        resume_attempt: claim.resumeAttempts,
      });
      return "settled";
    }
    if (claim.claim === "already_terminal") {
      // The database claim contract never returns a pending row as terminal,
      // but the shared state union intentionally includes it for rolling-state
      // parsing. Fail closed if a malformed/stale claim crosses that boundary.
      if (claim.state === "settlement_pending") return "requeued";
      if (!(await input.reconcileTerminal(claim.state))) {
        input.log.warn("turn settlement terminal reconciliation not saved; requeueing", {
          session_id: input.sessionId,
          task_id: input.taskId,
        });
        return "requeued";
      }
      input.log.info("turn settlement not resumable", {
        session_id: input.sessionId,
        task_id: input.taskId,
        claim: claim.claim,
      });
      return "settled";
    }
    try {
      await input.terminalizeExhausted(claim);
    } catch (error) {
      input.log.error("exhausted turn settlement could not be terminalized", {
        session_id: input.sessionId,
        task_id: input.taskId,
        error: String(error),
      });
      return "requeued";
    }
    input.log.error("turn settlement resume attempts exhausted; terminalized as failed", {
      session_id: input.sessionId,
      task_id: input.taskId,
    });
    return "settled";
  } finally {
    await projectLease?.release();
    await locks.sharedTryLease?.release();
    await locks.runtimeLease?.release();
  }
}
