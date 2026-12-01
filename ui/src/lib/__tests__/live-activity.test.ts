import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../api/agent-session";
import { EMPTY_AGENT_PLAN } from "../agent-task-plan";
import { CONNECTED_APP_TOOLS } from "../connected-app-tools";
import { formatActivityAge, latestAssistantModel, summarizeLiveActivity } from "../live-activity";
import { liveActivityGroupIndex, liveCardShowsPlan } from "../mobile-tool-activity";

let second = 0;
function event(
  id: string,
  content: AgentEventEnvelope["content"],
  options: { subagentId?: string; at?: number } = {},
): AgentEventEnvelope {
  const at = options.at ?? ++second;
  return {
    id,
    sessionId: "chat",
    seq: at,
    role: "assistant",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: options.subagentId ?? null,
    createdAt: new Date(Date.UTC(2026, 9, 15, 12, 0, at)).toISOString(),
  } as AgentEventEnvelope;
}
const run = (id: string, command: string, subagentId?: string) =>
  event(
    id,
    { type: "tool_use", toolName: "Bash", toolUseId: id, input: { command } },
    { ...(subagentId ? { subagentId } : {}) },
  );
const done = (id: string, isError = false, subagentId?: string) =>
  event(
    `${id}-result`,
    { type: "tool_result", toolUseId: id, output: "ok", isError },
    { ...(subagentId ? { subagentId } : {}) },
  );
const agent = (id: string, kind: "started" | "completed" | "errored", agentName = "Map the config paths") =>
  event(`${id}-${kind}-${second}`, { type: "sub_agent", kind, agentName, subagentId: id });

