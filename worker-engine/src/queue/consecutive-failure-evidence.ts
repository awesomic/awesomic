/**
 * Runs of failures across turns, and what an aborted attempt left behind.
 *
 * A single failure is handled by its own delivery; a *streak* is a different
 * product signal — it is what tells a session to stop retrying and ask the user
 * instead of failing repeatedly in front of them.
 * `deriveTurnFailureStreakOutcome` decides whether an attempt even counts:
 * an interrupted turn records nothing (the user stopped it, that is not a
 * failure), neither does a personal account's provider limit (the person's
 * own plan refusing further work), and a failure that still needs work resets
 * the streak rather than continuing it.
 *
 * Distinct from its neighbours: `agent-turn-failure-cause.ts` names one turn's
 * cause and `turn-failure.ts` decides whether to re-run one delivery. Only this
 * file looks across turns.
 *
 * `readAbortedAttemptEvidence` covers the other half — an attempt that ended
 * without settling — so the transcript still shows what the attempt produced
 * rather than a gap the next turn has to guess at.
 */
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import {
  AGENT_TURN_FAILURE_CAUSES,
  type AgentEventEnvelope,
  type AgentTurnFailureCause,
  TURN_FAILURE_STREAK_CONTINUED,
  TURN_FAILURE_STREAK_RESET,
  type TurnFailureStreakOutcome,
} from "@/shared/types/events.ts";

const KNOWN_CAUSES = new Set<string>(AGENT_TURN_FAILURE_CAUSES);

/**
 * The failure-streak effect of one settled turn, decided once from the same
 * three facts `agent-worker.ts` settles a turn on.
 *
 * `recorded: false` is a user interrupt or a personal provider limit: the
 * settlement skips `recordTurnOutcome` entirely, so the streak is neither reset
 * nor extended. A limit is the person's own plan refusing further work, not a
 * runaway turn the guard exists to stop; counting it would let three resends
 * during one limit archive a healthy chat. It records nothing rather than
 * resetting, so a limit between real failures cannot launder a genuine streak.
 * Otherwise `failed` is exactly what `recordTurnOutcome` receives — a
 * `needs_work` finalization is a quality outcome, not a failed execution
 * attempt, so it resets the streak like any success.
 *
 * The settlement calls this once and uses the result for both the store write
 * and the `failure_streak` marker on its terminal lifecycle envelope, so
 * `readAbortedAttemptEvidence` below reads back the boundary the store actually
 * recorded instead of guessing one from a lifecycle `status` that cannot carry
 * it (see `TURN_FAILURE_STREAK_RESET`).
 */
export function deriveTurnFailureStreakOutcome(settlement: {
  interrupted: boolean;
  personalProviderLimit: boolean;
  failed: boolean;
  needsWork: boolean;
}): { recorded: false } | { recorded: true; failed: boolean; marker: TurnFailureStreakOutcome } {
  if (settlement.interrupted || settlement.personalProviderLimit) return { recorded: false };
  const failed = settlement.failed && !settlement.needsWork;
  return { recorded: true, failed, marker: failed ? TURN_FAILURE_STREAK_CONTINUED : TURN_FAILURE_STREAK_RESET };
}

/** A turn that ended because the person's own subscription account hit its provider limit. */
export function isPersonalProviderLimit(
  error: unknown,
  selection: Pick<ProviderAuthSelectionRow, "auth_source"> | null | undefined,
): boolean {
  return (
    error instanceof ProviderSubscriptionTurnError &&
    error.code === ProviderSubscriptionErrorCode.ProviderLimit &&
    selection?.auth_source === "user_subscription"
  );
}

