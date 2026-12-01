import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionErrorCode } from "../../integrations/provider-subscription-contract.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { ProviderSubscriptionTurnError } from "../provider-auth/errors.ts";
import {
  buildFreshSessionTranscriptPrompt,
  buildStaleSessionRecoveryPrompt,
  isStaleSessionError,
} from "../stale-session-context.ts";

describe("buildFreshSessionTranscriptPrompt", () => {
  test("adds retained transcript context when a fresh provider conversation follows a reset", () => {
    const prompt = buildFreshSessionTranscriptPrompt(
      [
        message(1, "user", "make a dashboard"),
        message(2, "assistant", "Built the dashboard scaffold."),
        message(3, "user", "now add charts"),
      ],
      "now add charts",
    );

    expect(prompt).toContain("fresh provider conversation");
    expect(prompt).toContain("[User] make a dashboard");
    expect(prompt).toContain("[Assistant] Built the dashboard scaffold.");
    expect(prompt.match(/now add charts/g)).toHaveLength(1);
    expect(prompt.endsWith("Current user request:\nnow add charts")).toBe(true);
  });

  test("returns the current prompt when no prior transcript survives", () => {
    expect(buildFreshSessionTranscriptPrompt([message(1, "user", "start")], "start")).toBe("start");
  });
});

describe("buildStaleSessionRecoveryPrompt", () => {
  test("adds bounded recent user and assistant context but omits the current user message", () => {
    const prompt = buildStaleSessionRecoveryPrompt(
      [
        message(1, "user", "make it premium"),
        message(2, "assistant", "Updated the layout direction."),
        toolResult(3),
        message(4, "user", "make the hero stronger"),
      ],
      "make the hero stronger",
    );

    expect(prompt).toContain("Provider resume failed");
    expect(prompt).toContain("[User] make it premium");
    expect(prompt).toContain("[Assistant] Updated the layout direction.");
    expect(prompt).not.toContain("[Tool] tool output");
    expect(prompt.match(/make the hero stronger/g)).toHaveLength(1);
    expect(prompt.endsWith("Current user request:\nmake the hero stronger")).toBe(true);
  });

  test("returns the original prompt when there is no useful prior transcript", () => {
    expect(buildStaleSessionRecoveryPrompt([toolResult(1)], "continue")).toBe("continue");
  });

  test("dedups the current prompt even when the worker augmented it after the persisted message", () => {
    const augmented = "make the hero stronger\n\nCurrent artifact context:\n- slide 2 image";
    const prompt = buildStaleSessionRecoveryPrompt(
      [
        message(1, "user", "make it premium"),
        message(2, "assistant", "Updated the layout direction."),
        message(3, "user", "make the hero stronger"),
      ],
      augmented,
    );

    // The raw persisted user line must not be replayed in the recap when it is a
    // prefix of the augmented current prompt — otherwise the request shows twice.
    expect(prompt.match(/make the hero stronger/g)).toHaveLength(1);
    expect(prompt).toContain("[User] make it premium");
    expect(prompt.endsWith(`Current user request:\n${augmented}`)).toBe(true);
  });

  test("dedups the persisted current request when Agent Fusion expands the fallback prompt", () => {
    const persistedCurrentPrompt = "@codex compare the options";
    const resolvedFusionPrompt = [
      "Agent Fusion results from the leading @tags have already run.",
      "User request:",
      "compare the options",
      "Output:",
      "Use the strongest proposal.",
    ].join("\n");
    const prompt = buildStaleSessionRecoveryPrompt(
      [
        message(1, "assistant", "The first option used a simpler architecture."),
        message(2, "user", persistedCurrentPrompt),
      ],
      resolvedFusionPrompt,
      persistedCurrentPrompt,
    );

    expect(prompt).toContain("[Assistant] The first option used a simpler architecture.");
    expect(prompt).not.toContain(`[User] ${persistedCurrentPrompt}`);
    expect(prompt.match(/compare the options/g)).toHaveLength(1);
    expect(prompt.endsWith(`Current user request:\n${resolvedFusionPrompt}`)).toBe(true);
  });

  test("keeps the most recent 30 transcript messages in chronological order", () => {
    const messages = Array.from({ length: 35 }, (_, index) => {
      const seq = index + 1;
      const role = seq % 2 === 0 ? "assistant" : "user";
      return message(seq, role, `entry-${String(seq).padStart(3, "0")}`);
    });
    messages.push(message(36, "user", "current request"));

    const lines = recapLines(buildStaleSessionRecoveryPrompt(messages, "current request"));

    expect(lines).toHaveLength(30);
    expect(lines[0]).toBe("[Assistant] entry-006");
    expect(lines.at(-1)).toBe("[User] entry-035");
    expect(lines.map((line) => Number(line.match(/entry-(\d+)/)?.[1]))).toEqual(
      Array.from({ length: 30 }, (_, index) => index + 6),
    );
  });

  test("allows 2,000 characters per ordinary entry and caps the ordinary recap at 24,000 characters", () => {
    const longEntries = Array.from({ length: 30 }, (_, index) =>
      message(index + 1, "user", `${String(index + 1).padStart(2, "0")}:${"x".repeat(2_500)}`),
    );
    longEntries.push(message(31, "user", "current request"));

    const lines = recapLines(buildStaleSessionRecoveryPrompt(longEntries, "current request"));
    const newestText = lines.at(-1)?.slice("[User] ".length) ?? "";

    expect(newestText).toHaveLength(2_000);
    expect(newestText.endsWith("...")).toBe(true);
    expect(lines.reduce((total, line) => total + line.length, 0)).toBeLessThanOrEqual(24_000);
    expect(lines.at(-1)).toContain("30:");
    expect(lines[0]).not.toContain("01:");
  });

  test("always keeps the last assistant answer verbatim without changing transcript order", () => {
    const lastAssistantAnswer = `Final answer:\n${"A".repeat(2_500)}`;
    const messages = [
      message(1, "assistant", lastAssistantAnswer),
      ...Array.from({ length: 30 }, (_, index) => message(index + 2, "user", `follow-up-${index + 1}`)),
      message(32, "user", "current request"),
    ];

    const recap = recapText(buildStaleSessionRecoveryPrompt(messages, "current request"));

    expect(recap.match(/^\[(?:User|Assistant)\] /gm)).toHaveLength(30);
    expect(recap.startsWith(`[Assistant] ${lastAssistantAnswer}\n[User] follow-up-2`)).toBe(true);
    expect(recap).not.toContain(`${"A".repeat(1_997)}...`);
    expect(recap.endsWith("[User] follow-up-30")).toBe(true);
  });

  test("truncates an oversized last assistant answer and caps the combined recap", () => {
    const oversizedAssistantAnswer = `Final answer:\n${"A".repeat(30_000)}`;
    // This exactly fills the old line-only budget; counting separators must exclude
    // the oldest ordinary entry to keep the rendered recap within the hard ceiling.
    const newestUserText = `latest:${"y".repeat(1_939 - "latest:".length)}`;
    const messages = [
      message(1, "assistant", oversizedAssistantAnswer),
      ...Array.from({ length: 6 }, (_, index) =>
        message(index + 2, "user", `follow-up-${index + 1}:${"x".repeat(2_500)}`),
      ),
      message(8, "user", newestUserText),
      message(9, "user", "current request"),
    ];

    const prompt = buildStaleSessionRecoveryPrompt(messages, "current request");
    const recap = recapText(prompt);
    const lines = recapLines(prompt);
    const assistantEntry = recap.split("\n[User] ")[0] ?? "";
    const assistantText = assistantEntry.slice("[Assistant] ".length);

    expect(lines).toHaveLength(7);
    expect(assistantEntry.startsWith("[Assistant] Final answer:\n")).toBe(true);
    expect(assistantText).toHaveLength(10_000);
    expect(assistantText.endsWith("...")).toBe(true);
    expect(recap.length).toBeLessThanOrEqual(24_000);
    expect(lines[1]).toContain("follow-up-2:");
    expect(lines.at(-1)).toBe(`[User] ${newestUserText}`);
  });
});