describe("summarizeLiveActivity", () => {
  test("says what runs now and when the last action finished, in plain words", () => {
    const activity = summarizeLiveActivity(
      [
        event("think", { type: "thinking", text: "**Plan**\n\n- Check the form, then run the tests." }),
        event("edit", { type: "tool_use", toolName: "Edit", toolUseId: "edit", input: { file_path: "src/Form.tsx" } }),
        done("edit"),
        run("test", "bun test src/Form.test.tsx"),
      ],
      null,
    );
    expect(activity.now).toBe("Running the tests");
    expect(activity.last).toMatchObject({ label: "Edited Form.tsx", failed: false });
    expect(activity.last?.atMs).toBe(Date.UTC(2026, 9, 15, 12, 0, second - 1));
    expect(activity.thought).toBe("Plan Check the form, then run the tests.");
  });

  test("a failed last action reads as a failure, so a stuck turn is visible", () => {
    const activity = summarizeLiveActivity([run("git", "git worktree list"), done("git", true)], null);
    expect(activity.now).toBe("Thinking");
    expect(activity.last).toMatchObject({ label: "A git command failed", failed: true });
  });

  test("lists agents with their own latest step and never revives a finished one on replay", () => {
    const activity = summarizeLiveActivity(
      [
        event("spawn", { type: "tool_use", toolName: "Task", toolUseId: "spawn", input: { description: "Map" } }),
        agent("map", "started"),
        agent("name", "started", "Recommend a filename"),
        agent("dev", "started", "Preview dev server"),
        run("child", "tsc --noEmit", "map"),
        agent("name", "completed"),
        agent("name", "started"),
        agent("fail", "errored", ""),
        agent("codex-fusion-1", "started", "Fusion participant"),
      ],
      null,
    );
    // The open spawn call does not hide that agents are the ones working; working agents lead the list.
    expect(activity.now).toBe("2 agents are working");
    expect(activity.agents.map(({ id, name, status, doing }) => ({ id, name, status, doing }))).toEqual([
      { id: "map", name: "Map the config paths", status: "running", doing: "Checking the code" },
      { id: "dev", name: "Preview dev server", status: "running", doing: null },
      { id: "fail", name: "Agent", status: "failed", doing: null },
      { id: "name", name: "Recommend a filename", status: "done", doing: null },
    ]);
  });

  test("a sub-agent the user stopped reads as stopped, not failed", () => {
    const activity = summarizeLiveActivity(
      [
        agent("child-a", "started", "Codex"),
        event("child-a-stopped", {
          type: "sub_agent",
          kind: "errored",
          agentName: "Codex",
          subagentId: "child-a",
          failureCause: "Stopped",
        }),
        agent("broken", "started", "Claude"),
        agent("broken", "errored", "Claude"),
      ],
      null,
    );
    expect(activity.agents.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "broken", status: "failed" },
      { id: "child-a", status: "stopped" },
    ]);
  });

  test("one working agent shows its own open step; a failed child step reads as failed", () => {
    expect(summarizeLiveActivity([agent("map", "started")], null).now).toBe("An agent is working");
    expect(summarizeLiveActivity([agent("map", "started"), run("c", "bun test", "map")], null).now).toBe(
      "Running the tests",
    );
    const failed = summarizeLiveActivity(
      [agent("map", "started"), run("c", "bun test", "map"), done("c", true, "map")],
      null,
    );
    expect(failed.agents[0]?.doing).toBe("Tests failed");
    expect(failed.now).toBe("An agent is working");
  });

  test("an open hand-off with no agent yet, and compaction, say so", () => {
    const spawn = event("s", { type: "tool_use", toolName: "Task", toolUseId: "s", input: {} });
    expect(summarizeLiveActivity([spawn], null).now).toBe("Handing work to an agent");
    expect(summarizeLiveActivity([], null, true).now).toBe("Compacting the conversation");
  });

  test("commands are named by their leading program, never by words in their arguments", () => {
    const last = (command: string, isError = false) =>
      summarizeLiveActivity([run("x", command), done("x", isError)], null).last?.label;
    expect(last("cd ui && bun test src/chat", true)).toBe("Tests failed");
    expect(last("/bin/bash -lc 'bun run typecheck'")).toBe("Checked the code");
    expect(last("CI=1 bun run build")).toBe("Built the project");
    expect(last("git commit -m 'fix test'")).toBe("Used git");
    expect(last("grep -rn test src", true)).toBe("A command failed");
    expect(last("cat test.txt")).toBe("Ran a command");
    expect(last("ls build")).toBe("Ran a command");
  });

  test("other tools keep their own label, in the past tense once done", () => {
    const tool = (toolName: string) =>
      summarizeLiveActivity([event("t", { type: "tool_use", toolName, toolUseId: "t", input: {} }), done("t")], null)
        .last?.label;
    expect(tool("Grep")).toBe("Searched the code");
    expect(tool("WebSearch")).toBe("Searched the web");
    expect(tool("mcp__browser__screenshot_page")).toBe("Reviewed the design");
    expect(tool("deploy_preview")).toBe("Laid out the design");
    expect(tool("mcp__project_files__copy_project_files")).toBe("Copied project files");
  });

  test("a connected-app call names its app, and a lookup that names none reads as the apps", () => {
    const call = (toolName: string, input: unknown, isError = false) =>
      summarizeLiveActivity(
        [event("a", { type: "tool_use", toolName, toolUseId: "a", input }), done("a", isError)],
        null,
      ).last?.label;
    expect(call(CONNECTED_APP_TOOLS.run, { tool_slug: "NOTION_SEARCH_PAGES" })).toBe("Used Notion");
    expect(call(CONNECTED_APP_TOOLS.run, { tool_slug: "NOTION_SEARCH_PAGES" }, true)).toBe("Couldn't use Notion");
    expect(call(CONNECTED_APP_TOOLS.find, { toolkits: ["notion"] })).toBe("Checked Notion");
    expect(call(CONNECTED_APP_TOOLS.list, {})).toBe("Looked through apps");
    const open = summarizeLiveActivity(
      [
        event("o", {
          type: "tool_use",
          toolName: CONNECTED_APP_TOOLS.run,
          toolUseId: "o",
          input: { tool_slug: "NOTION_SEARCH_PAGES" },
        }),
      ],
      null,
    );
    expect(open.now).toBe("Using Notion");
  });

  test("each agent shows who runs it: its own provider or model, else the turn's model, else nothing", () => {
    const start = (id: string, extra: Record<string, unknown> = {}) =>
      event(`${id}-start`, { type: "sub_agent", kind: "started", agentName: id, subagentId: id, ...extra } as never);
    const provider = (envelopes: AgentEventEnvelope[]) =>
      Object.fromEntries(summarizeLiveActivity(envelopes, null).agents.map((agent) => [agent.id, agent.provider]));
    const reply = event("reply", { type: "message", role: "assistant", text: "On it.", model: "gpt-6.1-sol" } as never);
    const childThought = event("child", { type: "thinking", text: "Reading", model: "claude-sonnet-4-5" } as never, {
      subagentId: "child-model",
    });
    expect(
      provider([
        reply,
        start("own-provider", { executionProvider: "claude" }),
        start("own-model", { model: "claude-sonnet-4-5" }),
        start("child-model"),
        childThought,
        start("inherits"),
      ]),
    ).toEqual({ "own-provider": "claude", "own-model": "claude", "child-model": "claude", inherits: "codex" });
    expect(provider([start("unknown")])).toEqual({ unknown: null });
    // The card's own events rarely carry a model; the chat passes the turn's model in.
    expect(summarizeLiveActivity([start("passed-in")], null, false, "claude-sonnet-4-5").agents[0]?.provider).toBe(
      "claude",
    );
    const user = event("user", { type: "message", role: "user", text: "Go" } as never);
    const helperReply = event(
      "helper",
      { type: "message", role: "assistant", text: "Found it.", model: "claude-sonnet-4-5" } as never,
      { subagentId: "fusion-child" },
    );
    // Only the running turn's own reply counts: not an earlier turn's, not a helper's or Fusion participant's.
    expect(latestAssistantModel([user, reply, helperReply])).toBe("gpt-6.1-sol");
    expect(latestAssistantModel([reply, user])).toBeUndefined();
    expect(latestAssistantModel([user, helperReply])).toBeUndefined();
    const unlabelledReply = event("plain", { type: "message", role: "assistant", text: "Still on it." } as never);
    expect(latestAssistantModel([user, reply, unlabelledReply])).toBeUndefined();
  });

  test("plan progress counts done steps and names the current one", () => {
    const plan = {
      firstEnvelopeId: "p",
      todos: [
        { content: "Plan the work", status: "completed", activeForm: "Planning" },
        { content: "Run the tests", status: "in_progress", activeForm: "Running the tests" },
        { content: "Summarize", status: "pending", activeForm: "Summarizing" },
      ],
    } as const;
    expect(summarizeLiveActivity([], plan).plan).toEqual({
      items: [
        { label: "Plan the work", status: "done" },
        { label: "Running the tests", status: "current" },
        { label: "Summarize", status: "pending" },
      ],
      done: 1,
      step: 2,
      current: 1,
    });
    expect(summarizeLiveActivity([], EMPTY_AGENT_PLAN).plan).toBeNull();
    expect(summarizeLiveActivity([], null).now).toBe("Getting started");
  });

  test("ages read as seconds, minutes, then hours", () => {
    expect(formatActivityAge(0, 12_500)).toBe("12s ago");
    expect(formatActivityAge(0, 4 * 60_000)).toBe("4m ago");
    expect(formatActivityAge(0, 2 * 3_600_000)).toBe("2h ago");
  });
});

