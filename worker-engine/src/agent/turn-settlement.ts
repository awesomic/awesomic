import type { AgentProviderId } from "@/shared/types/events.ts";
import {
  isProviderObservedError,
  isProviderOperationalError,
  type NormalizedEvent,
  type ProviderOperationalFailureKind,
} from "./providers/normalized-event.ts";
import type { ProviderHealthObservation } from "./session-finalize.ts";

export const TURN_PRODUCT_OUTCOMES = ["completed", "needs_work", "failed", "not_settled"] as const;
export type TurnProductOutcome = (typeof TURN_PRODUCT_OUTCOMES)[number];

export const TURN_SAFETY_GUARD_OUTCOMES = ["clear", "interrupted", "budget_paused"] as const;
export type TurnSafetyGuardOutcome = (typeof TURN_SAFETY_GUARD_OUTCOMES)[number];

export interface TurnSettlement {
  productOutcome: TurnProductOutcome;
  safetyGuardOutcome: TurnSafetyGuardOutcome;
  providerOperational: {
    /**
     * The provider produced evidence we may attribute its HEALTH to. This is the
     * only fact that may reach `agent_sessions.provider_observed_at` /
     * `provider_operational_failure_kind`, and therefore the Cursor routing
     * circuit-breaker (`monitoring/cursor/health.ts`).
     */
    observed: boolean;
    /**
     * The provider RUN was launched, whether or not it ever said anything. This
     * is not health evidence — it is the "is this failure proven to precede the
     * provider?" fact that `classifyProviderFailure` (`queue/turn-failure.ts`)
     * needs to decide whether a blind redelivery is still safe.
     */
    runStarted: boolean;
    failureKind: ProviderOperationalFailureKind | null;
  };
}

export interface SettleTurnInput {
  productOutcome: TurnProductOutcome;
  safetyGuardOutcome: TurnSafetyGuardOutcome;
  providerObserved: boolean;
  providerRunStarted: boolean;
  providerOperationalFailureKind: ProviderOperationalFailureKind | null;
}

/**
 * Keeps product truth, safety control, and provider health independent.
 * In particular, a product `needs_work` outcome is an observed healthy provider
 * turn, while failures before provider contact remain unobserved.
 *
 * Provider health and delivery-retry safety are two different questions and get
 * two different fields. Answering the retry question with the health flag is how
 * a Vercel Sandbox failure that happened BEFORE Cursor ever ran ended up
 * recorded as a Cursor provider failure, suppressing Cursor for ten minutes and
 * moving the user's retry onto a different provider (issue #1797: a runtime fact
 * must never change the route).
 */
export function settleTurn(input: SettleTurnInput): TurnSettlement {
  if (input.providerObserved && !input.providerRunStarted) {
    throw new Error("Provider observation requires a started provider run.");
  }
  if (!input.providerObserved && input.providerOperationalFailureKind !== null) {
    throw new Error("Provider operational failure metadata requires an observed provider.");
  }
  return {
    productOutcome: input.productOutcome,
    safetyGuardOutcome: input.safetyGuardOutcome,
    providerOperational: {
      observed: input.providerObserved,
      runStarted: input.providerRunStarted,
      failureKind: input.providerOperationalFailureKind,
    },
  };
}

/**
 * The provider-health write a settlement authorizes, or `undefined` when it
 * authorizes none.
 *
 * The sole producer of the `providerObservation` the worker hands to
 * `finalizeSessionAndTask` / `finalizePushTerminalTransition`. `undefined` there
 * means "preserve", so an unobserved turn leaves both health columns untouched
 * — it neither reports a provider failure it cannot attribute nor writes a
 * healthy observation that would close someone else's real one.
 */
export function providerHealthObservationFor(
  settlement: TurnSettlement | undefined,
): ProviderHealthObservation | undefined {
  if (settlement?.providerOperational.observed !== true) return undefined;
  return { failureKind: settlement.providerOperational.failureKind };
}