describe("isStaleSessionError", () => {
  test.each([
    "codex",
    "opencode",
  ])("a typed account failure is never a stale %s session, whatever its copy says", (provider) => {
    // The auth_expired copy reads "Your account session expired", which the
    // CLI resume patterns match. Retrying it only replays the same rejection.
    for (const code of Object.values(ProviderSubscriptionErrorCode)) {
      expect(isStaleSessionError(new ProviderSubscriptionTurnError(code), provider)).toBe(false);
    }
  });

  test("matches the Claude stale-conversation error for any provider", () => {
    expect(isStaleSessionError(new Error("No conversation found with session ID: abc"), "claude")).toBe(true);
    expect(isStaleSessionError("No conversation found with session ID: abc", "codex")).toBe(true);
  });

  test("matches codex thread-resume failures", () => {
    for (const text of [
      "Codex thread not found: thread-stale",
      "failed to resume thread thread-abc",
      "unable to resume the conversation",
      "no such thread: t-1",
      "session has expired",
      "thread does not exist",
    ]) {
      expect(isStaleSessionError(new Error(text), "codex")).toBe(true);
    }
  });

  test("does NOT match ordinary codex failures that merely co-mention a not-found token and a session noun", () => {
    for (const text of [
      "codex CLI exited 1: Error: ENOENT: no such file or directory, open '/tmp/work/session.log'",
      "command not found: python3 (while running in session)",
      "turn failed: file not found: design.md needed for this session",
      "rate limit exceeded",
      "model not found: gpt-9",
      "Agent turn made no progress for 255000ms; aborting the provider stream.",
    ]) {
      expect(isStaleSessionError(new Error(text), "codex")).toBe(false);
    }
  });

  test("widens detection for the opencode CLI provider too", () => {
    expect(isStaleSessionError(new Error("failed to resume session oc-stale"), "opencode")).toBe(true);
    expect(isStaleSessionError(new Error("session has expired"), "opencode")).toBe(true);
    // same false-positive guard as codex: a co-mentioned token must not trip it
    expect(
      isStaleSessionError(new Error("opencode CLI exited 1: ENOENT: no such file '/tmp/session.log'"), "opencode"),
    ).toBe(false);
  });

  test("only widens detection for the CLI providers, and ignores null", () => {
    expect(isStaleSessionError(new Error("failed to resume thread x"), "claude")).toBe(false);
    expect(isStaleSessionError(null, "codex")).toBe(false);
  });
});

function message(seq: number, role: "assistant" | "user", text: string): AgentEventEnvelope {
  return {
    id: `m-${seq}`,
    session_id: "s",
    seq,
    role,
    message_type: "message",
    content: { type: "message", role, text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function toolResult(seq: number): AgentEventEnvelope {
  return {
    id: `t-${seq}`,
    session_id: "s",
    seq,
    role: "tool",
    message_type: "tool_result",
    content: { type: "tool_result", toolUseId: "tool", output: "tool output", isError: false },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function recapLines(prompt: string): string[] {
  const recap = recapText(prompt);
  return recap ? recap.split("\n").filter((line) => line.startsWith("[User] ") || line.startsWith("[Assistant] ")) : [];
}

function recapText(prompt: string): string {
  return prompt.split("\nRecent transcript:\n")[1]?.split("\n\nCurrent user request:\n")[0] ?? "";
}
