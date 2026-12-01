import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import {
  buildMobileActivityEntries,
  collectWorkPreviewActivity,
  groupMobileActivityRows,
  isMobileToolActivity,
  mobileActivityReasoningGist,
  mobileActivitySteps,
  mobileActivitySummary,
  mobileActivityTitle,
  newestFirstActivity,
  workPreviewActivityStatus,
} from "../mobile-tool-activity";
import type { ReportedBackgroundWork } from "../reported-background-work";
import { buildTurnWorkPreviews, type TurnWorkPreview, type WorkPreviewStatus } from "../turn-work-preview";

const NO_BACKGROUND_WORK: ReportedBackgroundWork = { activeTasks: [], stoppedAtTurnEnd: null };

function event(id: string, content: AgentEventEnvelope["content"], sessionId = "chat"): AgentEventEnvelope {
  return {
    id,
    sessionId,
    seq: 1,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-05T12:15:00Z",
  } as AgentEventEnvelope;
}
const tool = (id: string, toolName = "Bash", sessionId = "chat") =>
  event(id, { type: "tool_use", toolName, toolUseId: id, input: { command: "/bin/bash -lc 'pwd'" } }, sessionId);
const result = (id: string, isError = false, sessionId = "chat") =>
  event(`${id}-result`, { type: "tool_result", toolUseId: id, output: "output", isError }, sessionId);

