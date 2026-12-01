/**
 * Settling the crash that is really a user's Stop.
 *
 * Sandbox acquisition runs on the turn's own signal and rejects with
 * `signal.reason`, so a Stop pressed inside the acquire window — after the last
 * pre-provider abort check — leaves `runOne` as a thrown error rather than a
 * clean cancellation. `isTerminalOnFirstDelivery` knows only replay refusals and
 * deterministic restore failures, so that crash is handed back for another
 * delivery; by then `agent/interrupts.ts` has dropped the tombstone that would
 * re-abort the replay, and the turn the user stopped runs again from scratch.
 *
 * This settles it as `pre_provider_abort` with NO error, which is the
 * `interrupted` status. The terminal-on-first-delivery path is deliberately not
 * reused: it settles through `final_delivery`, which writes push `failed`,
 * session `error` and the final-attempt error message — the same "Failed" the
 * user is trying to avoid, only sooner.
 *
 * Settling here also owes the chat its sandbox back (#2509). The turn's own
 * `finish` already ran: a turn whose provider had started (a Stop during a
 * vanished-sandbox recovery; a Stop during a provider reconnect used to throw
 * here too) parks its warm lease `deferred`, bound to this turn, for exactly
 * the redelivery this settlement replaces. Nothing else ended that lease, so
 * every later message in the chat was refused `deferred_turn_identity_mismatch`.
 * The turn-fenced retirement is shared with the final delivery
 * (`settled-turn-lease.ts`).
 *
 * It lives beside the worker rather than inside it because `agent-worker.ts` is
 * far past the large-file threshold, so this responsibility is wired in rather
 * than grown there.
 */

import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";
import { isUserStopAbortCrash } from "./agent-turn-crash-disposition.ts";
import { readSettledTurnSaveOwed, retireSettledTurnLease, type SettledTurnLeaseDeps } from "./settled-turn-lease.ts";
import { settleTurnTerminally, type TurnTerminalSettlementContext } from "./terminal-session-settlement.ts";
import type { TurnDisposition } from "./turn-disposition.ts";

export interface UserStopSettlementDeps extends SettledTurnLeaseDeps {
  context: TurnTerminalSettlementContext;
  settle?: typeof settleTurnTerminally;
}

const USER_STOPPED_TURN = "user-stopped turn";

/**
 * Returns a `settled` disposition when this crash is the user's own Stop, and
 * the untouched `crashed` disposition in every other case — including a genuine
 * failure that merely happened on a stopped turn, which still owes its existing
 * redelivery so a pending settlement can be resumed.
 */
export async function settleUserStoppedTurnCrash(
  deps: UserStopSettlementDeps,
  payload: Pick<AgentTurnJobPayload, "sessionId" | "taskId" | "messageId">,
  signal: AbortSignal,
  error: unknown,
): Promise<TurnDisposition> {
  if (!isUserStopAbortCrash(signal, error)) return { kind: "crashed", error };
  // A turn that durably owes its workspace save keeps its redelivery: that is
  // what resumes the save from the retained sandbox (settlement redelivery, no
  // provider rerun). Settling it here would abandon the save and its files.
  const owed = await readSettledTurnSaveOwed(deps, payload, USER_STOPPED_TURN);
  if (owed === true) {
    deps.log.info("user-stopped turn still owes its workspace save; leaving it to the settlement redelivery", {
      session_id: payload.sessionId,
      task_id: payload.taskId,
    });
    return { kind: "crashed", error };
  }
  deps.log.info("agent turn crashed under a user stop; settling it instead of redelivering", {
    session_id: payload.sessionId,
    task_id: payload.taskId,
    error: String(error),
  });
  const settle = deps.settle ?? settleTurnTerminally;
  try {
    const receipt = await settle(deps.context, {
      kind: "pre_provider_abort",
      sessionId: payload.sessionId,
      taskId: payload.taskId,
      turnId: payload.messageId,
    });
    if (!receipt.ackSafe) throw new Error("User-stop terminal bundle is not durable");
    // An unreadable row still settles the Stop durably — a plain retry would
    // revive a stopped turn — but proves nothing about an owed save, so the
    // retained sandbox is kept rather than retired. Nothing redelivers this
    // job, so its owed save (if any) is not resumed and the chat can stay
    // refused until the worker restarts: the price of never destroying files
    // on a read error, paid only when that read fails.
    if (owed === false) await retireSettledTurnLease(deps, payload, USER_STOPPED_TURN);
    return { kind: "settled" };
  } catch (settlementError) {
    deps.log.error("failed to settle a user-stopped agent turn", {
      session_id: payload.sessionId,
      error: String(settlementError),
    });
    return { kind: "crashed", error };
  }
}

/**
 * What a settled turn's terminal status should be, and whether a Cursor
 * spend-estimate write failure may influence it.
 *
 * A user Stop settles `interrupted` whatever that internal bookkeeping did:
 * letting it through would settle the turn `error` and show "Failed" for a stop
 * the user asked for — and only on the Cursor route, since no other provider
 * records an estimate. Every other abort reason keeps its existing meaning.
 */
export function resolveStoppedTurnOutcome(input: {
  /**
   * Read here, at the moment of the decision — never a boolean captured earlier.
   * The Cursor spend-estimate flush this guards is awaited, so a Stop pressed
   * while it was in flight is invisible to any earlier snapshot, and the turn
   * would settle `error` on exactly the route this exists to protect.
   */
  isUserStopped: () => boolean;
  cursorEstimateRecordError: Error | null;
  budgetPauseRequested: boolean;
  budgetPaused: boolean;
  isIntentionalInterruption: (budgetStopped: boolean) => boolean;
}): { estimateRecordError: Error | null; budgetStopped: boolean; interrupted: boolean } {
  const userStopped = input.isUserStopped();
  const estimateRecordError = userStopped ? null : input.cursorEstimateRecordError;
  const budgetStopped = !estimateRecordError && (input.budgetPauseRequested || input.budgetPaused);
  return {
    estimateRecordError,
    budgetStopped,
    interrupted: userStopped || (!estimateRecordError && input.isIntentionalInterruption(budgetStopped)),
  };
}
