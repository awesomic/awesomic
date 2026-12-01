import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { toolSubtitle } from "../../components/chat/ToolUseCard";
import { nameTranscriptAgents } from "../display-paths";
import { summarizeLiveActivity } from "../live-activity";
import { buildMobileActivityEntries } from "../mobile-tool-activity";
import { deriveReportedBackgroundWork } from "../reported-background-work";

/**
 * Sibling parity for agent names: every provider's sub-agent shape reaches the chat as a short
 * title, never a raw command or a `/vercel/` path. Shapes, per worker-engine's adapters:
 * - Claude (SDK and thin CLI share `claude/event-mapper.ts`): a `Task` call with `description`,
 *   `subagent_type` and `prompt`; `task_started` reports `description || workflow_name ||
 *   task_type || "task"` as the `sub_agent` name — a background shell's description is its command.
 * - OpenCode: a lowercase `task` call with the same fields; no `sub_agent` events.
 * - Codex and Cursor: no native sub-agent events (their mappers drop collab/task items); their
 *   helpers arrive through the agent-call runner as "Codex" / "Claude", or the provider-auth
 *   classifier's "Personal provider helper".
 */
const PROJECT = "/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d";
const PROMPT = `Generate the Act 1 video using the storyboard in ${PROJECT}/storyboard.md and save it to ${PROJECT}/out/act1.mp4`;

let seq = 0;
function envelope(content: AgentEventEnvelope["content"], subagentId: string | null = null): AgentEventEnvelope {
  seq += 1;
  return {
    id: `e${seq}`,
    sessionId: "chat",
    seq,
    role: content.type === "sub_agent" ? "system" : "assistant",
    messageType: content.type,
    content,
    parentId: null,
    subagentId,
    createdAt: new Date(Date.UTC(2026, 9, 19, 12, 0, seq)).toISOString(),
  } as AgentEventEnvelope;
}
const started = (subagentId: string, agentName: string) =>
  envelope({ type: "sub_agent", kind: "started", agentName, subagentId });

/** Every place the chat shows a `sub_agent` name, for one started agent. */
function shownNames(agentName: string): string[] {
  const events = [started("agent-1", agentName)];
  const background = deriveReportedBackgroundWork(events, "running");
  return [
    summarizeLiveActivity(events, null).agents[0]?.name ?? "",
    [...buildMobileActivityEntries(events, "running", background)].find((entry) => entry.kind === "agent")?.label ?? "",
    background.activeTasks[0]?.description ?? "",
  ];
}

function expectReadable(name: string) {
  expect(name).not.toContain("/vercel/");
  expect(name).not.toMatch(/[=$]|&&|--/);
  expect(name.split(" ").length).toBeLessThanOrEqual(8);
}