/**
 * How a settlement records its attempt in the transcript.
 *
 * There is exactly ONE shape, deliberately: a durable write the settlement must
 * complete before the counter may move. The union this replaced offered a
 * `kind: "none"` counter-only alternative, and a caller that can *say* "I leave
 * no transcript row" is a caller that can count an attempt the breaker's
 * evidence scan will never be able to delimit. That option is gone from the
 * type, so no call site can reach it again.
 *
 * `stamp` receives `undefined` for a user interrupt or a personal provider
 * limit, which record no outcome at all and so must stay transparent to the evidence scan — it is still
 * awaited, because the row it writes is part of the same transcript.
 */
export interface TurnFailureStreakEvidence {
  stamp: (marker: TurnFailureStreakOutcome | undefined) => Promise<void>;
}

/**
 * Move a session's consecutive-failure streak. **The only way to do so.**
 *
 * The durable counter and the transcript marker are two separate writes, and
 * every defect in this area has been the two drifting apart — a settlement
 * counted without leaving evidence, or evidence that disagreed with what was
 * counted. Deriving the outcome, stamping the marker, and moving the counter
 * therefore happen in one place, and no caller may reach `recordTurnOutcome`
 * on its own.
 *
 * Ordering, and what a crash between the two writes leaves behind: the
 * transcript marker is stamped BEFORE the counter moves, and the counter moves
 * ONLY once that write has resolved. A process death (or a failed write) can
 * therefore leave a marker with no count — the breaker trips one attempt later
 * and still finds every boundary it needs — but it can never leave a count with
 * no marker. That asymmetry is the whole point: an uncounted attempt costs one
 * extra retry, a counted attempt with no boundary costs the incident its cause,
 * because `readAbortedAttemptEvidence` cannot tell where such a streak began.
 *
 * A marker write that rejects is therefore terminal for this settlement: the
 * counter is not touched and `false` is returned, exactly as if the process had
 * died at that instant.
 *
 * Returns whether an outcome was recorded — a user interrupt or a personal
 * provider limit records none, and neither does a settlement whose marker never
 * became durable.
 */
export async function settleTurnFailureStreak(input: {
  sessionId: string;
  settlement: { interrupted: boolean; personalProviderLimit: boolean; failed: boolean; needsWork: boolean };
  evidence: TurnFailureStreakEvidence;
  recordTurnOutcome: (sessionId: string, outcome: { failed: boolean }) => Promise<unknown>;
  onError: (stage: "marker" | "counter", error: unknown) => void;
}): Promise<boolean> {
  const outcome = deriveTurnFailureStreakOutcome(input.settlement);
  try {
    await input.evidence.stamp(outcome.recorded ? outcome.marker : undefined);
  } catch (error) {
    // Fail closed. The attempt goes uncounted rather than counted without a
    // boundary; see the ordering note above for why that residue is the safe one.
    input.onError("marker", error);
    return false;
  }
  if (!outcome.recorded) return false;
  try {
    await input.recordTurnOutcome(input.sessionId, { failed: outcome.failed });
  } catch (error) {
    input.onError("counter", error);
  }
  return true;
}

export interface AbortedAttemptEvidence {
  /**
   * Distinct causes recorded by the attempts the breaker aborted on, oldest
   * first. Empty when none of them was attributed.
   */
  distinctCauses: AgentTurnFailureCause[];
  /**
   * The cause the stop row carries. The most recent attributed attempt — which
   * is also THE shared cause whenever the attempts agree, so the two cases in
   * issue #1870's criterion collapse into one rule rather than two branches.
   */
  causeCode?: AgentTurnFailureCause;
}