/**
 * Mutable per-turn tracker owned by loop control flow. It consumes only internal
 * normalized events and adapter marker errors; callers cannot derive provider
 * health from public transcript payloads or raw error text.
 */
export class TurnSettlementTracker {
  private productOutcome: TurnProductOutcome = "not_settled";
  private safetyGuardOutcome: TurnSafetyGuardOutcome;
  private providerObserved = false;
  private providerRunStarted = false;
  private providerOperationalFailureKind: ProviderOperationalFailureKind | null = null;
  private cursorSessionStartCount = 0;

  constructor(
    private readonly provider: AgentProviderId,
    initiallyInterrupted = false,
  ) {
    this.safetyGuardOutcome = initiallyInterrupted ? "interrupted" : "clear";
  }

  observeProviderEvent(event: NormalizedEvent): void {
    // Any normalized event can only come from a launched provider run — Cursor's
    // synthetic first `session.started` included. That start is deliberately not
    // health evidence (below), but it is proof the run began.
    this.providerRunStarted = true;
    if (this.provider === "cursor" && event.type === "session.started") {
      this.cursorSessionStartCount++;
      if (this.cursorSessionStartCount > 1) this.providerObserved = true;
    } else {
      this.providerObserved = true;
    }

    if (event.type === "session.completed") {
      this.productOutcome = "completed";
      return;
    }
    if (event.type === "session.budget_exceeded") {
      this.productOutcome = "not_settled";
      this.safetyGuardOutcome = "budget_paused";
      return;
    }
    if (event.type === "session.error") {
      this.productOutcome = "failed";
      if (this.provider === "cursor" && event.operationalFailureKind !== undefined) {
        this.providerObserved = true;
        this.providerOperationalFailureKind ??= event.operationalFailureKind;
      }
    }
  }

  fail(operationalFailureKind: ProviderOperationalFailureKind | null = null): void {
    this.productOutcome = "failed";
    if (operationalFailureKind === null) return;
    // A non-null kind here comes only from the worker-owned idle deadline in
    // `agent/loop.ts`, and that timer is first armed on the line after
    // `runProviderTurn` hands back a live run. So the run HAD started — for
    // every provider, with no adapter evidence involved.
    this.providerRunStarted = true;
    // Every provider records the cause the same way — the deadline is our own
    // clock, not adapter evidence, so there is no reason they should only be
    // attributable for one provider. What is NOT borrowed is provider contact:
    // `settleTurn` rejects a failure kind without an observed provider. A turn
    // that died before the provider said anything therefore stays null here and
    // is classified by the prose rule in `api/routes/admin-error-causes.ts`.
    //
    // Cursor used to be exempt: it promoted itself to observed so that the
    // failure kind stuck. That borrowed the health flag to answer the
    // delivery-retry question, and the cost was the incident in issue #1797 — a
    // Vercel Sandbox failure with no Cursor output at all was recorded as a
    // Cursor provider failure, which suppressed Cursor and rerouted the user's
    // retry. `providerRunStarted` now answers the retry question on its own, so
    // health attribution can stay honest.
    if (this.providerObserved) this.providerOperationalFailureKind ??= operationalFailureKind;
  }

  failWithError(error: unknown): void {
    this.productOutcome = "failed";
    if (this.provider !== "cursor" || !isProviderObservedError(error)) return;
    // The adapter proved it heard from the provider, so the run started too.
    this.providerRunStarted = true;
    this.providerObserved = true;
    if (isProviderOperationalError(error)) {
      this.providerOperationalFailureKind ??= error.kind;
    }
  }

  interrupt(): void {
    if (this.safetyGuardOutcome === "clear") this.safetyGuardOutcome = "interrupted";
  }

  settlement(): TurnSettlement {
    return settleTurn({
      productOutcome: this.productOutcome,
      safetyGuardOutcome: this.safetyGuardOutcome,
      providerObserved: this.providerObserved,
      providerRunStarted: this.providerRunStarted,
      providerOperationalFailureKind: this.providerOperationalFailureKind,
    });
  }
}