describe("agent names: sibling parity", () => {
  test("Claude: a Task call and its agent read as the call's description", () => {
    const input = { description: "Generate Act 1 video", subagent_type: "general-purpose", prompt: PROMPT };
    expect(toolSubtitle("Task", input)).toBe("Generate Act 1 video");
    expect(toolSubtitle("Agent", input)).toBe("Generate Act 1 video");
    expect(shownNames("Generate Act 1 video")).toEqual([
      "Generate Act 1 video",
      "Generate Act 1 video",
      "Generate Act 1 video",
    ]);
  });

  test("Claude: a background shell named by its command reads as a short Run title", () => {
    for (const name of shownNames(`S=${PROJECT}; cd $S && python3 $S/scripts/render_act.py --act 1`)) {
      expect(name).toBe("Run render_act.py");
    }
    for (const name of shownNames(`S=${PROJECT} bun run build`)) expect(name).toBe("Run bun run build");
  });

  test("Claude: a placeholder name falls back to the spawn call's prompt", () => {
    expect(shownNames("task")).toEqual(["Agent", "Agent", "Agent"]);
    expect(shownNames("local_bash")[0]).toBe("Agent");
    const events = [
      envelope({ type: "tool_use", toolName: "Task", toolUseId: "call-1", input: { prompt: PROMPT } }),
      started("call-1", "task"),
    ];
    expect(summarizeLiveActivity(events, null).agents[0]?.name).toBe("Generate Act 1 video");
    expect(toolSubtitle("Task", { prompt: PROMPT })).toBe("Generate Act 1 video");
  });

  test("OpenCode: a task call reads as its description, or a title from its prompt", () => {
    expect(toolSubtitle("task", { description: "Audit the API", prompt: PROMPT, subagent_type: "general" })).toBe(
      "Audit the API",
    );
    expect(toolSubtitle("task", { description: "", prompt: PROMPT, subagent_type: "general" })).toBe(
      "Generate Act 1 video",
    );
  });

  test("Codex and Cursor: helpers from the agent-call runner keep their names", () => {
    expect(shownNames("Codex")).toEqual(["Codex", "Codex", "Codex"]);
    expect(shownNames("Claude")).toEqual(["Claude", "Claude", "Claude"]);
    expect(shownNames("Personal provider helper")[0]).toBe("Personal provider helper");
  });

  test("every provider: a prose description reads as written, never as a Run title", () => {
    // Claude descriptions are sentence case; Codex- and OpenCode-style ones are often lowercase.
    for (const [description, shown] of [
      ["Review `auth.ts` changes", "Review auth.ts changes"],
      ["Run tests && lint", "Run tests && lint"],
      ["find dead exports", "find dead exports"],
      ["make hero responsive", "make hero responsive"],
      ["tail the error logs", "tail the error logs"],
    ] as const) {
      expect(toolSubtitle("Task", { description, prompt: PROMPT })).toBe(shown);
      expect(toolSubtitle("task", { description, prompt: PROMPT, subagent_type: "general" })).toBe(shown);
      // Claude's `task_started` reports the description as the agent's name.
      expect(shownNames(description)).toEqual([shown, shown, shown]);
    }
  });

  test("unnamed agents are numbered alike on every surface", () => {
    const events = [
      envelope({ type: "tool_use", toolName: "Task", toolUseId: "call-1", input: { prompt: PROMPT } }),
      started("call-1", "task"),
      started("agent-2", "task"),
      started("agent-3", "local_bash"),
    ];
    const background = deriveReportedBackgroundWork(events, "running");
    const expected = ["Generate Act 1 video", "Agent", "Agent 2"];
    expect(summarizeLiveActivity(events, null).agents.map((agent) => agent.name)).toEqual(expected);
    expect(
      [...buildMobileActivityEntries(events, "running", background)]
        .filter((entry) => entry.kind === "agent")
        .map((entry) => entry.label),
    ).toEqual(expected);
    expect(background.activeTasks.map((task) => task.description)).toEqual(expected);
  });

  test("the transcript names a turn's agents as that turn's activity card does, across turns", () => {
    const turnOne = [envelope({ type: "message", role: "user", text: "one" }), started("a1", "task")];
    const turnTwo = [
      envelope({ type: "message", role: "user", text: "two" }),
      started("b1", "task"),
      envelope({ type: "sub_agent", kind: "completed", agentName: "task", subagentId: "a1" }),
    ];
    const transcript = nameTranscriptAgents([...turnOne, ...turnTwo]);
    const rowNames = (turn: AgentEventEnvelope[]) =>
      turn.filter((event) => event.content.type === "sub_agent").map((event) => transcript.get(event.id));
    expect(rowNames(turnOne)).toEqual(summarizeLiveActivity(turnOne, null).agents.map((agent) => agent.name));
    // Turn 2's card sees b1 first, then a1.
    expect(rowNames(turnTwo)).toEqual(summarizeLiveActivity(turnTwo, null).agents.map((agent) => agent.name));
    expect(rowNames(turnTwo)).toEqual(["Agent", "Agent 2"]);
  });

  test("no provider shape shows a raw command or a sandbox path as a name", () => {
    const names = [
      ...shownNames(`cd ${PROJECT} && bunx playwright test e2e/a.spec.ts --project=chromium`),
      ...shownNames(`S=${PROJECT}/.somic-cache/x; $S/run.sh`),
      ...shownNames(`${PROJECT}/agents/code-review.md`),
      ...shownNames(`Review ${PROJECT}/ui/src/a.tsx`),
      toolSubtitle("Task", { subagent_type: `${PROJECT}/agents/review.md` }),
      toolSubtitle("task", { prompt: `${PROJECT}/brief.md` }),
    ];
    for (const name of names) expectReadable(name);
  });
});
