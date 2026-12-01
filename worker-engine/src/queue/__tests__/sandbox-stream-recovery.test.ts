import { describe, expect, test } from "bun:test";
import { StreamError } from "@vercel/sandbox";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  classifySandboxStreamRecovery,
  isSafeSandboxRecoveryEvent,
  isVanishedSandboxErrorMirror,
  SANDBOX_STREAM_RECOVERY_REASONS,
  VERCEL_SANDBOX_STREAM_CLOSED_CODE,
  VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
} from "../sandbox-stream-recovery.ts";

const baseEvidence = {
  runtime: "vercel" as const,
  provider: "claude",
  authSource: "studio" as const,
  aborted: false,
  recoveryAttempts: 0,
  usageObserved: false,
  unsafeEventObserved: false,
};

function vanished(): StreamError {
  return new StreamError(VERCEL_SANDBOX_STREAM_CLOSED_CODE, VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE, "vs-1");
}

function envelope(content: AgentEventEnvelope["content"]): AgentEventEnvelope {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    session_id: "20000000-0000-4000-8000-000000000002",
    seq: 1,
    role: "system",
    message_type: content.type,
    content,
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-08-04T00:00:00Z"),
  } as AgentEventEnvelope;
}

describe("classifySandboxStreamRecovery", () => {
  test("never replays an indeterminate termination through a nested vanished-stream cause", () => {
    expect(
      classifySandboxStreamRecovery(
        new PrivateFsOperationIndeterminateError("fixed", { cause: vanished() }),
        baseEvidence,
      ),
    ).toEqual({ recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.IndeterminateOperation });
  });

  test("accepts only the exact Vercel disappearance signal through a bounded cause chain", () => {
    expect(classifySandboxStreamRecovery(vanished(), baseEvidence)).toEqual({
      recoverable: true,
      reason: "eligible",
      providerSessionId: "vs-1",
    });
    expect(classifySandboxStreamRecovery(new Error("detached", { cause: vanished() }), baseEvidence).recoverable).toBe(
      true,
    );
    expect(classifySandboxStreamRecovery(new Error(VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE), baseEvidence)).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream,
    });
    expect(
      classifySandboxStreamRecovery(
        new StreamError("other", VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE, "vs-1"),
        baseEvidence,
      ),
    ).toEqual({ recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream });
  });

  test.each([
    ["detached log transport", new Error("detached log transport failed")],
    ["provider auth", new Error("provider authentication failed")],
    ["ordinary command exit", new Error("provider CLI exited 1")],
    ["timeout", new DOMException("turn timed out", "TimeoutError")],
    ["filesystem authority", new Error("AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE")],
  ])("rejects the %s false positive", (_label, error) => {
    expect(classifySandboxStreamRecovery(error, baseEvidence)).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream,
    });
  });

  test.each([
    ["aborted", { aborted: true }, SANDBOX_STREAM_RECOVERY_REASONS.Aborted],
    ["second retry", { recoveryAttempts: 1 }, SANDBOX_STREAM_RECOVERY_REASONS.RetryExhausted],
    ["host", { runtime: "host" as const }, SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedRuntime],
    ["cursor", { provider: "cursor" }, SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedProvider],
    [
      "personal auth",
      { authSource: "user_subscription" as const },
      SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedAuthSource,
    ],
    [
      "custom proxy auth",
      { authSource: "custom_proxy" as const },
      SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedAuthSource,
    ],
    ["usage", { usageObserved: true }, SANDBOX_STREAM_RECOVERY_REASONS.UsageObserved],
    ["tool or output", { unsafeEventObserved: true }, SANDBOX_STREAM_RECOVERY_REASONS.UnsafeEvent],
  ])("rejects %s", (_label, override, reason) => {
    expect(classifySandboxStreamRecovery(vanished(), { ...baseEvidence, ...override })).toEqual({
      recoverable: false,
      reason,
    });
  });
});

