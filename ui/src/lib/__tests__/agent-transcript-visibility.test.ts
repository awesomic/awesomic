import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../api/agent-session";
import { isTranscriptRenderableEnvelope } from "../agent-transcript-visibility";

function env(content: AgentEventEnvelope["content"]): AgentEventEnvelope {
  return {
    id: "env-1",
    sessionId: "session-a",
    seq: 1,
    role: content.type === "lifecycle" ? "system" : "assistant",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-05-28T02:24:00.000Z",
  };
}

describe("isTranscriptRenderableEnvelope", () => {
  it("hides lifecycle bookkeeping without user-visible provider-auth state", () => {
    const statuses: AgentSessionStatus[] = [
      "queued",
      "running",
      "awaiting_user",
      "idle",
      "interrupted",
      "error",
      "archived",
    ];

    for (const status of statuses) {
      const content: AgentEventEnvelope["content"] =
        status === "idle"
          ? { type: "lifecycle", status, usage: { model: "claude-opus-4-7", outputTokens: 123 } }
          : { type: "lifecycle", status };
      expect(isTranscriptRenderableEnvelope(env(content))).toBe(false);
    }
  });

  it("shows provenance and named personal-auth failures", () => {
    expect(
      isTranscriptRenderableEnvelope(
        env({ type: "lifecycle", status: "running", authSource: "user_subscription", provider: "claude" }),
      ),
    ).toBe(true);
    expect(
      isTranscriptRenderableEnvelope(
        env({
          type: "lifecycle",
          status: "error",
          authSource: "user_subscription",
          provider: "codex",
          errorCode: "account_in_use",
        }),
      ),
    ).toBe(true);
  });

  it("shows a free trial's stop notice on the settled turn", () => {
    expect(
      isTranscriptRenderableEnvelope(
        env({
          type: "lifecycle",
          status: "idle",
          trialStop: { reason: "trial_daily_used", refillsAt: "2026-10-29T14:30:00.000Z" },
        }),
      ),
    ).toBe(true);
  });

  it("keeps user-visible content and errors in the transcript", () => {
    expect(isTranscriptRenderableEnvelope(env({ type: "message", role: "assistant", text: "Test received." }))).toBe(
      true,
    );
    expect(isTranscriptRenderableEnvelope(env({ type: "error", message: "Failed", recoverable: true }))).toBe(true);
  });
});