/**
 * Recover the causes of the attempts the consecutive-failure circuit breaker is
 * about to abort on, from the attempts' own persisted error rows — or, for an
 * attempt that died before the run and so wrote no error row, from the
 * `cause_code` on its `failure_streak` marker.
 *
 * Why this exists: the breaker replaced N failed attempts with one generic
 * "stopped after N consecutive failed attempts" row that carried no cause at
 * all, so the only terminal, user-visible record of the incident named nothing
 * the designer or the error KPI could act on. Production 2026-08-13 (#1870):
 * all three breaker rows in five days were unattributed while the attempts
 * underneath them each recorded `provider_replay_refused`. The evidence was
 * never missing — the breaker just did not read it.
 *
 * Pure over already-loaded envelopes so it can be tested without a database and
 * without the worker.
 *
 * The scan walks backwards and stops at the last settlement that RESET the
 * streak, so an older, already-recovered streak can never lend this one its
 * causes. That boundary is the settlement's own recorded `failure_streak`
 * marker, never the lifecycle `status`: the breaker trips on pickup, so the
 * capped turn's `queued` admission envelope is already the newest lifecycle in
 * the transcript, and reading `status` would stop the scan on it and report
 * nothing at all. It then keeps at most `maxAttempts` attributed rows — the
 * breaker's own failure count — because one attempt can persist more than one
 * error row, and because a transcript written before the marker existed has no
 * boundary to find.
 */
export function readAbortedAttemptEvidence(
  messages: readonly AgentEventEnvelope[],
  maxAttempts: number,
): AbortedAttemptEvidence {
  const recentFirst: AgentTurnFailureCause[] = [];
  const limit = Number.isSafeInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 0;
  // Bound the scan by ATTEMPTS, not by attributed rows. Counting collected
  // causes reads the streak wrong on a transcript written before the
  // `failure_streak` marker existed: two current failures that recorded no
  // `cause_code` contribute nothing to the count, so the walk continues past
  // them into an older, already-recovered streak and reports ITS cause — the
  // exact mis-attribution this module exists to remove. An attempt boundary is
  // any settled turn outcome, which is precisely where `failure_streak` is
  // written (a `queued` admission and a user interrupt record no outcome and
  // carry nothing), so a legacy transcript stops at the cap and reports only
  // what the capped attempts themselves recorded.
  let attemptsSeen = 0;
  // One attempt can record its cause more than once — several error rows, or a
  // pre-run marker plus the final delivery's error row — so the attempt bound
  // does not by itself cap how many causes are kept. A repeat of the cause just
  // kept adds nothing to either result, so it never spends one of the slots.
  const keepCause = (cause: unknown): void => {
    if (recentFirst.length >= limit || recentFirst.at(-1) === cause) return;
    if (typeof cause === "string" && KNOWN_CAUSES.has(cause)) recentFirst.push(cause as AgentTurnFailureCause);
  };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const envelope = messages[index];
    if (!envelope) continue;
    const content = envelope.content;
    if (content.type === "lifecycle") {
      if (content.failure_streak !== undefined) {
        if (content.failure_streak === TURN_FAILURE_STREAK_RESET) break;
        if (attemptsSeen >= limit) break;
        attemptsSeen += 1;
        // A pre-run failure persists no error row while a redelivery remains,
        // so its marker is that attempt's only record of why it failed.
        keepCause(content.cause_code);
        continue;
      }
      // A session that straddles the deploy has recorded outcomes on its recent
      // turns and none on its older ones, so the attempt boundary above runs
      // out before the unmarked history does. Once every capped attempt has
      // been crossed, that attempt's own admission ends the walk: `queued` is
      // read here as what it is — a TURN boundary — never as a streak boundary,
      // which is the mistake an earlier revision of this module made.
      if (content.status === "queued" && limit > 0 && attemptsSeen >= limit) break;
      continue;
    }
    if (envelope.message_type !== "error" || content.type !== "error") continue;
    keepCause(content.cause_code);
  }
  // A transcript written before the `failure_streak` marker existed offers no
  // attempt boundary at all, so nothing above can tell this streak's failures
  // from an older, already-recovered one. Report nothing rather than risk
  // lending the breaker a stale cause: unattributed is the status quo this
  // change improves on, mis-attributed is strictly worse than it.
  if (attemptsSeen === 0) return { distinctCauses: [] };
  const distinctCauses = [...new Set(recentFirst)].reverse();
  const causeCode = recentFirst[0];
  return causeCode ? { distinctCauses, causeCode } : { distinctCauses };
}
