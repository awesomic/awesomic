/**
 * The consecutive-failure circuit breaker's `cause_code`.
 *
 * Wire-visible producer/consumer boundary: the breaker's stop row is the only
 * terminal record of the incident, read by `admin-errors.ts`, by
 * `task-conversation-display.ts`, and by the chat error card. Per AGENTS.md it
 * gets its own focused test.
 *
 * Production 2026-08-13 (issue #1870, path 1): every breaker row in five days
 * was unattributed while the attempts underneath it each recorded
 * `provider_replay_refused`.
 */

import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  AgentTurnFailureCause,
  TurnFailureStreakOutcome,
} from "@/shared/types/events.ts";
import { classifyAgentTurnFailureError } from "../agent-turn-failure-cause.ts";
import {
  deriveTurnFailureStreakOutcome,
  isPersonalProviderLimit,
  readAbortedAttemptEvidence,
  settleTurnFailureStreak,
} from "../consecutive-failure-evidence.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000801";

let nextSeq = 0;

function envelope(messageType: AgentEventEnvelope["message_type"], content: AgentEventPayload): AgentEventEnvelope {
  nextSeq += 1;
  return {
    id: `env-${nextSeq}`,
    session_id: SESSION_ID,
    seq: nextSeq,
    role: "system",
    message_type: messageType,
    content,
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

/**
 * Turn admission. `appendQueuedLifecycle` writes a `queued` envelope the moment
 * a turn is enqueued — before it runs, and regardless of the session's failure
 * streak. Every attempt below is preceded by one because every real transcript
 * is, including the capped turn whose pickup trips the breaker.
 */
function admittedTurn(): AgentEventEnvelope[] {
  return [
    envelope("lifecycle", { type: "lifecycle", status: "queued" }),
    envelope("lifecycle", { type: "lifecycle", status: "running" }),
  ];
}

/** One failed attempt: admission, its error row, then the terminal `error` settlement. */
function failedAttempt(causeCode?: AgentTurnFailureCause): AgentEventEnvelope[] {
  return [
    ...admittedTurn(),
    envelope("error", {
      type: "error",
      message: "This generation failed and its retries were exhausted.",
      recoverable: true,
      ...(causeCode ? { cause_code: causeCode } : {}),
    }),
    envelope("lifecycle", { type: "lifecycle", status: "error", failure_streak: "continued" }),
  ];
}

/**
 * One attempt that died BEFORE the run — sandbox acquire, prompt resolution,
 * runtime config — while another automatic delivery remained. It persists no
 * error row (the outer loop owns that decision and re-queues), so its streak
 * boundary is a `queued` lifecycle, and that marker is the only place the
 * attempt can record why it failed.
 */
function preRunFailedAttempt(causeCode?: AgentTurnFailureCause): AgentEventEnvelope[] {
  return [
    ...admittedTurn(),
    envelope("lifecycle", {
      type: "lifecycle",
      status: "queued",
      failure_streak: "continued",
      ...(causeCode ? { cause_code: causeCode } : {}),
    }),
  ];
}

/** A turn that settled successfully — `recordTurnOutcome` reset the streak here. */
function settledAttempt(): AgentEventEnvelope[] {
  return [...admittedTurn(), envelope("lifecycle", { type: "lifecycle", status: "idle", failure_streak: "reset" })];
}

describe("deriveTurnFailureStreakOutcome — one settlement contract for the store and the transcript", () => {
  test("an operational failure extends the streak", () => {
    expect(
      deriveTurnFailureStreakOutcome({
        interrupted: false,
        personalProviderLimit: false,
        failed: true,
        needsWork: false,
      }),
    ).toEqual({
      recorded: true,
      failed: true,
      marker: "continued",
    });
  });

  test("a clean turn resets it", () => {
    expect(
      deriveTurnFailureStreakOutcome({
        interrupted: false,
        personalProviderLimit: false,
        failed: false,
        needsWork: false,
      }),
    ).toEqual({
      recorded: true,
      failed: false,
      marker: "reset",
    });
  });

  test("`needs_work` resets it: a quality outcome is not a failed execution attempt", () => {
    expect(
      deriveTurnFailureStreakOutcome({
        interrupted: false,
        personalProviderLimit: false,
        failed: true,
        needsWork: true,
      }),
    ).toEqual({
      recorded: true,
      failed: false,
      marker: "reset",
    });
  });

  test("a user interrupt records no outcome at all, so the streak survives it", () => {
    expect(
      deriveTurnFailureStreakOutcome({
        interrupted: true,
        personalProviderLimit: false,
        failed: true,
        needsWork: false,
      }),
    ).toEqual({
      recorded: false,
    });
    expect(
      deriveTurnFailureStreakOutcome({
        interrupted: true,
        personalProviderLimit: false,
        failed: false,
        needsWork: false,
      }),
    ).toEqual({
      recorded: false,
    });
  });

  test("a personal provider limit records no outcome either, so three resends during one limit never archive the chat", () => {
    expect(
      deriveTurnFailureStreakOutcome({
        interrupted: false,
        personalProviderLimit: true,
        failed: true,
        needsWork: false,
      }),
    ).toEqual({ recorded: false });
  });
});

describe("isPersonalProviderLimit — only the person's own subscription limit is exempt", () => {
  const limit = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);

  test("a provider limit on a personal subscription account", () => {
    expect(isPersonalProviderLimit(limit, { auth_source: "user_subscription" })).toBe(true);
  });

  test("not a limit on Studio credits or a custom proxy, not another personal failure, not a plain error", () => {
    expect(isPersonalProviderLimit(limit, { auth_source: "studio" })).toBe(false);
    expect(isPersonalProviderLimit(limit, { auth_source: "custom_proxy" })).toBe(false);
    expect(isPersonalProviderLimit(limit, null)).toBe(false);
    const expired = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AuthExpired);
    expect(isPersonalProviderLimit(expired, { auth_source: "user_subscription" })).toBe(false);
    expect(isPersonalProviderLimit(new Error("provider_limit"), { auth_source: "user_subscription" })).toBe(false);
  });
});

