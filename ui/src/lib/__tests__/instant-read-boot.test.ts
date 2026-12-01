import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import {
  buildInstantReadSubmissionState,
  deriveInstantReadBootView,
  INSTANT_READ_COLD_START_MS,
  INSTANT_READ_SUBMISSION_STATE_KEY,
  isVisibleAgentProgressEnvelope,
  readInstantReadSubmissionState,
  resolveInstantReadDeliveryOrigin,
  shouldClearInstantReadSubmission,
  shouldShowPendingAssistant,
} from "../instant-read-boot";

function envelope(
  seq: number,
  content: AgentEventPayload,
  options: { id?: string; createdAt?: string } = {},
): AgentEventEnvelope {
  return {
    id: options.id ?? `event-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? "user" : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: options.createdAt ?? `2026-07-26T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

describe("deriveInstantReadBootView", () => {
  it("derives all live beats from the matching turn and real running telemetry", () => {
    const startedAt = Date.parse("2026-07-26T12:00:00.000Z");
    const view = deriveInstantReadBootView({
      envelopes: [
        envelope(
          1,
          { type: "message", role: "user", text: "Build a launch page" },
          { id: "turn-1", createdAt: "2026-07-26T12:00:00.000Z" },
        ),
        envelope(2, {
          type: "boot_note",
          kind: "instant_read",
          text: "A launch page for a focused product story — got it.",
          turnId: "turn-1",
        }),
        envelope(3, { type: "lifecycle", status: "queued" }),
        envelope(4, {
          type: "lifecycle",
          status: "running",
          providerInit: {
            provider: "claude",
            model: "claude-sonnet-5",
            toolCount: 34,
            toolNames: [],
            mcpServerCount: 2,
            mcpServerNames: ["browser", "quality"],
          },
          timing: {
            queueWaitMs: 1_200,
            sandboxAcquireMs: 8_400,
            workspacePushMs: 920,
            workspacePushFiles: 142,
            workspacePushBytes: 43_008,
          },
        }),
      ],
      isPending: true,
      nowMs: startedAt + INSTANT_READ_COLD_START_MS,
    });

    expect(view).toEqual({
      envelopeId: "event-2",
      sessionId: "session-1",
      text: "A launch page for a focused product story — got it.",
      turnId: "turn-1",
      createdAt: "2026-07-26T12:00:02.000Z",
      startedAtMs: startedAt,
      isCurrentTurn: true,
      contextLine: "Warming up your studio — 142 files synced, claude-sonnet-5 ready, 34 tools online.",
      tickerLine: "Claude · claude-sonnet-5 · 2 MCP servers · queue 1.2s · sandbox 8.4s · sync 920ms · 42 KB pushed",
      showColdStart: true,
    });
  });

  it("reveals the cold-start beat only at the threshold while the turn is still pending", () => {
    const envelopes = [
      envelope(
        1,
        { type: "message", role: "user", text: "Build it" },
        { id: "turn-1", createdAt: "2026-07-26T12:00:00.000Z" },
      ),
      envelope(2, {
        type: "boot_note",
        kind: "instant_read",
        text: "A focused build request — got it.",
        turnId: "turn-1",
      }),
    ];
    const startedAt = Date.parse("2026-07-26T12:00:00.000Z");

    expect(
      deriveInstantReadBootView({
        envelopes,
        isPending: true,
        nowMs: startedAt + INSTANT_READ_COLD_START_MS - 1,
      })?.showColdStart,
    ).toBe(false);
    expect(
      deriveInstantReadBootView({
        envelopes,
        isPending: true,
        nowMs: startedAt + INSTANT_READ_COLD_START_MS,
      })?.showColdStart,
    ).toBe(true);
    expect(
      deriveInstantReadBootView({
        envelopes,
        isPending: false,
        nowMs: startedAt + INSTANT_READ_COLD_START_MS,
      })?.showColdStart,
    ).toBe(false);
  });

  it("omits beats and ticker values that are absent or invalid instead of inventing them", () => {
    const view = deriveInstantReadBootView({
      envelopes: [
        envelope(1, { type: "message", role: "user", text: "Build it" }, { id: "turn-1" }),
        envelope(2, {
          type: "boot_note",
          kind: "instant_read",
          text: "A focused build request — got it.",
          turnId: "turn-1",
        }),
        envelope(3, {
          type: "lifecycle",
          status: "running",
          providerInit: {
            provider: "codex",
            toolCount: Number.NaN,
            toolNames: [],
            mcpServerCount: -1,
            mcpServerNames: [],
          },
          timing: {
            queueWaitMs: -20,
            workspacePushFiles: Number.NaN,
          },
        }),
      ],
      isPending: true,
      nowMs: Date.parse("2026-07-26T12:00:10.000Z"),
    });

    expect(view?.contextLine).toBeNull();
    expect(view?.tickerLine).toBe("Codex");
    expect(view?.showColdStart).toBe(false);
  });

  it("returns null when the transcript has no Instant Read note", () => {
    expect(
      deriveInstantReadBootView({
        envelopes: [envelope(1, { type: "message", role: "user", text: "Build it" })],
        isPending: true,
        nowMs: Date.now(),
      }),
    ).toBeNull();
  });

  it("does not treat a first-turn note as live after a later user turn starts", () => {
    const view = deriveInstantReadBootView({
      envelopes: [
        envelope(1, { type: "message", role: "user", text: "Build it" }, { id: "turn-1" }),
        envelope(2, {
          type: "boot_note",
          kind: "instant_read",
          text: "A focused build request — got it.",
          turnId: "turn-1",
        }),
        envelope(3, { type: "message", role: "assistant", text: "Done." }),
        envelope(4, { type: "message", role: "user", text: "Change the heading" }, { id: "turn-2" }),
      ],
      isPending: true,
      nowMs: Date.now(),
    });

    expect(view?.isCurrentTurn).toBe(false);
  });
});

describe("resolveInstantReadDeliveryOrigin", () => {
  it("keeps an initial replay-buffer delivery live for the locally submitted session", () => {
    expect(resolveInstantReadDeliveryOrigin("replay", "session-1", "session-1")).toBe("live");
  });

  it("keeps replay provenance when revisiting a session", () => {
    expect(resolveInstantReadDeliveryOrigin("replay", "session-1", null)).toBe("replay");
    expect(resolveInstantReadDeliveryOrigin("replay", "session-1", "session-2")).toBe("replay");
  });
});

describe("Instant Read submission navigation state", () => {
  it("round-trips the named local-submission contract", () => {
    const state = buildInstantReadSubmissionState("session-1");
    expect(state).toEqual({ [INSTANT_READ_SUBMISSION_STATE_KEY]: "session-1" });
    expect(readInstantReadSubmissionState(state)).toBe("session-1");
  });

  it("rejects missing and malformed navigation state", () => {
    expect(readInstantReadSubmissionState(null)).toBeNull();
    expect(readInstantReadSubmissionState({ [INSTANT_READ_SUBMISSION_STATE_KEY]: "" })).toBeNull();
    expect(readInstantReadSubmissionState({ [INSTANT_READ_SUBMISSION_STATE_KEY]: 42 })).toBeNull();
  });

  it("preserves submitted provenance while the task session is unresolved", () => {
    expect(shouldClearInstantReadSubmission(null, "session-1")).toBe(false);
  });

  it("clears submitted provenance only after a different active session resolves", () => {
    expect(shouldClearInstantReadSubmission("session-1", "session-1")).toBe(false);
    expect(shouldClearInstantReadSubmission("session-2", "session-1")).toBe(true);
    expect(shouldClearInstantReadSubmission("session-2", null)).toBe(false);
  });
});

describe("isVisibleAgentProgressEnvelope", () => {
  it("counts assistant output and work as visible progress, but not boot/lifecycle/user envelopes", () => {
    expect(isVisibleAgentProgressEnvelope(envelope(1, { type: "message", role: "assistant", text: "Hi" }))).toBe(true);
    expect(isVisibleAgentProgressEnvelope(envelope(2, { type: "thinking", text: "Reading" }))).toBe(true);
    expect(
      isVisibleAgentProgressEnvelope(
        envelope(3, { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      ),
    ).toBe(true);
    expect(isVisibleAgentProgressEnvelope(envelope(4, { type: "message", role: "user", text: "Build it" }))).toBe(
      false,
    );
    expect(isVisibleAgentProgressEnvelope(envelope(5, { type: "lifecycle", status: "running" }))).toBe(false);
    expect(
      isVisibleAgentProgressEnvelope(
        envelope(6, {
          type: "boot_note",
          kind: "instant_read",
          text: "A focused build request — got it.",
          turnId: "turn-1",
        }),
      ),
    ).toBe(false);
  });

  it("stops the pending row at the first visible envelope after the latest user turn", () => {
    const user = envelope(1, { type: "message", role: "user", text: "Build it" });
    const boot = envelope(2, {
      type: "boot_note",
      kind: "instant_read",
      text: "A focused build request — got it.",
      turnId: user.id,
    });

    expect(shouldShowPendingAssistant([user, boot], "running")).toBe(true);
    expect(
      shouldShowPendingAssistant([user, boot, envelope(3, { type: "thinking", text: "Reading" })], "running"),
    ).toBe(false);
    expect(shouldShowPendingAssistant([user, boot], "idle")).toBe(false);
  });

  it("lets a dropped run's reconnect row replace the pending row", () => {
    const user = envelope(1, { type: "message", role: "user", text: "Build it" });
    const running = envelope(2, { type: "lifecycle", status: "running" });
    const reconnect = envelope(3, {
      type: "lifecycle",
      status: "running",
      providerReconnect: { attempt: 1, maxAttempts: 10, retryAt: "2026-10-08T07:06:24.000Z" },
    });

    expect(shouldShowPendingAssistant([user, running], "running")).toBe(true);
    expect(shouldShowPendingAssistant([user, running, reconnect], "running")).toBe(false);
  });

  it("hides the pending row as soon as a terminal provider_limit lifecycle arrives", () => {
    const user = envelope(1, { type: "message", role: "user", text: "Build it" });
    const running = envelope(2, { type: "lifecycle", status: "running" });
    const claudeLimit = envelope(3, {
      type: "lifecycle",
      status: "error",
      authSource: "user_subscription",
      provider: "claude",
      errorCode: "provider_limit",
    });
    const codexLimit = envelope(3, {
      type: "lifecycle",
      status: "error",
      authSource: "user_subscription",
      provider: "codex",
      errorCode: "provider_limit",
    });
    const busyAccount = envelope(3, {
      type: "lifecycle",
      status: "error",
      authSource: "user_subscription",
      provider: "claude",
      errorCode: "account_in_use",
    });

    expect(shouldShowPendingAssistant([user, running], "running")).toBe(true);
    expect(shouldShowPendingAssistant([user, running, claudeLimit], "running")).toBe(false);
    expect(shouldShowPendingAssistant([user, running, codexLimit], "running")).toBe(false);
    expect(shouldShowPendingAssistant([user, running, busyAccount], "running")).toBe(true);

    // Once the limit lifts and the person writes again, the new turn shows its pending row.
    const nextUser = envelope(4, { type: "message", role: "user", text: "Keep going" });
    const nextRunning = envelope(5, { type: "lifecycle", status: "running" });
    expect(shouldShowPendingAssistant([user, running, claudeLimit, nextUser, nextRunning], "running")).toBe(true);
  });
});
