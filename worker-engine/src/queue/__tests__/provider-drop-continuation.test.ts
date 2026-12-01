import { describe, expect, test } from "bun:test";
import { DetachedLogStreamError } from "@/agent/providers/provider-output.ts";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import type { AgentEventEnvelope, AgentTurnFailureCause } from "@/shared/types/events.ts";
import {
  classifyProviderDropContinuation,
  isProviderDropErrorEnvelope,
  PROVIDER_CONTINUATION_FRESH_NOTE,
  PROVIDER_CONTINUATION_PROMPT,
  PROVIDER_DROP_MAX_CONTINUATIONS,
  providerAttemptPrompts,
  providerDropContinuationDelayMs,
  vercelProviderContinuation,
} from "../provider-drop-continuation.ts";

const sessionId = "20000000-0000-4000-8000-000000000002";
const DROP_MESSAGE = "Sandbox stream was closed before the detached command could be recovered.";

function envelope(overrides: Partial<AgentEventEnvelope> = {}): AgentEventEnvelope {
  return {
    id: crypto.randomUUID(),
    session_id: sessionId,
    seq: 1,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text: "hello" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-10-08T05:00:00Z"),
    ...overrides,
  };
}

/** What runAgentTurn persists when the provider run drops mid-turn. */
function dropError(cause: AgentTurnFailureCause = "sandbox_stream_closed", message = DROP_MESSAGE): AgentEventEnvelope {
  return envelope({
    role: "system",
    message_type: "error",
    content: { type: "error", message, recoverable: true, cause_code: cause },
  });
}

describe("classifyProviderDropContinuation", () => {
  const base: Parameters<typeof classifyProviderDropContinuation>[0] = {
    dropError: dropError(),
    error: new DetachedLogStreamError(new Error("ended")),
    provider: "claude",
    providerSessionId: "claude-session-1",
    aborted: false,
    budgetPaused: false,
    continuationsUsed: 0,
  };

  test("resumes a dropped run on every provider that can resume its own session", () => {
    for (const provider of ["claude", "codex", "opencode"]) {
      expect(classifyProviderDropContinuation({ ...base, provider })).toEqual({ continue: true });
    }
  });

  test("never resumes Cursor, whose turn budget refuses a second provider run", () => {
    expect(classifyProviderDropContinuation({ ...base, provider: "cursor" })).toEqual({
      continue: false,
      reason: "unsupported_provider",
    });
  });

  test("refuses everything that is not a live, resumable drop", () => {
    const refusal = (overrides: Partial<typeof base>) => classifyProviderDropContinuation({ ...base, ...overrides });
    expect(refusal({ dropError: null })).toEqual({ continue: false, reason: "not_a_drop" });
    expect(refusal({ aborted: true })).toEqual({ continue: false, reason: "aborted" });
    expect(refusal({ budgetPaused: true })).toEqual({ continue: false, reason: "budget_paused" });
    expect(refusal({ providerSessionId: null })).toEqual({ continue: false, reason: "no_provider_session" });
    // A failed exit wait on a live sandbox: the old CLI may still run, so no
    // second CLI may start beside it. This is the shape provider-output throws.
    expect(
      refusal({
        error: new PrivateFsOperationIndeterminateError("Provider command exit is indeterminate", {
          cause: new DetachedLogStreamError(new Error("socket hang up")),
        }),
      }),
    ).toEqual({
      continue: false,
      reason: "indeterminate_operation",
    });
    const status = (code: number) =>
      Object.assign(new Error(`Status code ${code} is not ok`), { response: { status: code } });
    expect(refusal({ error: new DetachedLogStreamError(status(410)) })).toEqual({
      continue: false,
      reason: "sandbox_gone",
    });
    expect(refusal({ error: new DetachedLogStreamError(status(422)) })).toEqual({
      continue: false,
      reason: "sandbox_gone",
    });
    expect(refusal({ continuationsUsed: PROVIDER_DROP_MAX_CONTINUATIONS })).toEqual({
      continue: false,
      reason: "attempts_exhausted",
    });
  });

  test("only the two drop causes, and never a provider-attributed error, count as a drop", () => {
    expect(isProviderDropErrorEnvelope(dropError("sandbox_stream_closed"))).toBe(true);
    expect(isProviderDropErrorEnvelope(dropError("provider_process_exit"))).toBe(true);
    expect(isProviderDropErrorEnvelope(dropError("custom_proxy_auth_rejected"))).toBe(false);
    expect(isProviderDropErrorEnvelope(dropError("turn_limit_reached"))).toBe(false);
    const attributed = dropError();
    if (attributed.content.type === "error") attributed.content.provider = "claude";
    expect(isProviderDropErrorEnvelope(attributed)).toBe(false);
  });

  test("of provider-reported errors, only the model at capacity resumes", () => {
    const reported = (cause?: AgentTurnFailureCause) =>
      envelope({
        role: "system",
        message_type: "error",
        content: {
          type: "error",
          message: "Selected model is at capacity. Please try a different model.",
          recoverable: false,
          provider: "codex",
          ...(cause ? { cause_code: cause } : {}),
        },
      });
    expect(isProviderDropErrorEnvelope(reported("provider_capacity"))).toBe(true);
    // The same words without the mapper's cause are an ordinary provider error.
    expect(isProviderDropErrorEnvelope(reported())).toBe(false);
    for (const cause of [
      "custom_proxy_auth_rejected",
      "unclassified",
      "provider_process_exit",
      "sandbox_unavailable",
    ] as const) {
      expect(isProviderDropErrorEnvelope(reported(cause))).toBe(false);
    }
  });

  test("waits 30 to 60 seconds", () => {
    expect(providerDropContinuationDelayMs(() => 0)).toBe(30_000);
    expect(providerDropContinuationDelayMs(() => 1)).toBe(60_000);
    expect(providerDropContinuationDelayMs(() => 0.5)).toBe(45_000);
  });
});

