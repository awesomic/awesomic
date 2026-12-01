import { syncLegacyTaskWorkItem, withWorkItemTransaction } from "@/tasks/work-item-dual-write.ts";
/**
 * Bridge the v2 agent-session lifecycle to the persisted `tasks.status`
 * column.
 *
 * The v2 chat loop tracks state on `agent_sessions.status`
 * (idle / running / awaiting_user / interrupted / error / archived) but
 * historically never mirrored it back onto `tasks.status`. The result:
 * a generation that ran and finished left its task stuck at `draft`
 * (prod-e2e 2026-05-26, P1-6) — the inbox/list filters and the UI status
 * derivation (`ui/src/lib/task-status.ts`, which has no `idle` case and no
 * v2 run row to fall back on) then showed a completed result as a draft.
 *
 * `agentSessionStatusToTaskStatus` is the single source of truth for the
 * mapping. Callers apply it at the *semantic* transition points where the
 * session status is unambiguous — claim/start, worker terminal, orphan
 * recovery — NOT inside `AgentSessionStore.setStatus`, because some
 * `setStatus("idle")` calls are pre-turn rollbacks (enqueue/persist
 * failure) where the work never ran and the task must NOT flip to
 * `completed`.
 */

import type { TaskStatus } from "@/api/task-db.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentSessionStatus } from "@/shared/types/events.ts";

const log = createLogger("task-status-sync");

/** The task status that means "a session is driving this task right now". */
export const TASK_STATUS_IN_FLIGHT: TaskStatus = "running";

/**
 * Where a task lands when the session driving it is archived while the task
 * still reads {@link TASK_STATUS_IN_FLIGHT}.
 *
 * The mapping below returns `null` for `archived` because the status carries no
 * task-level signal on its own — a provider/failure-limit replacement archives
 * the old session and claims a fresh one for the same task inside a single
 * transaction, and that successor owns the task status. But
 * `agent_sessions_one_active_per_task` (migration 083) is a unique index over
 * `task_id WHERE status <> 'archived'`, so that successor cannot already exist
 * when the archive lands: archiving leaves nothing driving the task. A task
 * still marked in-flight at that point would claim work in progress forever.
 *
 * `failed` is the honest terminal: the archived generation did not produce a
 * result. It is the same value `error` maps to, and matches what the runaway
 * guard — today's only archiving finalizer — already tells the user.
 */
export const ARCHIVED_SESSION_TASK_TERMINAL_STATUS: TaskStatus = "failed";

/**
 * Map an agent-session lifecycle status to the persisted task status.
 *
 * Returns `null` when the session status carries no meaningful task-level
 * signal (`archived` — the session was superseded; a fresh session will
 * drive the task), so callers can skip the write instead of clobbering a
 * status owned by another session. Settling an archived session's abandoned
 * task is a separate, guarded rule; see
 * {@link ARCHIVED_SESSION_TASK_TERMINAL_STATUS}.
 */
export function agentSessionStatusToTaskStatus(status: AgentSessionStatus): TaskStatus | null {
  switch (status) {
    // Waiting in the worker queue is still in progress from the task's POV —
    // map to `running` so a queued turn isn't shown as a draft/idle task
    // (P1-5). The UI distinguishes queued from running off the session status.
    case "queued":
    case "running":
    case "compacting":
    // A turn awaiting a user answer is still in progress, not finished.
    case "awaiting_user":
      return TASK_STATUS_IN_FLIGHT;
    // Turn finished cleanly — the artifact is ready.
    case "idle":
      return "completed";
    // User-initiated stop: the partial work is still the user's, so the task
    // stays in Active (`review`, a person's Active column in
    // `api/task-home-column.ts`) until they mark it done or move it.
    case "interrupted":
      return "review";
    case "error":
      return "failed";
    case "archived":
      return null;
  }
}

