import { describe, expect, test } from "bun:test";
import type { AgentProviderId } from "@/shared/types/events.ts";
import {
  AgentPromptResolutionError,
  classifyProviderFailure,
  classifyTurnFailure,
  classifyTurnFailureError,
  durableDeliveryRetryDelayMs,
  durableTurnRetryDecision,
  selectTurnFailureError,
  turnFailureMessage,
} from "../turn-failure.ts";

describe("classifyProviderFailure (closed pre-dispatch allowlist)", () => {
  test.each([
    ["claude", new AgentPromptResolutionError("message-1"), "prompt_resolution_empty"],
    ["claude", new Error("No conversation found with session ID: stale"), "stale_session_resume"],
    ["opencode", new Error("Executable not found in $PATH: opencode"), "cli_missing"],
    ["cursor", new Error("cursor-agent: command not found"), "cli_missing"],
    ["claude", new Error("Failed to spawn provider process: EACCES"), "spawn_failure"],
  ] as const)("classifies an unobserved %s failure", (provider, error, expected) => {
    expect(classifyProviderFailure(error, provider as AgentProviderId, false)).toBe(expected);
  });

  test.each([
    "stream was closed after dispatch",
    "rate_limit_error",
    "model not found: gpt-9",
    "ENOENT: no such file or directory, open '/tmp/work/session.log'",
    "Failed to spawn ffmpeg renderer",
  ])("fails closed for ambiguous errors: %s", (message) => {
    expect(classifyProviderFailure(new Error(message), "codex", false)).toBeNull();
  });

  test("never classifies raw startup-looking text after provider observation", () => {
    expect(classifyProviderFailure(new Error("Failed to spawn provider process: EACCES"), "claude", true)).toBeNull();
  });
});

describe("durableTurnRetryDecision", () => {
  const safeEvidence = {
    triggerMessageExists: true,
    hasFailureMarker: true,
    failedAttemptIndex: 1,
    failureClass: "spawn_failure",
    hasTranscriptSideEffects: false,
    hasTokenUsage: false,
  } as const;

  test("allows exactly the next delivery after an allowlisted side-effect-free failure", () => {
    expect(durableTurnRetryDecision(safeEvidence, 1)).toEqual({ allowed: true, failureClass: "spawn_failure" });
  });

  test.each([
    [{ ...safeEvidence, triggerMessageExists: false }, "trigger_message_missing"],
    [{ ...safeEvidence, failedAttemptIndex: 2 }, "attempt_mismatch"],
    [{ ...safeEvidence, failureClass: null }, "failure_class_missing"],
    [{ ...safeEvidence, failureClass: "stream_interrupted" }, "failure_class_not_allowlisted"],
    [{ ...safeEvidence, hasTranscriptSideEffects: true }, "side_effects_persisted"],
    [{ ...safeEvidence, hasTokenUsage: true }, "usage_persisted"],
  ] as const)("denies unsafe durable evidence: %s", (evidence, reason) => {
    expect(durableTurnRetryDecision(evidence, 1)).toEqual({ allowed: false, reason });
  });
});

