/**
 * Regression for issue #1797: an operational runtime failure must never change
 * the ROUTE.
 *
 * The production incident: Vercel Sandbox acquisition failed BEFORE Cursor ever
 * executed, the turn settled carrying a Cursor `provider_operational_failure_kind`
 * anyway, `isCursorExecutionSuppressed` therefore reported Cursor unhealthy for
 * ten minutes, and `resolveCursorOperationalRetryFallback` moved the user's retry
 * off Cursor onto a different provider. A runtime fact silently re-routed a turn.
 *
 * This file walks the whole chain in one place, in the order production walks it:
 *
 *   TurnSettlementTracker  ->  providerHealthObservationFor  ->  (durable write)
 *                          ->  classifyProviderFailure       ->  (delivery retry)
 *                          ->  resolveCursorOperationalRetryFallback (the route)
 *
 * The one hop it cannot execute is the SQL in between. That hop is closed
 * elsewhere and stays closed: `providerHealthObservationFor` returning undefined
 * makes the worker pass `providerObservation: undefined`, which both durable
 * writers in `agent/session-finalize.ts` translate to "preserve" — so the row
 * keeps `provider_observed_at` NULL, and `monitoring/cursor/health.ts` filters
 * `provider_observed_at IS NOT NULL`. Migration 185's test pins both the index
 * and the `provider_operational_failure_kind IS NULL OR provider_observed_at IS
 * NOT NULL` check constraint.
 *
 * LANE: this file lives under `src/queue/__tests__` on purpose. The `agent` and
 * `api` areas are excluded wholesale from the Worker suites step in
 * `.github/workflows/tests.yml`, so a copy of these cases next to
 * `turn-settlement.ts` would run in no CI lane at all. `queue` runs, and a test
 * file's lane follows its own path, not its imports'.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
} from "@/agent/message-execution-context.ts";
import { ProviderOperationalError } from "@/agent/providers/normalized-event.ts";
import { providerHealthObservationFor, TurnSettlementTracker } from "@/agent/turn-settlement.ts";
import { type AgentMessageRetrySource, resolveCursorOperationalRetryFallback } from "@/api/lib/agent-message-retry.ts";
import { classifyProviderFailure } from "@/queue/turn-failure.ts";

/** The idle/elapsed deadline error text `agent/loop.ts` produces. */
const DEADLINE_ERROR = new Error("Agent turn made no progress for 300000ms; aborting the provider stream.");

/** A Cursor turn the user asked to run on Cursor's `gemini-3.1-pro` route. */
const CURSOR_RETRY_SOURCE: AgentMessageRetrySource = {
  messageId: "11111111-2222-4333-8444-555555555555",
  sessionId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
  provider: "cursor",
  model: "cursor/gemini-3.1-pro",
  content: "make the hero section bolder",
  skillIds: [],
  skillPlacements: [],
  attachments: [],
  executionContext: {
    // Effective route: the turn ran on Cursor. Requested route: what the user
    // actually chose. Only the requested pair may ever win a reroute.
    provider: "cursor",
    model: "cursor/gemini-3.1-pro",
    [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: "claude",
    [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]: "claude-opus-4-1",
  },
};

describe("a runtime failure before the provider ran never becomes provider health", () => {
  test("a Cursor turn whose sandbox died before any output records no failure kind", () => {
    // Cursor's cursor-agent announces a synthetic session before it has reached
    // the provider, which is why the tracker refuses to count that first
    // `session.started` as contact. Then the sandbox wedges: nothing else ever
    // arrives and the worker's own idle deadline ends the turn.
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: null });
    tracker.fail("no_progress");

    const settlement = tracker.settlement();
    expect(settlement.providerOperational).toEqual({
      observed: false,
      runStarted: true,
      failureKind: null,
    });
  });

  test("a Cursor turn that died before the provider run even started records no failure kind", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.fail(null);

    expect(tracker.settlement().providerOperational).toEqual({
      observed: false,
      runStarted: false,
      failureKind: null,
    });
  });

  test("an unobserved Cursor failure authorizes no provider-health write, so Cursor is not suppressed", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: null });
    tracker.fail("no_progress");

    // `undefined` is the worker's "preserve" value: neither health column moves,
    // so the row never enters the suppression window and never closes someone
    // else's real Cursor failure either.
    expect(providerHealthObservationFor(tracker.settlement())).toBeUndefined();
  });

  test("the user's retry stays on the Cursor route they chose", () => {
    // Cursor unsuppressed is the only input that decides this, and the settlement
    // above is what keeps it unsuppressed.
    expect(resolveCursorOperationalRetryFallback(CURSOR_RETRY_SOURCE, false)).toBeNull();
  });

  // Sibling parity (AGENTS.md): the worker-owned deadline is our own clock, so
  // no provider may be attributed a failure it never produced.
  for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
    test(`${provider} is attributed nothing when the deadline fires before any provider output`, () => {
      const tracker = new TurnSettlementTracker(provider);
      tracker.fail("no_progress");

      expect(tracker.settlement().providerOperational.failureKind).toBeNull();
      expect(providerHealthObservationFor(tracker.settlement())).toBeUndefined();
    });
  }
});

