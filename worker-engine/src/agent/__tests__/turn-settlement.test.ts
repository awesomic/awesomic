import { describe, expect, test } from "bun:test";
import {
  PROVIDER_OPERATIONAL_FAILURE_KINDS,
  ProviderObservedError,
  ProviderOperationalError,
} from "../providers/normalized-event.ts";
import { settleTurn, TurnSettlementTracker } from "../turn-settlement.ts";

describe("settleTurn", () => {
  test("pins the provider operational failure allowlist", () => {
    expect(PROVIDER_OPERATIONAL_FAILURE_KINDS).toEqual(["runtime", "transport", "unavailable", "no_progress"]);
  });

  test.each([
    {
      name: "completed provider turn",
      input: {
        productOutcome: "completed",
        safetyGuardOutcome: "clear",
        providerObserved: true,
        providerRunStarted: true,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "truthful needs_work product result",
      input: {
        productOutcome: "needs_work",
        safetyGuardOutcome: "clear",
        providerObserved: true,
        providerRunStarted: true,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "post-provider sync failure",
      input: {
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerObserved: true,
        providerRunStarted: true,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "post-provider repair enqueue failure",
      input: {
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerObserved: true,
        providerRunStarted: true,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "pre-provider failure",
      input: {
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerObserved: false,
        providerRunStarted: false,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "interrupt before provider contact",
      input: {
        productOutcome: "not_settled",
        safetyGuardOutcome: "interrupted",
        providerObserved: false,
        providerRunStarted: false,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "interrupt after provider contact",
      input: {
        productOutcome: "not_settled",
        safetyGuardOutcome: "interrupted",
        providerObserved: true,
        providerRunStarted: true,
        providerOperationalFailureKind: null,
      },
    },
    {
      name: "budget pause before provider contact",
      input: {
        productOutcome: "not_settled",
        safetyGuardOutcome: "budget_paused",
        providerObserved: false,
        providerRunStarted: false,
        providerOperationalFailureKind: null,
      },
    },
  ] as const)("$name keeps product, safety, and provider outcomes independent", ({ input }) => {
    expect(settleTurn(input)).toEqual({
      productOutcome: input.productOutcome,
      safetyGuardOutcome: input.safetyGuardOutcome,
      providerOperational: {
        observed: input.providerObserved,
        runStarted: input.providerRunStarted,
        failureKind: null,
      },
    });
  });

  test.each([
    "runtime",
    "transport",
    "unavailable",
    "no_progress",
  ] as const)("accepts trusted %s operational failure metadata after provider contact", (failureKind) => {
    expect(
      settleTurn({
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerObserved: true,
        providerRunStarted: true,
        providerOperationalFailureKind: failureKind,
      }),
    ).toEqual({
      productOutcome: "failed",
      safetyGuardOutcome: "clear",
      providerOperational: { observed: true, runStarted: true, failureKind },
    });
  });

  test("rejects operational failure metadata when no provider was observed", () => {
    expect(() =>
      settleTurn({
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerObserved: false,
        providerRunStarted: false,
        providerOperationalFailureKind: "transport",
      }),
    ).toThrow("requires an observed provider");
  });

  test("rejects provider observation without a started provider run", () => {
    expect(() =>
      settleTurn({
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerObserved: true,
        providerRunStarted: false,
        providerOperationalFailureKind: null,
      }),
    ).toThrow("requires a started provider run");
  });

  test("ignores the synthetic Cursor start until trusted control flow observes provider output", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({
      type: "session.started",
      provider: "cursor",
      providerSessionId: null,
    });

    expect(tracker.settlement().providerOperational).toEqual({
      observed: false,
      runStarted: true,
      failureKind: null,
    });

    tracker.observeProviderEvent({
      type: "session.error",
      message: "model rejected the request",
      recoverable: true,
    });
    expect(tracker.settlement()).toEqual({
      productOutcome: "failed",
      safetyGuardOutcome: "clear",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
  });

  // Cross-sibling regression (AGENTS.md): a worker-owned deadline is not adapter
  // evidence, so the cause it reports cannot depend on which provider was
  // streaming. `fail()` used to discard the kind for every provider but Cursor.
  for (const provider of ["claude", "codex", "opencode"] as const) {
    test(`records a worker-owned failure kind for ${provider}, not only for cursor`, () => {
      const tracker = new TurnSettlementTracker(provider);
      tracker.observeProviderEvent({ type: "session.started", provider, providerSessionId: null });
      tracker.fail("no_progress");

      expect(tracker.settlement()).toEqual({
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerOperational: { observed: true, runStarted: true, failureKind: "no_progress" },
      });
    });
  }

  // Cursor is in this list now. `settleTurn` throws on a failure kind without an
  // observed provider, so a turn that died before the provider said anything
  // stays unobserved and uncaused here for EVERY provider; those turns are still
  // classified by the prose rule in `api/routes/admin-error-causes.ts`. The
  // started run is recorded separately, because `classifyProviderFailure`
  // (`queue/turn-failure.ts`) needs it to refuse a blind redelivery of a turn
  // whose provider run was already live.
  for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
    test(`does not invent ${provider} provider contact when a worker-owned deadline fires before any provider output`, () => {
      const tracker = new TurnSettlementTracker(provider);
      tracker.fail("no_progress");

      expect(tracker.settlement()).toEqual({
        productOutcome: "failed",
        safetyGuardOutcome: "clear",
        providerOperational: { observed: false, runStarted: true, failureKind: null },
      });
    });
  }

  test("distinguishes generic observed adapter failures from trusted operational adapter failures", () => {
    const generic = new TurnSettlementTracker("cursor");
    generic.failWithError(new ProviderObservedError("cursor-agent exited 2"));
    expect(generic.settlement().providerOperational).toEqual({
      observed: true,
      runStarted: true,
      failureKind: null,
    });

    const operational = new TurnSettlementTracker("cursor");
    operational.failWithError(new ProviderOperationalError("transport", "detached logs failed"));
    expect(operational.settlement().providerOperational).toEqual({
      observed: true,
      runStarted: true,
      failureKind: "transport",
    });
  });

  test("interrupt after a completed provider turn preserves the product outcome", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.completed" });
    tracker.interrupt();

    expect(tracker.settlement()).toEqual({
      productOutcome: "completed",
      safetyGuardOutcome: "interrupted",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
  });
});