describe("durableDeliveryRetryDelayMs", () => {
  test("backs off bounded safe deliveries", () => {
    expect([1, 2, 3, 4, 5, 6].map(durableDeliveryRetryDelayMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
  });

  test("clamps malformed delivery numbers", () => {
    expect(durableDeliveryRetryDelayMs(Number.NaN)).toBe(5_000);
    expect(durableDeliveryRetryDelayMs(-1)).toBe(5_000);
    expect(durableDeliveryRetryDelayMs(1_000_000)).toBe(60_000);
  });
});

describe("classifyTurnFailure (sandbox-stream failure tagging)", () => {
  test("tags the Vercel sandbox log-stream teardown class", () => {
    expect(classifyTurnFailure("The operation timed out")).toBe("sandbox_stream");
    expect(classifyTurnFailure("Sandbox stream was closed and is not accepting commands")).toBe("sandbox_stream");
    expect(classifyTurnFailure("Command timed out after 30000ms")).toBe("sandbox_stream");
  });

  test("is case-insensitive", () => {
    expect(classifyTurnFailure("STREAM WAS CLOSED")).toBe("sandbox_stream");
    expect(classifyTurnFailure("Not Accepting Commands")).toBe("sandbox_stream");
  });

  test("tags everything else as other", () => {
    expect(classifyTurnFailure("Billing quota exhausted")).toBe("other");
    expect(classifyTurnFailure("rate_limit_error")).toBe("other");
    expect(classifyTurnFailure("")).toBe("other");
  });
});

describe("classifyTurnFailureError (adapter-relabelled sandbox teardowns)", () => {
  const CURSOR_LABEL = "Cursor sandbox output stream failed";
  const SHARED_TEARDOWN = "Sandbox stream was closed before the detached command could be recovered.";

  test("the Cursor label alone is unrecognizable — this is the defect being fixed", () => {
    expect(classifyTurnFailure(CURSOR_LABEL)).toBe("other");
    expect(classifyTurnFailure(SHARED_TEARDOWN)).toBe("sandbox_stream");
  });

  test("a relabelled teardown is tagged from its cause chain, not its own copy", () => {
    const relabelled = new Error(CURSOR_LABEL, { cause: new Error(SHARED_TEARDOWN) });
    expect(classifyTurnFailureError(relabelled, relabelled.message)).toBe("sandbox_stream");
  });

  test("finds the teardown through nested causes within the bounded depth", () => {
    const nested = new Error(CURSOR_LABEL, {
      cause: new Error("wrapper", { cause: new Error(SHARED_TEARDOWN) }),
    });
    expect(classifyTurnFailureError(nested, nested.message)).toBe("sandbox_stream");
  });

  test("stops at the depth bound rather than walking an unbounded chain", () => {
    let deep = new Error(SHARED_TEARDOWN);
    for (let i = 0; i < 6; i += 1) deep = new Error(`wrapper ${i}`, { cause: deep });
    expect(classifyTurnFailureError(deep, deep.message)).toBe("other");
  });

  test("terminates on a self-referential cause chain", () => {
    const looped: Error & { cause?: unknown } = new Error("looped");
    looped.cause = looped;
    expect(classifyTurnFailureError(looped, looped.message)).toBe("other");
  });

  test("keeps the message fallback for non-Error throws and bare messages", () => {
    expect(classifyTurnFailureError("a bare string throw", SHARED_TEARDOWN)).toBe("sandbox_stream");
    expect(classifyTurnFailureError(null, "Billing quota exhausted")).toBe("other");
    expect(classifyTurnFailureError(undefined)).toBe("other");
  });

  test("never widens the bucket: an unrelated cause chain stays other", () => {
    const unrelated = new Error("cursor-agent (sandbox) exited 1", { cause: new Error("EACCES") });
    expect(classifyTurnFailureError(unrelated, unrelated.message)).toBe("other");
  });
});

describe("turnFailureMessage (failure message precedence)", () => {
  test("prefers streamErr, then doneErr, then postTurnErr", () => {
    expect(turnFailureMessage(new Error("stream"), new Error("done"), new Error("post"))).toBe("stream");
    expect(turnFailureMessage(null, new Error("done"), new Error("post"))).toBe("done");
    expect(turnFailureMessage(null, null, new Error("post"))).toBe("post");
  });

  test("stringifies a non-Error value and falls back when all are nullish", () => {
    expect(turnFailureMessage("raw string error", null, null)).toBe("raw string error");
    expect(turnFailureMessage(null, null, null)).toBe("Agent turn failed");
  });
});

describe("selectTurnFailureError (the single error a failed turn is described by)", () => {
  test("returns the same error turnFailureMessage's message came from", () => {
    const stream = new Error("stream");
    const done = new Error("done");
    const post = new Error("post");
    expect(selectTurnFailureError(stream, done, post)).toBe(stream);
    expect(selectTurnFailureError(null, done, post)).toBe(done);
    expect(selectTurnFailureError(null, null, post)).toBe(post);
  });

  test("skips a non-Error stream value in favour of a real Error, exactly like the message", () => {
    // A bare string throw must not shadow a typed Error the classifier can
    // actually attribute — message and cause have to agree on the source.
    const done = new Error("done");
    expect(selectTurnFailureError("raw string error", done, null)).toBe(done);
    expect(turnFailureMessage("raw string error", done, null)).toBe("done");
  });

  test("keeps a non-Error value when it is the only one, and returns null when nothing failed", () => {
    expect(selectTurnFailureError("raw string error", null, null)).toBe("raw string error");
    expect(selectTurnFailureError(null, null, null)).toBeNull();
  });
});