describe("isSafeSandboxRecoveryEvent", () => {
  test("allows only the initial running lifecycle marker", () => {
    expect(isSafeSandboxRecoveryEvent(envelope({ type: "lifecycle", status: "running" }))).toBe(true);
    expect(isSafeSandboxRecoveryEvent(envelope({ type: "lifecycle", status: "error" }))).toBe(false);
    expect(isSafeSandboxRecoveryEvent(envelope({ type: "message", role: "assistant", text: "partial" }))).toBe(false);
    expect(
      isSafeSandboxRecoveryEvent(
        envelope({ type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: { path: "a" } }),
      ),
    ).toBe(false);
    expect(
      isSafeSandboxRecoveryEvent(envelope({ type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false })),
    ).toBe(false);
  });

  test("recognizes only the exact run-loop mirror of the typed vanished-stream error", () => {
    expect(
      isVanishedSandboxErrorMirror(
        envelope({ type: "error", message: VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE, recoverable: true }),
      ),
    ).toBe(true);
    expect(
      isVanishedSandboxErrorMirror(envelope({ type: "error", message: "transport lost", recoverable: true })),
    ).toBe(false);
  });
});

/**
 * The shape a REAL vanished Vercel sandbox produces, captured from a live
 * sandbox on 2026-08-18: a session whose timeout lapses mid-stream fails the
 * attached log stream with an `APIError` (`response.status = 410`, session id
 * parsed from the request URL), never with a `StreamError`. Before this was
 * admitted, `classifySandboxStreamRecovery` answered `not_vanished_stream` for
 * every real disappearance, so the recovery it guards had never fired once.
 */
describe("classifySandboxStreamRecovery — a real vanished session (HTTP 410)", () => {
  /** Shape-compatible with @vercel/sandbox's APIError. */
  function gone(status: number, sessionId = "sbx_ZsEbrQHaur6J9JFTJrjAbEpWMaNj"): Error {
    return Object.assign(new Error(`Status code ${status} is not ok`), {
      response: { status },
      sessionId,
    });
  }

  test("is eligible and carries the session id the replacement needs", () => {
    expect(classifySandboxStreamRecovery(gone(410), baseEvidence)).toEqual({
      recoverable: true,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.Eligible,
      providerSessionId: "sbx_ZsEbrQHaur6J9JFTJrjAbEpWMaNj",
    });
  });

  test("is found through the wrapper the adapters actually throw", () => {
    const wrapped = new Error("Cursor sandbox output stream failed (transport status 410)", {
      cause: new Error("Sandbox stream was closed before the detached command could be recovered.", {
        cause: gone(410),
      }),
    });

    expect(classifySandboxStreamRecovery(wrapped, baseEvidence).recoverable).toBe(true);
  });

  test("refuses a deliberate stop (422) — that teardown is ours, not a disappearance", () => {
    expect(classifySandboxStreamRecovery(gone(422), baseEvidence)).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream,
    });
  });

  test("refuses a 410 with no session id to replace", () => {
    expect(classifySandboxStreamRecovery(gone(410, ""), baseEvidence)).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream,
    });
  });

  test("every non-stream gate still wins over a real 410", () => {
    // Cursor stays excluded: its CLI emits no per-turn cost, so `usageObserved`
    // cannot see spend that already happened and a replay would bill twice.
    expect(classifySandboxStreamRecovery(gone(410), { ...baseEvidence, provider: "cursor" })).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedProvider,
    });
    expect(classifySandboxStreamRecovery(gone(410), { ...baseEvidence, usageObserved: true })).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.UsageObserved,
    });
    expect(classifySandboxStreamRecovery(gone(410), { ...baseEvidence, aborted: true })).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.Aborted,
    });
    expect(classifySandboxStreamRecovery(gone(410), { ...baseEvidence, runtime: "host" })).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedRuntime,
    });
    expect(classifySandboxStreamRecovery(gone(410), { ...baseEvidence, recoveryAttempts: 1 })).toEqual({
      recoverable: false,
      reason: SANDBOX_STREAM_RECOVERY_REASONS.RetryExhausted,
    });
  });
});
