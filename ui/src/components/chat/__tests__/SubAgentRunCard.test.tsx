import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";
import { buildSubAgentRuns } from "../../../lib/sub-agent-runs";
import { renderWithSubAgentRuns, SubAgentRunCard } from "../SubAgentRunCard";

const CHILD = "4b8f7d2e-0000-4000-8000-000000000002";

function env(seq: number, content: AgentEventPayload, subagentId: string | null = null): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId,
    createdAt: `2026-06-29T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

const started = env(2, {
  type: "sub_agent",
  kind: "started",
  agentName: "Claude",
  subagentId: CHILD,
  model: "claude-opus-4-7",
});
const step = env(3, { type: "tool_use", toolUseId: "t1", toolName: "Read", input: {} } as AgentEventPayload, CHILD);
const done = env(5, {
  type: "sub_agent",
  kind: "completed",
  agentName: "Claude",
  subagentId: CHILD,
  model: "claude-opus-4-7",
});
const rootStep = env(1, { type: "tool_use", toolUseId: "r1", toolName: "run_agent", input: {} } as AgentEventPayload);

describe("SubAgentRunCard", () => {
  test("shows the provider mark, model, status, and elapsed time", () => {
    const [run] = buildSubAgentRuns([started, step, done]);
    if (!run) throw new Error("expected a run");
    const html = renderToString(<SubAgentRunCard run={run} renderEnvelope={() => null} />);
    expect(html).toContain("claude-code.svg");
    expect(html).toContain('alt="Claude logo"');
    expect(html).toContain("Opus 4.7");
    expect(html).toContain("Done");
    expect(html).toContain("3s");
    expect(html).toContain("1 step");
    expect(html).toContain('data-status="completed"');
  });

  test("an unknown provider gets a neutral fallback mark instead of a broken image", () => {
    const [run] = buildSubAgentRuns([started, step, done]);
    if (!run) throw new Error("expected a run");
    const html = renderToString(
      <SubAgentRunCard run={{ ...run, provider: "gemini" as never }} renderEnvelope={() => null} />,
    );
    expect(html).toContain("sub-agent-fallback-logo");
    expect(html).not.toContain("<img");
  });

  test("folds the child into one card where it started, keeping root rows in place", () => {
    const rendered = renderWithSubAgentRuns([rootStep, started, step, done], (envelope) => (
      <p key={envelope.id}>{envelope.id}</p>
    ));
    expect(rendered).toHaveLength(2);
    const html = renderToString(<>{rendered}</>);
    expect(html.indexOf("env-1")).toBeLessThan(html.indexOf("sub-agent-run-card"));
    // Collapsed: the child's own rows are not rendered inline.
    expect(html).not.toContain("env-3");
  });

  test("a child with no final event reads as stopped once the turn has ended", () => {
    const render = (turnEnded: boolean) =>
      renderToString(<>{renderWithSubAgentRuns([started, step], () => null, turnEnded)}</>);
    expect(render(false)).toContain("Running");
    expect(render(true)).not.toContain("Running");
    expect(render(true)).toContain("Stopped");
  });

  describe("collapsed preview", () => {
    const reply = (text: string, seq = 4) =>
      env(seq, { type: "message", role: "assistant", text } as AgentEventPayload, CHILD);
    const render = (events: AgentEventEnvelope[]) => {
      const [run] = buildSubAgentRuns(events);
      if (!run) throw new Error("expected a run");
      return renderToString(<SubAgentRunCard run={run} renderEnvelope={() => null} />);
    };

    test("clamps a long markdown reply to a plain-text, two-line teaser (no `block` overriding the clamp)", () => {
      const long = `**Build:** \`bun run build\` ran once and passed.\n\n${"- **Veil:** a white layer over the meadow video. ".repeat(40)}`;
      const html = render([started, step, reply(long), done]);
      const teaser = html.match(/<span class="([^"]*)" data-testid="sub-agent-teaser">([^<]*)/);
      expect(teaser?.[1]).toContain("line-clamp-2");
      expect(teaser?.[1]).not.toMatch(/(^|\s)block(\s|$)/);
      expect(teaser?.[2]).toBe("Build: bun run build ran once and passed.");
      expect(html).not.toContain("**");
      expect(html).not.toContain("Veil");
    });

    test("a running child with no reply shows its latest step on one line", () => {
      const html = render([started, step]);
      expect(html).toContain('data-testid="sub-agent-teaser"');
      const teaser = html.match(/<span class="([^"]*)" data-testid="sub-agent-teaser">/);
      expect(teaser?.[1]).toContain("truncate");
      expect(html).toContain("Read file");
    });

    test("a running child never shows its last words as a reply, even when they are its newest row", () => {
      const html = render([started, step, reply("Let me check the build config.", 4)]);
      expect(html).not.toContain("Let me check the build config.");
      expect(html).toContain("Read file");
    });

    test("a running child whose last message is narration shows its latest step, not that sentence", () => {
      const narration = reply("Let me check the build config.", 4);
      const laterStep = env(
        5,
        {
          type: "tool_use",
          toolUseId: "t2",
          toolName: "Bash",
          input: { command: "bun run build" },
        } as AgentEventPayload,
        CHILD,
      );
      const html = render([started, step, narration, laterStep]);
      expect(html).not.toContain("Let me check the build config.");
      expect(html).toContain("bun run build");
    });

    test("a failed child shows why in the error colour, not its reply", () => {
      const failed = env(5, {
        type: "sub_agent",
        kind: "errored",
        agentName: "Claude",
        subagentId: CHILD,
        model: "claude-opus-4-7",
        failureCause: "Provider quota exceeded",
      } as AgentEventPayload);
      const html = render([started, step, reply("Partial notes."), failed]);
      expect(html).toContain('data-status="failed"');
      expect(html).toMatch(/text-error[^>]*data-testid="sub-agent-teaser">Provider quota exceeded/);
      expect(html).not.toContain("Partial notes.");
    });

    test("the status edge colour follows the status", () => {
      expect(render([started, step, done])).toContain("border-l-success");
      expect(render([started, step])).toContain("border-l-running");
    });
  });
});
