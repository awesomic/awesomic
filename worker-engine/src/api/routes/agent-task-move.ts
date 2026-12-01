import { syncLegacyTaskWorkItem } from "@/tasks/work-item-dual-write.ts";

/**
 * `POST /tasks/:taskId/agent-move` — a person placing an AI task on the My Tasks board.
 *
 * A talent task's move is a Marketplace mutation the Marketplace decides. An AI task's column
 * is `tasks.status` (`api/task-home-column.ts`), so this route writes it: On hold, Active and
 * Done store `on_hold`, `review` and `completed`. The choice holds until the agent works
 * again; the session-driven writes enforce that (`sessionTaskStatusWriteGuardSql`).
 *
 * Parking or closing a task also stops the work: a person who moves a running task to On hold
 * or Done means it, and a turn left alive would keep spending tokens on a task nobody waits
 * for. The stop reuses `interruptAgentSessionTurn`, the lifecycle the Stop button uses, after
 * this route authorizes the *task* rather than a session. Anyone who can edit the task may
 * move it, including staff acting as the customer.
 */

import type { PoolClient } from "pg";
import { isRemixPlanContext, OPEN_BRIEF_PLAN_STATUSES } from "@/agent/brief-planner/planning-progress.ts";
import { AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION } from "@/agent/session-finalize.ts";
import { billingHoldConflict } from "@/agent/task-billing-hold.ts";
import { TASK_STATUS_IN_FLIGHT } from "@/agent/task-status-sync.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { requireTaskEditor } from "@/api/middleware/require-owner.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import {
  type AgentInterruptDeps,
  type AgentTurnRouteDeps,
  interruptAgentSessionTurn,
} from "@/api/routes/agent-interrupt.ts";
import type { TaskStatus } from "@/api/task-db.ts";
import { columnStopsAgent, personTaskStatusForColumn } from "@/api/task-home-column.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { agentTaskHomeColumn } from "@/marketplace/home-projection.ts";
import { parseHomeColumn } from "@/marketplace/human-task-request.ts";
import { ConflictError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";

const MOVE_MAX_BYTES = 256;
const log = createLogger("agent-task-move");

/** A talent task has no agent to place; the board routes those moves to the Marketplace. */
const AGENT_TASK_SOURCE_ERROR = "Only AI agent tasks can be moved here";
/**
 * A Memory transfer is purged by its task reaching `completed` (migration 261's trigger), so
 * a move to Done before the transfer turn ran would delete the source it has not read yet.
 * The task waits for the transfer to finish instead.
 */
const TRANSFER_PENDING_MOVE_ERROR = "This task is still moving your Memory. Move it once that finishes.";

interface AgentTaskMoveDeps {
  pool: PgPool;
  interrupts: AgentInterruptDeps;
}

/** One claimed turn: the session plus the nonce its claim wrote. A reclaim of the same session is a new turn. */
interface LiveTurn {
  id: string;
  claim_nonce: string | null;
}

/** The latest live turn of a task, as a lateral/subquery body over `$taskId` and `$liveStatuses`. */
const LATEST_LIVE_TURN_SQL = (taskId: string, liveStatuses: string) => `
  SELECT id, provider_options ->> '${AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION}' AS claim_nonce
    FROM agent_sessions
   WHERE task_id = ${taskId} AND status = ANY(${liveStatuses}::text[])
   ORDER BY created_at DESC
   LIMIT 1`;

/**
 * Session statuses where a turn still owns the task. Parking or closing one of these stops
 * the work. `compacting` is left out on purpose: the Stop lifecycle lets a compaction finish
 * (it is not a task turn), so asking it to stop would only report a stop that never happens.
 */
const LIVE_SESSION_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "awaiting_user"]);

async function readAgentTaskForMove(pool: PgPool, taskId: string) {
  const result = await pool.query<{
    source: string;
    status: string;
    hold_reason: string | null;
    session_id: string | null;
    claim_nonce: string | null;
    transfer_pending: boolean;
    open_brief_plan: { submission_context: unknown } | null;
  }>(
    `SELECT t.source, t.status, t.hold_reason, s.id AS session_id, s.claim_nonce,
            (SELECT jsonb_build_object('submission_context', plan.submission_context) FROM task_brief_plans plan
              WHERE plan.task_id = t.id AND plan.status = ANY($3::text[])) AS open_brief_plan,
            EXISTS (
              SELECT 1 FROM memory_transfer_actions action
               WHERE action.task_id = t.id AND action.completed_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM agent_sessions failed
                    WHERE failed.id = action.session_id AND failed.status = 'error'
                 )
            ) AS transfer_pending
       FROM tasks t
       LEFT JOIN LATERAL (${LATEST_LIVE_TURN_SQL("t.id", "$2")}) s ON true
      WHERE t.id = $1`,
    [taskId, [...LIVE_SESSION_STATUSES], [...OPEN_BRIEF_PLAN_STATUSES]],
  );
  const row = result.rows[0];
  if (!row) return null;
  const openPlan = row.open_brief_plan ? { remix: isRemixPlanContext(row.open_brief_plan.submission_context) } : null;
  return { ...row, column: agentTaskHomeColumn({ status: row.status, openPlan, holdReason: row.hold_reason }) };
}

