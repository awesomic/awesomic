/**
 * Ending the sandbox a turn left `deferred` once nothing will redeliver it (#2509).
 *
 * A turn whose `finish` ran before its work was saved parks the chat's warm
 * lease `deferred`, bound to that turn, for the redelivery that would save it.
 * Three paths end such a turn and acknowledge its job, so that redelivery never
 * comes:
 *
 *   - a user Stop that escaped `runOne` (`user-stop-settlement.ts`);
 *   - the final delivery: a refused replay, an exhausted delivery budget, or
 *     durable retry evidence rejecting the redelivery (`settleFinalDelivery`);
 *   - a redelivery the queued-delivery guard skips because the person stopped
 *     the turn or a newer message superseded it (`agent-worker.ts`).
 *
 * Nothing else ended that lease, so every later message in the chat was refused
 * `deferred_turn_identity_mismatch` until the worker restarted. All three end it
 * here, through one turn-fenced owner path. A skipped delivery that still owes
 * its save ends its lease through the settlement recovery's own finish instead;
 * only one whose settlement row vanished mid-delivery (its session was deleted)
 * is acknowledged with neither.
 *
 * A turn that still owes its workspace save (`settlement_pending`), or whose
 * settlement row cannot be read, keeps the sandbox: destroying it would destroy
 * files nothing has saved. Where the job is handed back (a Stop that owes its
 * save, a skip whose row cannot be read) the settlement recovery later saves
 * from that sandbox. Where the job is acknowledged anyway (the final delivery,
 * a Stop whose row cannot be read) nothing resumes that save and the chat stays
 * refused until the worker restarts: the price of never destroying unsaved
 * files, paid only on those narrow paths.
 */

import type { TaskSandboxIdleParkingFacts } from "@/sandbox/task-sandbox-idle-eligibility.ts";
import { SandboxLeaseBusyError, type SandboxWarmLeaseManager } from "@/sandbox/warm-lease.ts";
import type { FinalDeliverySettlement } from "./agent-turn-failure-cause.ts";
import {
  settleTurnTerminally,
  type TurnTerminalSettlementContext,
  type TurnTerminalSettlementResult,
} from "./terminal-session-settlement.ts";
import type { QueueJob } from "./types.ts";

export interface SettledTurnLeaseLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface SettledTurnLeaseDeps {
  log: SettledTurnLeaseLogger;
  /** The per-chat warm lease manager whose `finish` may have left this turn's sandbox `deferred`. */
  leaseManager: Pick<SandboxWarmLeaseManager, "finishDeferredSettlement">;
  /** True when this turn durably owes a workspace save (`settlement_pending`). */
  settlementOwed(turn: { sessionId: string; turnId: string }): Promise<boolean>;
}

export interface SettledTurn {
  sessionId: string;
  taskId: string;
  /** The turn's root user message: the identity its lease was bound to. */
  messageId: string;
}

/**
 * The facts logged on the retirement's finish decision; a permanent retirement
 * destroys whatever they say. The turn is over (its Stop, its final delivery,
 * or the newer message that superseded it ended it) and no workspace save is
 * owed (checked before retiring). A lease reaches `deferred` only after
 * `finish` ruled out an uncontained provider process or provider login (those
 * take the containment path instead).
 */
const SETTLED_TURN_FACTS: TaskSandboxIdleParkingFacts = {
  phase: "settled",
  durableReceiptPersisted: false,
  durableTerminalSettlement: true,
  providerProcessContained: true,
  providerAuthContained: true,
};

/**
 * Whether the turn still owes its workspace save. `"unknown"` when the row could
 * not be read: callers treat that as "maybe", never as "no".
 */
export async function readSettledTurnSaveOwed(
  deps: SettledTurnLeaseDeps,
  turn: SettledTurn,
  turnLabel: string,
): Promise<boolean | "unknown"> {
  return deps
    .settlementOwed({ sessionId: turn.sessionId, turnId: turn.messageId })
    .catch((readError: unknown): "unknown" => {
      deps.log.error(`could not read whether a ${turnLabel} owes its save`, {
        session_id: turn.sessionId,
        error: String(readError),
      });
      return "unknown";
    });
}

/**
 * Retire the sandbox this exact turn left `deferred`, through the permanent
 * settlement retirement an exhausted settlement uses. Call it only once nothing
 * will redeliver the turn and it provably owes no workspace save. It is retired
 * rather than parked: nothing proved a workspace receipt for it, so it must not
 * be handed to the next message as clean.
 *
 * Fenced by the turn id, so it never touches a lease a newer turn owns or one a
 * settlement recovery adopted (`settling`). A failure leaves the lease with the
 * manager's own retry (fail closed) and never un-settles the turn.
 */
export async function retireSettledTurnLease(
  deps: SettledTurnLeaseDeps,
  turn: SettledTurn,
  turnLabel: string,
): Promise<void> {
  try {
    const outcome = await deps.leaseManager.finishDeferredSettlement?.(
      { sessionId: turn.sessionId, taskId: turn.taskId, turnId: turn.messageId },
      SETTLED_TURN_FACTS,
      { permanent: true },
    );
    if (outcome && outcome !== "not_owned") {
      deps.log.info(`retired the sandbox a ${turnLabel} retained`, {
        session_id: turn.sessionId,
        task_id: turn.taskId,
        outcome,
      });
    }
  } catch (error) {
    // The lease moved on mid-retirement (the reaper or a shutdown took it): its
    // current owner ends it, so this is not a failure.
    if (error instanceof SandboxLeaseBusyError) {
      deps.log.info(`the sandbox a ${turnLabel} retained changed owner before retirement`, {
        session_id: turn.sessionId,
        task_id: turn.taskId,
      });
      return;
    }
    deps.log.error(`could not retire the sandbox a ${turnLabel} retained`, {
      session_id: turn.sessionId,
      task_id: turn.taskId,
      error: String(error),
    });
  }
}

const FINAL_DELIVERY_TURN = "turn settled by its final delivery";

/**
 * Settle a turn through its final delivery and, once that is durable, end the
 * sandbox it left `deferred` unless it still owes its workspace save. Every
 * `final_delivery` settlement goes through here, so no final delivery can leave
 * the chat's next message refused.
 */
export async function settleFinalDelivery(
  deps: SettledTurnLeaseDeps & { context: TurnTerminalSettlementContext },
  job: QueueJob,
  settlement: FinalDeliverySettlement,
): Promise<TurnTerminalSettlementResult> {
  const result = await settleTurnTerminally(deps.context, { kind: "final_delivery", job, settlement });
  const { sessionId, taskId, messageId } = job.payload as Partial<Record<keyof SettledTurn, unknown>>;
  // Only a durable settlement ends the lease: a NACKed one redelivers, and that
  // redelivery is the lease's owner. The final delivery itself refuses a job
  // without these ids, so they are always present on a durable result.
  if (!result.ackSafe || typeof sessionId !== "string" || typeof taskId !== "string" || typeof messageId !== "string") {
    return result;
  }
  const turn = { sessionId, taskId, messageId };
  if ((await readSettledTurnSaveOwed(deps, turn, FINAL_DELIVERY_TURN)) === false) {
    await retireSettledTurnLease(deps, turn, FINAL_DELIVERY_TURN);
  }
  return result;
}