describe("mobile tool activity presentation", () => {
  test("titles the reasoning card from the turn status", () => {
    expect(mobileActivityTitle("running")).toBe("Working on your request");
    expect(mobileActivityTitle("queued")).toBe("Working on your request");
    expect(mobileActivityTitle("compacting")).toBe("Working on your request");
    expect(mobileActivityTitle("awaiting_user")).toBe("Waiting for your answer");
    expect(mobileActivityTitle("awaiting_user", true)).toBe("Worked on your request");
    expect(mobileActivityTitle("idle")).toBe("Worked on your request");
    expect(mobileActivityTitle(null)).toBe("Worked on your request");
    expect(mobileActivityTitle("interrupted")).toBe("Stopped");
    expect(mobileActivityTitle("error")).toBe("Stopped by an error");
  });

  test("lists card steps newest first without the turn-state rows, and only a running step is current", () => {
    const entries = buildMobileActivityEntries(
      [
        event("state", { type: "lifecycle", status: "running" } as never),
        event("plan", { type: "thinking", text: "Planning the change." }),
        tool("a"),
        result("a"),
        tool("b", "Read"),
      ],
      "running",
      NO_BACKGROUND_WORK,
    );
    const steps = mobileActivitySteps(entries);
    expect(steps.map((entry) => [entry.kind, entry.status])).toEqual([
      ["read", "running"],
      ["command", "completed"],
      ["thinking", null],
    ]);
  });

  test("redacts reasoning and flattens its Markdown into one plain paragraph", () => {
    const [thinking, command] = buildMobileActivityEntries(
      [
        event("think", {
          type: "thinking",
          text: "Checking files with token=secret123\n\n- **First** item\n2. `second` item",
        }),
        tool("a"),
      ],
      "running",
      NO_BACKGROUND_WORK,
    );
    if (!thinking || !command) throw new Error("expected two activity entries");
    expect(mobileActivityReasoningGist(thinking)).toBe("Checking files with token=[REDACTED] First item second item");
    expect(mobileActivityReasoningGist(command)).toBeNull();
  });

  test("lists the turn's state first, then the newest work first, inside groups too", () => {
    const entries = buildMobileActivityEntries(
      [
        event("state", { type: "lifecycle", status: "running" } as never),
        event("plan", { type: "thinking", text: "Planning the change." }),
        tool("read", "Read"),
        result("read"),
        tool("a"),
        result("a"),
        tool("b"),
      ],
      "running",
      NO_BACKGROUND_WORK,
    );
    const ordered = newestFirstActivity(entries);

    expect(ordered.map((entry) => entry.kind)).toEqual(["generating", "command", "read", "thinking"]);
    expect(ordered[1]?.envelopes.map((envelope) => envelope.id)).toEqual(["b", "a"]);
    // Presentation only: the stream-ordered entries the collapsed summary reads are untouched.
    expect(entries[3]?.envelopes.map((envelope) => envelope.id)).toEqual(["a", "b"]);
    expect(mobileActivitySummary(entries)).toBe("Planning the change.");
  });

  test("pairs actual results and groups adjacent commands without losing underlying calls", () => {
    const rows = buildMobileActivityEntries(
      [tool("a"), result("a"), tool("b"), result("b"), tool("c")],
      "running",
      NO_BACKGROUND_WORK,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.envelopes.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(rows[0]?.status).toBe("running");
    expect(buildMobileActivityEntries([tool("a"), result("a")], "running", NO_BACKGROUND_WORK)[0]?.status).toBe(
      "completed",
    );
    expect(buildMobileActivityEntries([tool("a"), result("a", true)], "running", NO_BACKGROUND_WORK)[0]?.status).toBe(
      "failed",
    );
    expect(buildMobileActivityEntries([tool("a")], "queued", NO_BACKGROUND_WORK)[0]?.status).toBe("queued");
    expect(buildMobileActivityEntries([tool("a")], "idle", NO_BACKGROUND_WORK)[0]?.status).toBe("stopped");
  });
  test("does not borrow results from another session or coalesce non-adjacent types", () => {
    const rows = buildMobileActivityEntries(
      [tool("a"), result("a", false, "other"), tool("b", "Read"), tool("c")],
      "running",
      NO_BACKGROUND_WORK,
    );
    expect(rows.map((row) => row.kind)).toEqual(["command", "read", "command"]);
    expect(rows[0]?.status).toBe("running");
  });
  test("keeps type icons independent of failure and supports actual integration/context names", () => {
    const rows = buildMobileActivityEntries(
      [
        tool("a", "Read"),
        result("a", true),
        tool("b", "WebFetch"),
        tool("c", "mcp__memory__search_nodes"),
        tool("d", "CustomIntegration"),
      ],
      "running",
      NO_BACKGROUND_WORK,
    );
    expect(rows.map((row) => row.kind)).toEqual(["read", "fetch", "context", "unknown"]);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[3]?.label).toBe("Custom Integration");
  });
  test("redacts and reduces the latest reasoning to a single-line summary", () => {
    const rows = buildMobileActivityEntries(
      [event("think", { type: "thinking", text: "Checking files with token=secret123\nMore details" })],
      "running",
      NO_BACKGROUND_WORK,
    );
    expect(mobileActivitySummary(rows)).toBe("Checking files with token=[REDACTED]");
  });
  test("never collapses conversation messages into an activity group", () => {
    const rows = groupMobileActivityRows([
      { key: "thinking", activityEnvelopes: [event("t", { type: "thinking", text: "Checking files" })] },
      { key: "tools", activityEnvelopes: [tool("a")] },
      { key: "reply" },
      { key: "next-tools", activityEnvelopes: [tool("b")] },
    ]);
    expect(rows.map((row) => row.row.key)).toEqual(["thinking", "reply", "next-tools"]);
    expect(rows[0]?.envelopes).toHaveLength(2);
    expect(rows[1]?.envelopes).toBeNull();
  });
  test("keeps a lone row's envelope array and only allocates on a real merge", () => {
    const lone = [tool("a")];
    const rows = groupMobileActivityRows([{ key: "m" }, { key: "tools", activityEnvelopes: lone }, { key: "n" }]);
    expect(rows[1]?.envelopes).toBe(lone);
    const merged = groupMobileActivityRows([
      { key: "x", activityEnvelopes: lone },
      { key: "y", activityEnvelopes: [tool("b")] },
    ]);
    expect(merged[0]?.envelopes?.map((item) => item.id)).toEqual(["a", "b"]);
    expect(lone).toHaveLength(1);
  });
  test("maps every Work Preview state onto a session status", () => {
    const settled = (status: WorkPreviewStatus) => workPreviewActivityStatus({ status, live: false }, "running");
    expect(settled("completed")).toBe("idle");
    expect(settled("stopped")).toBe("interrupted");
    expect(settled("interrupted")).toBe("interrupted");
    expect(settled("attention")).toBe("error");
    expect(settled("waiting")).toBe("awaiting_user");
    expect(workPreviewActivityStatus({ status: "working", live: true }, "queued")).toBe("queued");
  });
  test("a command that failed mid-turn leaves the turn's unfinished commands in progress", () => {
    const status = workPreviewActivityStatus({ status: "attention", live: true }, "running");
    expect(status).toBe("running");
    const rows = buildMobileActivityEntries(
      [tool("failed", "Read"), result("failed", true), tool("still-running")],
      status,
      NO_BACKGROUND_WORK,
    );
    expect(rows.map((row) => row.status)).toEqual(["failed", "running"]);
  });
  test("after a mid-turn command failure, Generating still leads and the unfinished command comes before the failed one", () => {
    const status = workPreviewActivityStatus({ status: "attention", live: true }, "running");
    const ordered = newestFirstActivity(
      buildMobileActivityEntries(
        [
          event("state", { type: "lifecycle", status: "running" } as never),
          tool("failed"),
          result("failed", true),
          tool("next"),
          result("next"),
          tool("still-running"),
        ],
        status,
        NO_BACKGROUND_WORK,
      ),
    );

    expect(ordered.map((entry) => [entry.label, entry.status])).toEqual([
      ["Generating", "running"],
      ["Run command", "failed"],
    ]);
    expect(ordered[1]?.envelopes.map((envelope) => envelope.id)).toEqual(["still-running", "next", "failed"]);
  });
  test("admits only activity envelope types as standalone summary rows", () => {
    expect(isMobileToolActivity(tool("a"))).toBe(true);
    expect(isMobileToolActivity(event("e", { type: "error", message: "boom" } as never))).toBe(false);
    expect(isMobileToolActivity(event("m", { type: "message", role: "assistant", text: "hi" } as never))).toBe(false);
  });
  test("assigns consumed envelopes and same-turn root lifecycle events to their Work Preview", () => {
    const user = (id: string) => event(id, { type: "message", role: "user", text: id } as never);
    const lifecycle = (id: string, sessionId = "chat") =>
      event(id, { type: "lifecycle", status: "running" } as never, sessionId);
    const preview = (id: string, root: string, consumed: string[]) =>
      ({
        id,
        rootUserEnvelopeId: root,
        sessionId: "chat",
        consumedEnvelopeIds: consumed,
      }) as unknown as TurnWorkPreview;
    const byPreview = collectWorkPreviewActivity(
      [
        user("u1"),
        lifecycle("l1"),
        tool("a"),
        result("a"),
        lifecycle("other", "other-session"),
        user("u2"),
        lifecycle("l2"),
        tool("b"),
      ],
      [preview("p1", "u1", ["a", "a-result"]), preview("p2", "u2", ["b"])],
    );
    expect(byPreview.get("p1")?.map((item) => item.id)).toEqual(["l1", "a", "a-result"]);
    expect(byPreview.get("p2")?.map((item) => item.id)).toEqual(["l2", "b"]);
  });
  test("shows only the latest lifecycle state per session", () => {
    const lifecycle = (id: string, status: string) => event(id, { type: "lifecycle", status } as never);
    const rows = buildMobileActivityEntries(
      [lifecycle("l1", "running"), tool("a"), result("a"), lifecycle("l2", "idle")],
      "idle",
      NO_BACKGROUND_WORK,
    );
    expect(rows.map((row) => [row.label, row.status])).toEqual([
      ["Run command", "completed"],
      ["Completed", "completed"],
    ]);
  });
  test("uses the per-turn background-work projection on mobile after settled cleanup", () => {
    const started = event("background-start", {
      type: "sub_agent",
      kind: "started",
      subagentId: "background-build",
      agentName: "Build the preview",
    });
    started.createdAt = "2026-10-05T12:03:00Z";
    const runningWork = buildTurnWorkPreviews([
      event("user-running", { type: "message", role: "user", text: "Build it" } as never),
      event("running", { type: "lifecycle", status: "running" } as never),
      started,
    ])[0]?.reportedBackgroundWork;
    if (!runningWork) throw new Error("expected running work preview");
    const running = buildMobileActivityEntries([started], "running", runningWork, Date.parse("2026-10-05T12:15:00Z"));
    expect(running.at(-1)).toMatchObject({
      label: "Build the preview",
      detail: "No completion reported · 12m",
      status: "running",
    });

    const turnEnded = event("turn-ended", {
      type: "lifecycle",
      status: "awaiting_user",
      failureStreak: "reset",
    } as never);
    const endedWork = buildTurnWorkPreviews([
      event("user-ended", { type: "message", role: "user", text: "Build it" } as never),
      event("running-ended", { type: "lifecycle", status: "running" } as never),
      started,
      turnEnded,
    ])[0]?.reportedBackgroundWork;
    if (!endedWork) throw new Error("expected settled work preview");
    const ended = buildMobileActivityEntries(
      [started, turnEnded],
      "awaiting_user",
      endedWork,
      Date.parse("2026-10-05T12:15:00Z"),
    );
    expect(ended.some((entry) => entry.label === "Build the preview" && entry.status === "running")).toBe(false);
    expect(ended.at(-1)?.label).toBe(
      "1 background task was stopped when this turn ended. Ask the agent to start it again.",
    );
  });

  test("a sub-agent the user stopped reads as stopped; a failed one as failed", () => {
    const stopped = event("c-stopped", {
      type: "sub_agent",
      kind: "errored",
      subagentId: "codex-a",
      agentName: "Codex",
      failureCause: "Stopped",
    });
    const failed = event("d-failed", {
      type: "sub_agent",
      kind: "errored",
      subagentId: "claude-a",
      agentName: "Claude",
      failureCause: "quota exceeded",
    });
    const entries = buildMobileActivityEntries([stopped, failed], "idle", NO_BACKGROUND_WORK);
    expect(entries.map(({ label, status }) => ({ label, status }))).toEqual([
      { label: "Codex", status: "stopped" },
      { label: "Claude", status: "failed" },
    ]);
  });

  test("a finished agent keeps the name its start carried, never its raw id", () => {
    const started = event("a-start", {
      type: "sub_agent",
      kind: "started",
      subagentId: "toolu_1",
      agentName: "Map paths",
    });
    const done = event("a-done", { type: "sub_agent", kind: "completed", subagentId: "toolu_1", agentName: "" });
    const orphan = event("b-done", { type: "sub_agent", kind: "errored", subagentId: "toolu_2", agentName: "" });
    const labels = buildMobileActivityEntries([started, done, orphan], "running", NO_BACKGROUND_WORK).map(
      (entry) => entry.label,
    );
    expect(labels).toContain("Map paths");
    expect(labels).not.toContain("toolu_1");
    expect(labels).not.toContain("toolu_2");
    expect(labels).toContain("Agent");
  });

  test("does not carry a legacy turn's unmatched start into a newer running turn", () => {
    const user = (id: string) => event(id, { type: "message", role: "user", text: id } as never);
    const oldStart = event("old-start", {
      type: "sub_agent",
      kind: "started",
      subagentId: "old-build",
      agentName: "Old build",
    });
    const newStart = event("new-start", {
      type: "sub_agent",
      kind: "started",
      subagentId: "new-build",
      agentName: "New build",
    });
    const transcript = [
      user("old-user"),
      event("old-running", { type: "lifecycle", status: "running" } as never),
      oldStart,
      event("old-idle", { type: "lifecycle", status: "idle" } as never),
      user("new-user"),
      event("new-running", { type: "lifecycle", status: "running" } as never),
      newStart,
    ];
    const previews = buildTurnWorkPreviews(transcript);
    const activity = collectWorkPreviewActivity(transcript, previews);
    const oldEntries = buildMobileActivityEntries(
      activity.get(previews[0]?.id ?? "") ?? [],
      "idle",
      previews[0]?.reportedBackgroundWork ?? NO_BACKGROUND_WORK,
    );
    const newEntries = buildMobileActivityEntries(
      activity.get(previews[1]?.id ?? "") ?? [],
      "running",
      previews[1]?.reportedBackgroundWork ?? NO_BACKGROUND_WORK,
    );

    expect(oldEntries.some((entry) => entry.label === "Old build" && entry.status === "running")).toBe(false);
    expect(newEntries.filter((entry) => entry.status === "running").map((entry) => entry.label)).toEqual([
      "Generating",
      "New build",
    ]);
  });
});

describe("sandbox workspace paths in reasoning", () => {
  const root = "/vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-0c6c0c1f9a3e";
  const entries = buildMobileActivityEntries(
    [event("t", { type: "thinking", text: `Checking ${root}/app/index.html` })],
    "running",
    NO_BACKGROUND_WORK,
  );

  test("the collapsed summary and the step gist show paths relative to the project", () => {
    expect(mobileActivitySummary(entries)).toBe("Checking ./app/index.html");
    expect(entries[0] ? mobileActivityReasoningGist(entries[0]) : null).toBe("Checking ./app/index.html");
  });
});