describe("liveActivityGroupIndex", () => {
  const groups = (status: AgentSessionStatus | null, nextTurnStarted = false) => [
    { row: { turnPart: "turn-start" }, envelopes: null },
    { row: { activitySessionStatus: status }, envelopes: [run("a", "ls")] },
    ...(nextTurnStarted ? [{ row: { turnPart: "turn-start" }, envelopes: null }] : []),
  ];

  test("the separate plan card steps aside only while a live card carries the plan", () => {
    const base = {
      showActivePlan: true,
      mobileLiveGroupIndex: -1,
      desktopActivePreviewId: null,
      renderedRowKeys: ["p"],
    };
    expect(liveCardShowsPlan({ ...base, isMobile: true, mobileLiveGroupIndex: 2 })).toBe(true);
    // Phone turn waiting for an answer (no live group) keeps the plan card.
    expect(liveCardShowsPlan({ ...base, isMobile: true })).toBe(false);
    expect(liveCardShowsPlan({ ...base, isMobile: false, desktopActivePreviewId: "p" })).toBe(true);
    // Desktop without the Summary dock (split view) or without the live preview row keeps it.
    expect(liveCardShowsPlan({ ...base, isMobile: false })).toBe(false);
    expect(liveCardShowsPlan({ ...base, isMobile: false, desktopActivePreviewId: "other" })).toBe(false);
    expect(liveCardShowsPlan({ ...base, showActivePlan: false, isMobile: true, mobileLiveGroupIndex: 2 })).toBe(false);
  });

  test("only a turn that is still working gets the live card", () => {
    expect(liveActivityGroupIndex(groups("running"), null)).toBe(1);
    expect(liveActivityGroupIndex(groups("compacting"), null)).toBe(1);
    expect(liveActivityGroupIndex([{ row: {}, envelopes: [run("a", "ls")] }], "running")).toBe(0);
    for (const status of ["awaiting_user", "queued", "idle", "error", "interrupted"] as const)
      expect(liveActivityGroupIndex(groups(status), "running")).toBe(-1);
    expect(liveActivityGroupIndex(groups("running", true), "running")).toBe(-1);
  });
});

describe("summarizeLiveActivity with a live phase", () => {
  test("the live phase replaces only the generic now line", () => {
    expect(summarizeLiveActivity([], null).now).toBe("Getting started");
    expect(summarizeLiveActivity([], null, false, undefined, "Thinking").now).toBe("Thinking");
    // After a finished call the card says "Thinking"; a newer live tool start says more.
    expect(
      summarizeLiveActivity([run("c", "bun test"), done("c")], null, false, undefined, "Searching the code").now,
    ).toBe("Searching the code");
  });

  test("an open call, a working agent, or compaction still outrank it", () => {
    expect(summarizeLiveActivity([run("c", "bun test")], null, false, undefined, "Thinking").now).toBe(
      "Running the tests",
    );
    expect(summarizeLiveActivity([agent("map", "started")], null, false, undefined, "Thinking").now).toBe(
      "An agent is working",
    );
    expect(summarizeLiveActivity([], null, true, undefined, "Thinking").now).toBe("Compacting the conversation");
  });
});