/** Stop one live turn through the Stop lifecycle. Best effort: see the call site. */
async function stopLiveTurn(deps: AgentTaskMoveDeps, taskId: string, sessionId: string | null): Promise<boolean> {
  if (!sessionId) return false;
  // Best effort by design: the column is the person's decision and must land even if the
  // provider is already gone. A failed stop lets the turn finish on its own, which costs
  // tokens but never moves the card: its settlement no longer finds `running` to replace.
  const outcome = await interruptAgentSessionTurn(deps.interrupts, sessionId).catch((error: unknown) => {
    log.warn("a person parked a task whose turn was still live; interrupt failed", {
      task_id: taskId,
      session_id: sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  // A live abort, or a turn on another worker that the Stop lifecycle settled itself.
  return outcome?.interrupted === true || outcome?.status === "interrupted";
}

/**
 * Write the person's status under the task row lock every turn claim takes, and return the
 * task's live session as it stands under that lock (or `null` when none is live).
 */
async function writePersonStatus(
  pool: PgPool,
  taskId: string,
  status: TaskStatus,
  actorUserId: string,
  assertLocked?: LockedTaskCheck,
): Promise<LiveTurn | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [taskId]);
    await assertLocked?.(client);
    // Active is where a running task already is: a turn claimed since the first read keeps its
    // `running`, the in-flight marker its claim release and settlement rely on. A task held
    // for billing since that read stays in On hold.
    await client.query(
      `UPDATE tasks SET status = $1, updated_at = now()
        WHERE id = $2 AND status <> $1 AND NOT ($1 = 'review' AND status = '${TASK_STATUS_IN_FLIGHT}')
          AND (hold_reason IS NULL OR $1 = 'on_hold')`,
      [status, taskId],
    );
    await syncLegacyTaskWorkItem(client, taskId, actorUserId, { stage: true, personStage: true });
    const session = await client.query<LiveTurn>(LATEST_LIVE_TURN_SQL("$1", "$2"), [
      taskId,
      [...LIVE_SESSION_STATUSES],
    ]);
    await client.query("COMMIT");
    return session.rows[0] ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Runs under the task row lock, before the status is written; throwing refuses the write. */
export type LockedTaskCheck = (client: Pick<PoolClient, "query">) => Promise<void>;

export interface PersonTaskStatusInput {
  taskId: string;
  status: TaskStatus;
  actorUserId: string;
  /** On hold and Done stop a live turn; Active never starts or stops one. */
  stops: boolean;
  /** The live turn the caller already read, if any; read here when absent. */
  turn?: { id: string | null; claim_nonce: string | null };
  assertLocked?: LockedTaskCheck;
}

/**
 * A person's status for a task, with the work stopped when the status means "stop": the AI
 * task's board move and a Talent draft's hold both land here, so both stop a live turn the
 * same way and a turn claimed while they stop it is caught under the task lock.
 */
export async function placePersonTaskStatus(
  deps: AgentTaskMoveDeps,
  input: PersonTaskStatusInput,
): Promise<{ interrupted: boolean }> {
  const { taskId, status, actorUserId, stops, assertLocked } = input;
  let turn = input.turn;
  if (!turn) {
    const latest = await deps.pool.query<LiveTurn>(LATEST_LIVE_TURN_SQL("$1", "$2"), [
      taskId,
      [...LIVE_SESSION_STATUSES],
    ]);
    turn = latest.rows[0] ?? { id: null, claim_nonce: null };
  }
  // Stop first, then write: the stop settles the turn as `review` over `running`, and
  // the person's status lands after it.
  let interrupted = stops ? await stopLiveTurn(deps, taskId, turn.id) : false;

  // A message or a scheduled run can claim a turn between that read and this write, on a
  // new session or by reclaiming the same one (a new claim nonce). The status is written
  // under the same task lock every claim takes and the turn is read again under it: a turn
  // claimed in between is stopped too, and the status written once more, because that
  // claim wrote `running` and its stop settled it.
  const live = await writePersonStatus(deps.pool, taskId, status, actorUserId, assertLocked);
  if (stops && live && (live.id !== turn.id || live.claim_nonce !== turn.claim_nonce)) {
    interrupted = (await stopLiveTurn(deps, taskId, live.id)) || interrupted;
    await writePersonStatus(deps.pool, taskId, status, actorUserId, assertLocked);
  }
  return { interrupted };
}

/** What a caller outside the agent routes needs: the writer, bound to the interrupt lifecycle. */
export type PlacePersonTaskStatus = (input: PersonTaskStatusInput) => Promise<{ interrupted: boolean }>;

/** The writer bound to a server's session store and interrupts; `null` where Stop is not mounted. */
export function createPersonTaskStatusPlacer(deps: AgentTurnRouteDeps): PlacePersonTaskStatus | null {
  if (!deps.agentSessionStore || !deps.agentInterruptRegistry) return null;
  const bound = moveDeps(deps, deps.agentSessionStore, deps.agentInterruptRegistry);
  return (input) => placePersonTaskStatus(bound, input);
}

function moveDeps(
  deps: AgentTurnRouteDeps,
  store: NonNullable<AgentTurnRouteDeps["agentSessionStore"]>,
  interrupts: NonNullable<AgentTurnRouteDeps["agentInterruptRegistry"]>,
): AgentTaskMoveDeps {
  return {
    pool: deps.pool,
    interrupts: { store, interrupts, stopPublisher: deps.redis, bus: deps.chatEventBus },
  };
}

export function createAgentTaskMoveHandler(deps: AgentTaskMoveDeps) {
  return async function handleAgentTaskMove(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("taskId must be a valid UUID");
    const raw = await readJsonBody<Record<string, unknown>>(req, { maxBytes: MOVE_MAX_BYTES });
    const column = parseHomeColumn(raw.column);
    await requireTaskEditor(deps.pool, taskId, ctx);

    const task = await readAgentTaskForMove(deps.pool, taskId);
    if (!task) throw new NotFoundError("Task", taskId);
    if (task.source !== "agent") throw new ValidationError(AGENT_TASK_SOURCE_ERROR);
    const stops = columnStopsAgent(column);
    // On hold would stop the transfer turn and Done could purge its source unread. A transfer
    // whose turn failed purges nothing (migration 261 needs an idle session), so it never blocks.
    if (stops && task.transfer_pending) throw new ConflictError(TRANSFER_PENDING_MOVE_ERROR);
    // A task waiting for a plan stays in On hold until "Start task" runs it.
    if (task.hold_reason !== null && column !== "on_hold") throw billingHoldConflict();
    // Already there: nothing to write. This is also what keeps a running task in Active
    // `running`, the marker the engine relies on while a turn is in flight. A task the brief
    // planner waits on shows in Active, so moving it On hold writes `on_hold` and that wins. A
    // planning remix is already `completed`, so Done writes nothing and the answer says Active.
    if (task.column === column) {
      return jsonResponse({ column, interrupted: false });
    }

    const status = personTaskStatusForColumn(column);
    const { interrupted } = await placePersonTaskStatus(deps, {
      taskId,
      status,
      actorUserId: ctx.userId,
      stops,
      turn: { id: task.session_id, claim_nonce: task.claim_nonce },
    });

    const after = await readAgentTaskForMove(deps.pool, taskId);
    return jsonResponse({
      column: after?.column ?? agentTaskHomeColumn({ status, openPlan: null, holdReason: null }),
      interrupted,
    });
  };
}

/**
 * The route's mounting, beside its handler. Mounted only where the session store and the
 * interrupt registry exist, like Stop, because parking or closing a task stops its turn.
 */
export function createAgentTaskMoveRouteEntries(deps: AgentTurnRouteDeps): RouteEntry<AuthContext>[] {
  if (!deps.agentSessionStore || !deps.agentInterruptRegistry) return [];
  const move = createAgentTaskMoveHandler(moveDeps(deps, deps.agentSessionStore, deps.agentInterruptRegistry));
  return [
    {
      id: "tasks.agent-move",
      method: "POST",
      path: "/tasks/:taskId(uuid)/agent-move",
      access: "auth",
      handler: (req, routeCtx) =>
        withErrorHandler(deps.withAuth((authedReq, ctx) => move(authedReq, routeCtx.params.taskId ?? "", ctx)))(req),
    },
  ];
}