describe("settleTurnFailureStreak — the only way the streak moves", () => {
  function harness() {
    const order: string[] = [];
    const counted: { failed: boolean }[] = [];
    const stamped: (TurnFailureStreakOutcome | undefined)[] = [];
    return {
      order,
      counted,
      stamped,
      stamp: async (marker: TurnFailureStreakOutcome | undefined) => {
        order.push("marker");
        stamped.push(marker);
      },
      recordTurnOutcome: async (_id: string, outcome: { failed: boolean }) => {
        order.push("counter");
        counted.push(outcome);
      },
    };
  }

  test("stamps the transcript before moving the counter, so a crash between them loses no evidence", async () => {
    const h = harness();

    const recorded = await settleTurnFailureStreak({
      sessionId: SESSION_ID,
      settlement: { interrupted: false, personalProviderLimit: false, failed: true, needsWork: false },
      evidence: { stamp: h.stamp },
      recordTurnOutcome: h.recordTurnOutcome,
      onError: () => {},
    });

    expect(recorded).toBe(true);
    expect(h.order).toEqual(["marker", "counter"]);
    expect(h.stamped).toEqual(["continued"]);
    expect(h.counted).toEqual([{ failed: true }]);
  });

  test("a user interrupt writes its lifecycle unmarked and never touches the counter", async () => {
    const h = harness();

    const recorded = await settleTurnFailureStreak({
      sessionId: SESSION_ID,
      settlement: { interrupted: true, personalProviderLimit: false, failed: true, needsWork: false },
      evidence: { stamp: h.stamp },
      recordTurnOutcome: h.recordTurnOutcome,
      onError: () => {},
    });

    expect(recorded).toBe(false);
    expect(h.order).toEqual(["marker"]);
    expect(h.stamped).toEqual([undefined]);
    expect(h.counted).toEqual([]);
  });

  test("a personal provider limit still writes its row, unmarked, and never touches the counter", async () => {
    const h = harness();

    const recorded = await settleTurnFailureStreak({
      sessionId: SESSION_ID,
      settlement: { interrupted: false, personalProviderLimit: true, failed: true, needsWork: false },
      evidence: { stamp: h.stamp },
      recordTurnOutcome: h.recordTurnOutcome,
      onError: () => {},
    });

    expect(recorded).toBe(false);
    expect(h.stamped).toEqual([undefined]);
    expect(h.counted).toEqual([]);
  });

  test("a marker write that fails leaves the attempt UNCOUNTED, on a failed turn", async () => {
    // The sixth bug in this boundary: the marker was stamped first, but a
    // rejected stamp was merely reported and the counter advanced anyway. The
    // streak then held an attempt with no transcript boundary, so a later cap
    // could not delimit it and dropped the incident's cause — issue #1870's
    // failure, reached through the error path.
    const stages: string[] = [];
    const counted: { failed: boolean }[] = [];

    const recorded = await settleTurnFailureStreak({
      sessionId: SESSION_ID,
      settlement: { interrupted: false, personalProviderLimit: false, failed: true, needsWork: false },
      evidence: {
        stamp: async () => {
          throw new Error("transcript write failed");
        },
      },
      recordTurnOutcome: async (_id, outcome) => {
        counted.push(outcome);
      },
      onError: (stage) => stages.push(stage),
    });

    expect(stages).toEqual(["marker"]);
    // An uncounted attempt costs one extra retry. A counted attempt with no
    // boundary costs the incident its cause. Only the first residue is allowed.
    expect(counted).toEqual([]);
    expect(recorded).toBe(false);
  });

  test("a marker write that fails leaves the counter untouched on a SUCCESSFUL turn too", async () => {
    // The reset write is the boundary the backwards scan stops at. Moving it
    // without its marker is the same defect wearing the other outcome: the
    // streak silently resets and the next cap borrows the older streak's rows.
    const stages: string[] = [];
    const counted: { failed: boolean }[] = [];

    const recorded = await settleTurnFailureStreak({
      sessionId: SESSION_ID,
      settlement: { interrupted: false, personalProviderLimit: false, failed: false, needsWork: false },
      evidence: {
        stamp: async () => {
          throw new Error("transcript write failed");
        },
      },
      recordTurnOutcome: async (_id, outcome) => {
        counted.push(outcome);
      },
      onError: (stage) => stages.push(stage),
    });

    expect(stages).toEqual(["marker"]);
    expect(counted).toEqual([]);
    expect(recorded).toBe(false);
  });

  test("a failed counter write is reported after its marker is already durable", async () => {
    const stages: string[] = [];
    const stamped: (TurnFailureStreakOutcome | undefined)[] = [];

    const recorded = await settleTurnFailureStreak({
      sessionId: SESSION_ID,
      settlement: { interrupted: false, personalProviderLimit: false, failed: true, needsWork: false },
      evidence: {
        stamp: async (marker) => {
          stamped.push(marker);
        },
      },
      recordTurnOutcome: async () => {
        throw new Error("counter write failed");
      },
      onError: (stage) => stages.push(stage),
    });

    // The residue this direction leaves is a boundary with no count: the
    // breaker trips one attempt later and still finds its evidence.
    expect(stamped).toEqual(["continued"]);
    expect(stages).toEqual(["counter"]);
    expect(recorded).toBe(true);
  });
});

