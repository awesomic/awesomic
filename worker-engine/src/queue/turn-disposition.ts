import type { ProviderAccountContentionDeferredError } from "./provider-account-contention.ts";

/**
 * Why a delivery owned no durable state. Closed on purpose: adding a producer
 * means widening this union, which shows up in review as its own line rather
 * than as one more silent `return`. Keep it that way — an open `string` here
 * gives back exactly the freedom this union removed.
 */
export type NoDurableStateReason =
  /** No `agent_sessions` row: `store.getById` missed, so nothing can be settled. */
  | "session_missing"
  /**
   * The interrupt registry refused the turn — its task is tombstoned or its
   * session was already interrupted. The terminal write belongs to the deletion
   * or to the interrupted turn, not to this redelivery.
   */
  | "registry_refused";

export const NO_DURABLE_STATE_REASONS = [
  "session_missing",
  "registry_refused",
] as const satisfies readonly NoDurableStateReason[];

/**
 * Complete result of one claimed agent-turn delivery.
 *
 * Each variant carries every value the exhaustive queue owner needs to select
 * and perform its one legal ACK, NACK, or defer action.
 */
export type TurnDisposition =
  | { kind: "settled" }
  | { kind: "requeued"; delayMs?: number; authoritativeTaskId?: string }
  | { kind: "deferred"; mode: "personal_codex"; error: ProviderAccountContentionDeferredError }
  | { kind: "deferred"; mode: "task_drain" }
  /**
   * A follow-up sent after Stop waits, uncharged, until the stopped turn
   * unregisters; a skipped delivery waits the same way until whether it owes a
   * save can be read.
   */
  | { kind: "deferred"; mode: "stop_unwind" }
  | { kind: "deferred"; mode: "project_lock"; delayMs: number }
  /** A later delivery waits, uncharged, while the session's claim names an earlier queued one. */
  | { kind: "deferred"; mode: "earlier_turn"; delayMs: number }
  /**
   * Nothing was written because this delivery owned nothing to write. It is the
   * only variant whose ACK rests on an invariant rather than on a durable row,
   * so it is the only one that can re-open the stranded-`queued` failure this
   * union exists to close. Both legal producers are cases where no session
   * state belongs to this worker: the session row does not exist, or the
   * interrupt registry refused the turn because its task is already tombstoned
   * or its session was already interrupted — there the terminal write belongs
   * to the deletion or to the interrupted turn, not to this redelivery.
   *
   * A delivery that leaves a live session non-terminal is `settled` through
   * `settleTurnTerminally`, `requeued`, or `crashed`. Never this.
   */
  | { kind: "no_durable_state"; reason: NoDurableStateReason }
  | { kind: "crashed"; error: unknown };

export const TURN_DISPOSITION_KINDS = [
  "settled",
  "requeued",
  "deferred",
  "no_durable_state",
  "crashed",
] as const satisfies readonly TurnDisposition["kind"][];

export type TurnDispositionVisitor<Result> = {
  [Kind in TurnDisposition["kind"]]: (disposition: Extract<TurnDisposition, { kind: Kind }>) => Result;
};

function unhandledTurnDisposition(disposition: never): never {
  const kind = (disposition as { kind?: unknown }).kind;
  throw new Error(`Unhandled turn disposition: ${String(kind)}`);
}

/** Dispatch a disposition while making every queue action compile-time exhaustive. */
export function visitTurnDisposition<Result>(
  disposition: TurnDisposition,
  visitor: TurnDispositionVisitor<Result>,
): Result {
  switch (disposition.kind) {
    case "settled":
      return visitor.settled(disposition);
    case "requeued":
      return visitor.requeued(disposition);
    case "deferred":
      return visitor.deferred(disposition);
    case "no_durable_state":
      return visitor.no_durable_state(disposition);
    case "crashed":
      return visitor.crashed(disposition);
  }
  return unhandledTurnDisposition(disposition);
}
