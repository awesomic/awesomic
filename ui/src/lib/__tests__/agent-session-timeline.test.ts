import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { buildAgentSessionTimeline, formatDuration, formatLiveDuration } from "../agent-session-timeline";

const LOCAL_CLOCK = { locale: "en-US", timeZone: "America/Los_Angeles" };

function env(
  seq: number,
  type: AgentEventEnvelope["messageType"],
  createdAt: string,
  content: AgentEventEnvelope["content"],
  parentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-a",
    seq,
    role: type === "tool_result" ? "tool" : type === "lifecycle" || type === "file_write" ? "system" : "assistant",
    messageType: type,
    content,
    parentId,
    subagentId: null,
    createdAt,
  };
}

describe("formatDuration", () => {
  it("formats compact elapsed durations for chat metadata", () => {
    expect(formatDuration(0)).toBe("<1s");
    expect(formatDuration(5_400)).toBe("5s");
    expect(formatDuration(65_000)).toBe("1m 05s");
    expect(formatDuration(3_661_000)).toBe("1h 01m");
  });

  it("rounds the total and carries instead of overflowing a sub-unit", () => {
    // Rounding each component on its own printed "60s", "2m 60s" and "1h 60m";
    // rounding the whole duration and carrying rolls it to the next unit.
    expect(formatDuration(59_600)).toBe("1m 00s"); // 59.6s rounds to 60s -> 1m 00s, never "60s"
    expect(formatDuration(179_600)).toBe("3m 00s"); // 2m 59.6s -> "3m 00s", never "2m 60s"
    expect(formatDuration(3_600_000 + 59.6 * 60_000)).toBe("1h 59m"); // never "1h 60m"
    expect(formatDuration(3_600_000 + 1_000)).toBe("1h 00m"); // 1h 1s -> "1h 00m"
  });
});

describe("formatLiveDuration", () => {
  it("formats the running meter with one decimal place for seconds", () => {
    expect(formatLiveDuration(123.456)).toBe("0.1s");
    expect(formatLiveDuration(65_987.654)).toBe("1m, 06.0s");
    expect(formatLiveDuration(3_725_000.001)).toBe("1h, 02m, 05.0s");
  });

  it("rolls rounded tenths cleanly across minute and hour boundaries", () => {
    expect(formatLiveDuration(-50)).toBe("0.0s");
    expect(formatLiveDuration(59_949)).toBe("59.9s");
    expect(formatLiveDuration(59_950)).toBe("1m, 00.0s");
    expect(formatLiveDuration(3_599_950)).toBe("1h, 00m, 00.0s");
  });
});

describe("buildAgentSessionTimeline", () => {
  it("uses running → terminal lifecycle events for total generation time", () => {
    const timeline = buildAgentSessionTimeline(
      [
        env(1, "message", "2026-05-14T08:00:00.000Z", { type: "message", role: "user", text: "go" }),
        env(2, "lifecycle", "2026-05-14T08:00:02.000Z", { type: "lifecycle", status: "running" }),
        env(3, "lifecycle", "2026-05-14T08:01:38.000Z", { type: "lifecycle", status: "idle" }),
      ],
      LOCAL_CLOCK,
    );

    expect(timeline.startedAtMs).toBe(Date.parse("2026-05-14T08:00:02.000Z"));
    expect(timeline.startedAtLabel).toBe("1:00 AM");
    expect(timeline.totalLabel).toBe("1m 36s");
    expect(timeline.timeByEnvelopeId.get("env-3")).toBe("1:01 AM");
  });

  it("falls back to the first envelope time before a running lifecycle arrives", () => {
    const timeline = buildAgentSessionTimeline(
      [env(1, "message", "2026-05-14T08:00:00.000Z", { type: "message", role: "user", text: "go" })],
      LOCAL_CLOCK,
    );

    expect(timeline.startedAtMs).toBe(Date.parse("2026-05-14T08:00:00.000Z"));
    expect(timeline.startedAtLabel).toBe("1:00 AM");
    expect(timeline.totalLabel).toBeNull();
  });

  it("resets elapsed time to the latest running lifecycle for follow-up turns", () => {
    const timeline = buildAgentSessionTimeline(
      [
        env(1, "message", "2026-05-14T08:00:00.000Z", { type: "message", role: "user", text: "first" }),
        env(2, "lifecycle", "2026-05-14T08:00:02.000Z", { type: "lifecycle", status: "running" }),
        env(3, "lifecycle", "2026-05-14T08:00:27.100Z", { type: "lifecycle", status: "idle" }),
        env(4, "message", "2026-05-14T08:01:00.000Z", { type: "message", role: "user", text: "continue" }),
        env(5, "lifecycle", "2026-05-14T08:01:01.000Z", { type: "lifecycle", status: "running" }),
        env(6, "tool_use", "2026-05-14T08:01:04.000Z", {
          type: "tool_use",
          toolName: "Read",
          toolUseId: "tool-2",
          input: {},
        }),
      ],
      LOCAL_CLOCK,
    );

    expect(timeline.startedAtMs).toBe(Date.parse("2026-05-14T08:01:01.000Z"));
    expect(timeline.timeByEnvelopeId.get("env-3")).toBeUndefined();
    expect(timeline.timeByEnvelopeId.get("env-6")).toBe("1:01 AM");
  });

  it("matches tool_use to tool_result and formats tool duration", () => {
    const timeline = buildAgentSessionTimeline(
      [
        env(1, "lifecycle", "2026-05-14T08:00:00.000Z", { type: "lifecycle", status: "running" }),
        env(2, "tool_use", "2026-05-14T08:00:05.000Z", {
          type: "tool_use",
          toolName: "mcp__imagegen__generate_image",
          toolUseId: "tool-1",
          input: {},
        }),
        env(
          3,
          "tool_result",
          "2026-05-14T08:00:21.250Z",
          {
            type: "tool_result",
            toolUseId: "tool-1",
            output: "ok",
            isError: false,
          },
          "env-2",
        ),
      ],
      LOCAL_CLOCK,
    );

    expect(timeline.timeByEnvelopeId.get("env-2")).toBe("1:00 AM");
    expect(timeline.toolDurationByEnvelopeId.get("env-2")).toBe("16s");
  });
});