describe("readAbortedAttemptEvidence — the breaker reports what the attempts it aborted on recorded", () => {
  test("three attempts that share a cause report that cause", () => {
    // Verbatim production shape: three archived sessions, every attempt
    // `provider_replay_refused`, every stop row unattributed.
    const messages = [
      ...failedAttempt("provider_replay_refused"),
      ...failedAttempt("provider_replay_refused"),
      ...failedAttempt("provider_replay_refused"),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["provider_replay_refused"],
      causeCode: "provider_replay_refused",
    });
  });

  test("attempts that differ report the last one, and still name every cause seen", () => {
    const messages = [
      ...failedAttempt("workspace_restore_failed"),
      ...failedAttempt("provider_setup_failed"),
      ...failedAttempt("sandbox_stream_closed"),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["workspace_restore_failed", "provider_setup_failed", "sandbox_stream_closed"],
      causeCode: "sandbox_stream_closed",
    });
  });

  test("a partially attributed streak reports the causes it has, not a guess", () => {
    const messages = [...failedAttempt(), ...failedAttempt("sandbox_stream_closed"), ...failedAttempt()];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["sandbox_stream_closed"],
      causeCode: "sandbox_stream_closed",
    });
  });

  test("a streak with nothing attributed stays unattributed rather than inventing a cause", () => {
    const messages = [...failedAttempt(), ...failedAttempt(), ...failedAttempt()];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({ distinctCauses: [] });
  });

  test("an already-recovered older streak cannot lend this one its causes", () => {
    // The failure count resets on a settled turn, so anything before that
    // settlement describes a different incident.
    const messages = [
      ...failedAttempt("workspace_restore_failed"),
      ...failedAttempt("workspace_restore_failed"),
      ...settledAttempt(),
      ...failedAttempt("sandbox_stream_closed"),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["sandbox_stream_closed"],
      causeCode: "sandbox_stream_closed",
    });
  });

  test("the capped turn's own admission does not end the streak it is capping", () => {
    // The breaker trips on PICKUP, so the turn being refused has already had a
    // `queued` admission envelope written for it. Treating `queued` as a settled
    // turn stops the scan on that envelope and the breaker reports nothing —
    // the whole fix silently no-ops on the only shape that reaches production.
    const messages = [
      ...failedAttempt("provider_replay_refused"),
      ...failedAttempt("provider_replay_refused"),
      ...failedAttempt("provider_replay_refused"),
      envelope("lifecycle", { type: "lifecycle", status: "queued" }),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["provider_replay_refused"],
      causeCode: "provider_replay_refused",
    });
  });

  test("a turn that settled into a follow-up ends the streak, because that outcome reset it", () => {
    // Same `queued` status as an admission, opposite meaning: this one IS a
    // recorded turn outcome, so it carries the marker and bounds the scan.
    const messages = [
      ...failedAttempt("workspace_restore_failed"),
      ...admittedTurn(),
      envelope("lifecycle", { type: "lifecycle", status: "queued", failure_streak: "reset" }),
      ...failedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({ distinctCauses: [] });
  });

  test("a `needs_work` finalization ends the streak even though it settles as `error`", () => {
    // `needs_work` is a quality outcome, not a failed execution attempt: the
    // settlement hands `recordTurnOutcome` `failed: false` and the streak
    // resets, while the lifecycle it persists is `error` like any other
    // failure. Reading the boundary off `status` walks straight through it and
    // hands the breaker the older streak's cause — the mis-attribution this
    // module exists to remove.
    const messages = [
      ...failedAttempt("workspace_restore_failed"),
      ...admittedTurn(),
      envelope("lifecycle", { type: "lifecycle", status: "error", failure_streak: "reset" }),
      ...failedAttempt(),
      ...failedAttempt(),
      ...failedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({ distinctCauses: [] });
  });

  /**
   * A transcript written before the `failure_streak` marker shipped. Its
   * settlements record a lifecycle status and nothing else, so there is no
   * boundary anywhere in the history.
   */
  function legacyFailedAttempt(causeCode?: AgentTurnFailureCause): AgentEventEnvelope[] {
    return [
      ...admittedTurn(),
      envelope("error", {
        type: "error",
        message: "This generation failed and its retries were exhausted.",
        recoverable: true,
        ...(causeCode ? { cause_code: causeCode } : {}),
      }),
      envelope("lifecycle", { type: "lifecycle", status: "error" }),
    ];
  }

  test("a pre-marker transcript reports nothing rather than lending the breaker an older streak's cause", () => {
    // The capped streak is the two most recent attempts, and neither recorded a
    // `cause_code`. Bounding the scan by attributed rows would skip straight
    // past them into the older attributed failure and report ITS cause. There is
    // no marker anywhere here to say where this streak began, so the honest
    // answer is no cause at all — unattributed, never mis-attributed.
    const messages = [
      ...legacyFailedAttempt("provider_replay_refused"),
      ...legacyFailedAttempt(),
      ...legacyFailedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 2)).toEqual({ distinctCauses: [] });
  });

  test("a session that straddles the deploy is not lent a cause by the unmarked history behind it", () => {
    // The harder half of the same defect: the capped streak DID record its
    // outcomes, so the attempt bound engages — but the turns before it did not,
    // so that bound runs out with unmarked attributed rows still ahead of the
    // walk. The oldest capped attempt's own admission has to end it.
    const messages = [
      ...legacyFailedAttempt("workspace_restore_failed"),
      ...failedAttempt(),
      ...failedAttempt(),
      ...failedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({ distinctCauses: [] });
  });

  test("a pre-run personal-auth failure counts as an attempt, because it records one", () => {
    // The pre-run throw path advances the streak from its own catch block, and
    // the provider-auth terminal envelope is written in that same branch — so
    // it carries the marker and the scan can find these attempts. Without that
    // parity a personal-auth outage, the class most likely to trip the cap,
    // would leave the stop row unattributed.
    const providerAuthAttempt = (causeCode: AgentTurnFailureCause): AgentEventEnvelope[] => [
      ...admittedTurn(),
      envelope("error", {
        type: "error",
        message: "This generation could not start.",
        recoverable: true,
        cause_code: causeCode,
      }),
      envelope("lifecycle", {
        type: "lifecycle",
        status: "error",
        auth_source: "user_subscription",
        provider: "claude",
        failure_streak: "continued",
      }),
    ];
    const messages = [
      ...providerAuthAttempt("provider_setup_failed"),
      ...providerAuthAttempt("provider_setup_failed"),
      ...providerAuthAttempt("provider_setup_failed"),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["provider_setup_failed"],
      causeCode: "provider_setup_failed",
    });
  });

  test("a user interrupt does not end the streak, because it records no turn outcome", () => {
    const messages = [
      ...failedAttempt("sandbox_stream_closed"),
      ...admittedTurn(),
      envelope("lifecycle", { type: "lifecycle", status: "interrupted" }),
      ...failedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["sandbox_stream_closed"],
      causeCode: "sandbox_stream_closed",
    });
  });

  test("a personal provider limit between attempts does not end the streak either", () => {
    const messages = [
      ...failedAttempt("sandbox_stream_closed"),
      ...admittedTurn(),
      envelope("lifecycle", {
        type: "lifecycle",
        status: "error",
        auth_source: "user_subscription",
        provider: "claude",
        error_code: "provider_limit",
      }),
      ...failedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["sandbox_stream_closed"],
      causeCode: "sandbox_stream_closed",
    });
  });

  test("reads no further back than the failure count, even when older rows are attributed", () => {
    const messages = [
      ...failedAttempt("workspace_restore_failed"),
      ...failedAttempt("provider_setup_failed"),
      ...failedAttempt("sandbox_stream_closed"),
    ];

    expect(readAbortedAttemptEvidence(messages, 1)).toEqual({
      distinctCauses: ["sandbox_stream_closed"],
      causeCode: "sandbox_stream_closed",
    });
  });

  test("a streak of pre-run failures reports the cause their attempt markers carry", () => {
    // Issue #1870 item (c): a Vercel Sandbox outage fails every delivery before
    // the provider starts. Each attempt counts toward the breaker and writes no
    // error row while a redelivery remains, so a scan that reads causes only
    // off error rows tripped the breaker with no cause at all.
    const messages = [
      ...preRunFailedAttempt("workspace_restore_failed"),
      ...preRunFailedAttempt("workspace_restore_failed"),
      ...preRunFailedAttempt("workspace_restore_failed"),
      envelope("lifecycle", { type: "lifecycle", status: "queued" }),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({
      distinctCauses: ["workspace_restore_failed"],
      causeCode: "workspace_restore_failed",
    });
  });

  test("a streak mixing pre-run and in-run failures keeps every attempt in its own order", () => {
    expect(
      readAbortedAttemptEvidence(
        [
          ...failedAttempt("sandbox_stream_closed"),
          ...preRunFailedAttempt("workspace_restore_failed"),
          ...failedAttempt("provider_process_exit"),
        ],
        3,
      ),
    ).toEqual({
      distinctCauses: ["sandbox_stream_closed", "workspace_restore_failed", "provider_process_exit"],
      causeCode: "provider_process_exit",
    });
    expect(
      readAbortedAttemptEvidence(
        [
          ...failedAttempt("provider_process_exit"),
          ...preRunFailedAttempt(),
          ...preRunFailedAttempt("provider_setup_failed"),
        ],
        3,
      ),
    ).toEqual({
      distinctCauses: ["provider_process_exit", "provider_setup_failed"],
      causeCode: "provider_setup_failed",
    });
  });

  test("a pre-run failure on the final delivery is one attempt, not two, however many rows name it", () => {
    // On the last delivery the outer loop also writes the attributed error row,
    // AFTER the attempt's marker. The same cause read twice must not crowd the
    // older attempt's different cause out of the capped evidence.
    const messages = [
      ...failedAttempt("sandbox_stream_closed"),
      ...preRunFailedAttempt("workspace_restore_failed"),
      envelope("error", {
        type: "error",
        message: "This generation failed and its retries were exhausted.",
        recoverable: true,
        cause_code: "workspace_restore_failed",
      }),
      envelope("lifecycle", { type: "lifecycle", status: "error" }),
    ];

    expect(readAbortedAttemptEvidence(messages, 2)).toEqual({
      distinctCauses: ["sandbox_stream_closed", "workspace_restore_failed"],
      causeCode: "workspace_restore_failed",
    });
  });

  test("a pre-run cause behind a settled turn belongs to an older streak and is not reported", () => {
    const messages = [
      ...preRunFailedAttempt("workspace_restore_failed"),
      ...settledAttempt(),
      ...preRunFailedAttempt(),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({ distinctCauses: [] });
  });

  test("an unknown cause_code string is treated as absent, never persisted onward", () => {
    const messages = [
      envelope("error", {
        type: "error",
        message: "failed",
        recoverable: true,
        cause_code: "not_a_real_cause" as AgentTurnFailureCause,
      }),
    ];

    expect(readAbortedAttemptEvidence(messages, 3)).toEqual({ distinctCauses: [] });
  });

  test("an empty transcript and a zero failure count are both answered with no evidence", () => {
    expect(readAbortedAttemptEvidence([], 3)).toEqual({ distinctCauses: [] });
    expect(readAbortedAttemptEvidence(failedAttempt("sandbox_stream_closed"), 0)).toEqual({ distinctCauses: [] });
  });
});

describe("the pre-run settlement's provider-auth marker", () => {
  test("carries no cause because the classifier has none for a provider-auth failure", () => {
    // The pre-run settlement writes one of two markers. The `queued` one carries
    // `classifyAgentTurnFailureError(err)`; the provider-auth one is named by its
    // own `error_code` instead. That split is only sound while the classifier
    // attributes no provider-auth failure — if it ever does, that marker must
    // carry the cause too or the breaker loses it again.
    for (const code of Object.values(ProviderSubscriptionErrorCode)) {
      expect(classifyAgentTurnFailureError(new ProviderSubscriptionTurnError(code)), code).toBeUndefined();
    }
  });
});