describe("providerAttemptPrompts", () => {
  const fresh = async (prompt = "") => `fresh:${prompt}`;

  test("a resumed dropped run gets only the carry-on prompt", () => {
    expect(providerAttemptPrompts({ kind: "provider_continuation" }, "build the page", fresh).prompt).toBe(
      PROVIDER_CONTINUATION_PROMPT,
    );
  });

  test("a missed resume starts a fresh thread that still has the request", async () => {
    const { loadFreshProviderPrompt } = providerAttemptPrompts(
      { kind: "provider_continuation" },
      "build the page",
      fresh,
    );
    expect(await loadFreshProviderPrompt(PROVIDER_CONTINUATION_PROMPT)).toBe(
      `fresh:build the page\n\n${PROVIDER_CONTINUATION_FRESH_NOTE}`,
    );
  });

  test("an ordinary attempt keeps the request and the shared fresh-prompt builder", () => {
    const prompts = providerAttemptPrompts(undefined, "build the page", fresh);
    expect(prompts.prompt).toBe("build the page");
    expect(prompts.loadFreshProviderPrompt).toBe(fresh);
  });
});

describe("vercelProviderContinuation", () => {
  test("ends exactly this chat's processes before a resume", async () => {
    const ended: string[] = [];
    const continuation = vercelProviderContinuation(
      "vercel",
      {
        endChatTurn: async (sessionId: string) => {
          ended.push(sessionId);
        },
      },
      "session-1",
    );
    await continuation?.endDroppedRun();
    expect(ended).toEqual(["session-1"]);
  });

  test("is off where the chat's processes cannot be confirmed ended", () => {
    const sandbox = { endChatTurn: async () => undefined };
    expect(vercelProviderContinuation("digitalocean", sandbox, "session-1")).toBeUndefined();
    expect(vercelProviderContinuation("host", sandbox, "session-1")).toBeUndefined();
    expect(vercelProviderContinuation("vercel", {}, "session-1")).toBeUndefined();
    expect(vercelProviderContinuation("vercel", null, "session-1")).toBeUndefined();
  });
});