/**
 * The `WHERE` predicate every session-driven `tasks.status` write carries, so a
 * person's My Tasks column holds until the agent works again.
 *
 * A session writes the task status at two kinds of moments:
 * - a turn starting (`running`): always written. The agent working again (a new
 *   message, a scheduled run, Retry) takes the card back, whatever column a
 *   person chose.
 * - a turn settling (`completed`, `failed`, or `review` for a Stop): written only over `running`. A
 *   person who moved the task while it was in flight already replaced
 *   `running` with their column, so the settlement of the turn they stopped
 *   leaves it alone instead of dragging the card to Done.
 *
 * Every turn that starts writes `running` before it settles: the claim does
 * (`session.ts`, `session-retry.ts`), and the worker's turn start does again
 * (`agent-worker.ts`, `transitionTurnNonterminally`) for turns enqueued without
 * a claim, such as a Memory transfer. So an unmoved task always settles. A turn
 * refused before it starts leaves the task status it found.
 *
 * @param next SQL expression for the status being written: a bound parameter
 *   (`$5::text`) or a literal.
 */
export function sessionTaskStatusWriteGuardSql(next: string): string {
  return `(${next} = '${TASK_STATUS_IN_FLIGHT}' OR status = '${TASK_STATUS_IN_FLIGHT}')`;
}

/**
 * Where an assigned task goes when its agent's turn settles: back to Active (`review`,
 * a person's Active column in `api/task-home-column.ts`), never Done or Failed. A task
 * assigned to a teammate (`tasks.assigned_to`, `POST /teammate-tasks`) is a person's
 * work, so only a person moves it out of Active; the agent's outcome shows on the card
 * through the live session state.
 */
export const ASSIGNED_TASK_SETTLED_STATUS = "review";

/**
 * The value a session-driven write sets: `next`, except that a settling turn returns an
 * assigned task to {@link ASSIGNED_TASK_SETTLED_STATUS}. A turn starting still writes
 * `running` for every task, so the claim and the question handoff keep their meaning.
 *
 * @param next SQL expression for the status being written, as for
 *   {@link sessionTaskStatusWriteGuardSql}.
 */
export function sessionTaskStatusValueSql(next: string): string {
  return `CASE WHEN assigned_to IS NOT NULL AND ${next} <> '${TASK_STATUS_IN_FLIGHT}' THEN '${ASSIGNED_TASK_SETTLED_STATUS}' ELSE ${next} END`;
}

/**
 * Apply {@link agentSessionStatusToTaskStatus} to `tasks.status`.
 *
 * Best-effort and idempotent: it only writes when the mapped value differs
 * from the current row (avoids redundant `updated_at` churn) and never
 * throws into the caller's hot path — task-status mirroring must not fail a
 * turn or a recovery sweep. No-ops when the status carries no signal.
 *
 * The guard compares the value the write actually stores, not the session's raw
 * status: an assigned task settles to {@link ASSIGNED_TASK_SETTLED_STATUS}, so a
 * redelivered terminal sync finds `review` already there and leaves `updated_at`
 * alone.
 */
export async function syncTaskStatusFromSession(
  pool: PgPool,
  taskId: string,
  sessionStatus: AgentSessionStatus,
): Promise<void> {
  const next = agentSessionStatusToTaskStatus(sessionStatus);
  if (next === null) return;
  try {
    await withWorkItemTransaction(pool, async (db) => {
      const changed = await db.query(
        `UPDATE tasks SET status = ${sessionTaskStatusValueSql("$1::text")}, updated_at = now()
        WHERE id = $2 AND status <> ${sessionTaskStatusValueSql("$1::text")} AND ${sessionTaskStatusWriteGuardSql("$1::text")}`,
        [next, taskId],
      );
      if (changed.rowCount) await syncLegacyTaskWorkItem(db, taskId, null, { settled: true });
    });
  } catch (err: unknown) {
    log.warn("failed to mirror agent-session status onto task", {
      task_id: taskId,
      session_status: sessionStatus,
      task_status: next,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
