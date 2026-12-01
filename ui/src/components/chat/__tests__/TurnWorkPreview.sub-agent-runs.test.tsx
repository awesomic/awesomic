import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";
import { SUB_AGENT_STOPPED_CAUSE, TOOL_STOPPED_OUTPUT } from "../../../lib/sub-agent-status";
import { buildTurnWorkPreviews, type TurnWorkPreview as TurnWorkPreviewModel } from "../../../lib/turn-work-preview";
import { ToolUseCard } from "../ToolUseCard";
import { TurnWorkPreview, type WorkPreviewContentRendererProps } from "../TurnWorkPreview";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHILD = "4b8f7d2e-0000-4000-8000-000000000002";

function env(
  seq: number,
  content: AgentEventPayload,
  options: { subagentId?: string; parentId?: string } = {},
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: options.parentId ?? null,
    subagentId: options.subagentId ?? null,
    createdAt: `2026-06-29T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

const user = env(1, { type: "message", role: "user", text: "Ask Codex" } as AgentEventPayload);
const runCall = env(2, {
  type: "tool_use",
  toolUseId: "run-1",
  toolName: "mcp__agents__run_agent",
  input: { agent: "codex", prompt: "Count files" },
});
const started = env(3, {
  type: "sub_agent",
  kind: "started",
  agentName: "Codex",
  subagentId: CHILD,
  model: "gpt-5.5",
});
const childStep = env(
  4,
  { type: "tool_use", toolUseId: "c1", toolName: "Bash", input: { command: "ls" }, subagentId: CHILD },
  { subagentId: CHILD },
);
const childReply = env(
  5,
  { type: "message", role: "assistant", text: "There are 12 files.", subagentId: CHILD } as AgentEventPayload,
  { subagentId: CHILD },
);
const completed = env(6, {
  type: "sub_agent",
  kind: "completed",
  agentName: "Codex",
  subagentId: CHILD,
  model: "gpt-5.5",
});
const runResult = env(
  7,
  { type: "tool_result", toolUseId: "run-1", output: "{}", isError: false },
  { parentId: runCall.id },
);
const stoppedChild = env(6, {
  type: "sub_agent",
  kind: "errored",
  agentName: "Codex",
  subagentId: CHILD,
  model: "gpt-5.5",
  failureCause: SUB_AGENT_STOPPED_CAUSE,
});
const stoppedRunResult = env(
  7,
  { type: "tool_result", toolUseId: "run-1", output: TOOL_STOPPED_OUTPUT, isError: true },
  { parentId: runCall.id },
);
const lifecycle = (seq: number, status: "running" | "idle" | "interrupted") =>
  env(seq, { type: "lifecycle", status } as AgentEventPayload);

function previewOf(envelopes: AgentEventEnvelope[]): TurnWorkPreviewModel {
  const [preview] = buildTurnWorkPreviews(envelopes);
  if (!preview) throw new Error("expected a work preview");
  return preview;
}

function PlainContent({ text }: WorkPreviewContentRendererProps): ReactElement {
  return <p>{text}</p>;
}

const renderRow = (envelope: AgentEventEnvelope): ReactElement => (
  <div data-envelope-id={envelope.id}>
    {envelope.content.type === "sub_agent"
      ? `legacy ${envelope.content.agentName} ${envelope.content.kind}`
      : envelope.id}
  </div>
);

function ssr(preview: TurnWorkPreviewModel): string {
  return renderToString(
    <TurnWorkPreview
      preview={preview}
      renderEnvelope={renderRow}
      ContentRenderer={PlainContent}
      onFileClick={undefined}
    />,
  );
}

let mountedRoot: Root | null = null;
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function mount(preview: TurnWorkPreviewModel): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = window;
  globals.document = window.document;
  globals.HTMLElement = window.HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement;
  globals.Element = window.Element;
  globals.Node = window.Node;
  globals.navigator = window.navigator;
  globals.getComputedStyle = () => ({ animationName: "none" });
  globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
  globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
  const container = window.document.getElementById("root") as unknown as HTMLElement;
  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot?.render(
      <TurnWorkPreview
        preview={preview}
        renderEnvelope={renderRow}
        ContentRenderer={PlainContent}
        onFileClick={undefined}
      />,
    );
  });
  return container;
}

describe("TurnWorkPreview with run_agent children", () => {
  test("a live child is one running card with its mark, model and timer, not legacy rows", () => {
    const preview = previewOf([user, lifecycle(2, "running"), runCall, started, childStep]);
    expect(preview.subAgentRuns).toHaveLength(1);
    const html = ssr(preview);
    expect(html).toContain('data-testid="sub-agent-run-card"');
    expect(html).toContain('data-status="running"');
    expect(html).toContain("codex");
    expect(html).toContain("Running");
    expect(html).toContain("GPT-5.5");
    expect(html).not.toContain("legacy Codex started");
    // The child's own steps stay folded inside the card.
    expect(html).not.toContain(`data-envelope-id="${childStep.id}"`);
  });

  test("a finished child stays in view after the turn with Done and its reply, and expands to its steps", () => {
    const preview = previewOf([
      user,
      lifecycle(2, "running"),
      runCall,
      started,
      childStep,
      childReply,
      completed,
      runResult,
      lifecycle(8, "idle"),
    ]);
    expect(preview.status).toBe("completed");
    const container = mount(preview);
    const card = container.querySelector('[data-testid="sub-agent-run-card"]');
    expect(card?.getAttribute("data-status")).toBe("completed");
    expect(card?.textContent).toContain("Done");
    expect(card?.textContent).toContain("There are 12 files.");
    expect(container.textContent).not.toContain("legacy Codex completed");
    const trigger = card?.querySelector("button") as HTMLButtonElement;
    act(() => trigger.click());
    const steps = container.querySelector('[data-testid="sub-agent-run-steps"]');
    // The reply leads as the Result; the child's other steps sit behind their own "steps" row.
    expect(
      steps?.querySelector(`[data-testid="sub-agent-result"] [data-envelope-id="${childReply.id}"]`),
    ).not.toBeNull();
    expect(steps?.querySelector(`[data-envelope-id="${childStep.id}"]`)).toBeNull();
    const log = steps?.querySelector('[data-testid="sub-agent-log"] button') as HTMLButtonElement;
    act(() => log.click());
    expect(steps?.querySelector(`[data-envelope-id="${childStep.id}"]`)).not.toBeNull();
    expect(steps?.querySelectorAll(`[data-envelope-id="${childReply.id}"]`)).toHaveLength(1);
  });

  test("a user Stop reads as stopped: no error count, a neutral card and a neutral tool row", () => {
    const preview = previewOf([
      user,
      lifecycle(2, "running"),
      runCall,
      started,
      childStep,
      stoppedChild,
      stoppedRunResult,
      lifecycle(8, "interrupted"),
    ]);
    expect(preview.status).toBe("stopped");
    expect(preview.summaryText).not.toContain("error");
    const html = ssr(preview);
    expect(html).toContain('data-status="stopped"');
    expect(html).toContain("Stopped");
    expect(html).not.toContain("Encountered");

    const row = renderToString(
      <ToolUseCard toolName="mcp__agents__run_agent" input={{}} pending={false} result={TOOL_STOPPED_OUTPUT} isError />,
    );
    expect(row).toContain("stopped");
    expect(row).not.toContain("failed");
    expect(row).not.toContain("bg-warning");
  });

  test("a child still marked running when the turn was stopped settles as stopped", () => {
    const preview = previewOf([
      user,
      lifecycle(2, "running"),
      runCall,
      started,
      childStep,
      lifecycle(8, "interrupted"),
    ]);
    const html = ssr(preview);
    expect(html).toContain('data-status="stopped"');
    expect(html).not.toContain("Running");
  });

  test("a provider's own Task helper keeps its legacy rows", () => {
    const task = env(3, { type: "sub_agent", kind: "started", agentName: "Research pricing", subagentId: "task-1" });
    const taskDone = env(4, { type: "sub_agent", kind: "completed", agentName: "", subagentId: "task-1" });
    const preview = previewOf([user, lifecycle(2, "running"), task, taskDone]);
    expect(preview.subAgentRuns).toHaveLength(0);
    expect(ssr(preview)).toContain("legacy Research pricing started");
  });
});