describe("a genuine Cursor provider failure is still recorded and still suppresses", () => {
  test("a typed adapter operational failure keeps its kind and authorizes the health write", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: null });
    tracker.failWithError(new ProviderOperationalError("transport", "Cursor sandbox output stream failed"));

    const settlement = tracker.settlement();
    expect(settlement.providerOperational).toEqual({
      observed: true,
      runStarted: true,
      failureKind: "transport",
    });
    expect(providerHealthObservationFor(settlement)).toEqual({ failureKind: "transport" });
  });

  test("a trusted adapter session.error keeps its kind and authorizes the health write", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: null });
    tracker.observeProviderEvent({
      type: "session.error",
      message: "cursor-agent could not reach the model",
      recoverable: false,
      operationalFailureKind: "unavailable",
    });

    expect(providerHealthObservationFor(tracker.settlement())).toEqual({ failureKind: "unavailable" });
  });

  test("a worker deadline after real Cursor output still attributes the give-up to Cursor", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: null });
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: "sdk-1" });
    tracker.fail("no_progress");

    expect(providerHealthObservationFor(tracker.settlement())).toEqual({ failureKind: "no_progress" });
  });

  test("a suppressed Cursor route still replays the provider the user originally requested", () => {
    expect(resolveCursorOperationalRetryFallback(CURSOR_RETRY_SOURCE, true)).toEqual({
      provider: "claude",
      model: "claude-opus-4-1",
    });
  });
});

describe("delivery-retry admission is unchanged by the health fix", () => {
  // The gate `classifyProviderFailure` reads used to be the health flag, which is
  // exactly why Cursor faked an observation. It now reads `runStarted`, and these
  // cases pin that the ANSWER did not move for either provider family.
  test("a launched Cursor run that hit the deadline is still refused a blind redelivery", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.observeProviderEvent({ type: "session.started", provider: "cursor", providerSessionId: null });
    tracker.fail("no_progress");

    expect(
      classifyProviderFailure(DEADLINE_ERROR, "cursor", tracker.settlement().providerOperational.runStarted),
    ).toBeNull();
  });

  test("a Cursor turn that never launched a run is still eligible for its rerun class", () => {
    const tracker = new TurnSettlementTracker("cursor");
    tracker.failWithError(new Error("cursor-agent: command not found"));

    const settlement = tracker.settlement();
    expect(settlement.providerOperational.runStarted).toBe(false);
    expect(
      classifyProviderFailure(
        new Error("cursor-agent: command not found"),
        "cursor",
        settlement.providerOperational.runStarted,
      ),
    ).toBe("cli_missing");
  });

  test("a spawn failure before any provider run stays retryable for every provider", () => {
    for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
      const tracker = new TurnSettlementTracker(provider);
      tracker.fail(null);

      expect(
        classifyProviderFailure(
          new Error("Failed to spawn provider process: EACCES"),
          provider,
          tracker.settlement().providerOperational.runStarted,
        ),
      ).toBe("spawn_failure");
    }
  });
});

describe("the worker keeps the two facts wired to their own consumers", () => {
  // The bug was never inside either helper — it was one flag answering both
  // questions at the call site, and no unit test can see a call site pass the
  // wrong field. So pin the call site itself: the worker reads exactly ONE field
  // off a settlement's `providerOperational`, and it is the retry fact. Health
  // reaches the durable writers only through the helper that owns the rule.
  const workerSource = readFileSync(join(import.meta.dir, "..", "agent-worker.ts"), "utf8");

  test("the worker reads only the started-run fact off a settlement", () => {
    const reads = workerSource
      .split("\n")
      .filter((line) => line.includes("providerOperational."))
      .map((line) => line.trim());

    expect(reads).toEqual(["attempt.settlement?.providerOperational.runStarted === true,"]);
  });

  test("the durable provider-health write comes only from providerHealthObservationFor", () => {
    const observationAssignments = workerSource
      .split("\n")
      .filter((line) => line.includes("const providerObservation ="))
      .map((line) => line.trim());

    expect(observationAssignments).toEqual([
      "const providerObservation = providerHealthObservationFor(attempt.settlement);",
    ]);
  });
});
