import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";
import { buildSubAgentRuns } from "../../../lib/sub-agent-runs";
import { SubAgentRunCard } from "../SubAgentRunCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const lifecycle = (seq: number, kind: "started" | "completed") =>
  env(seq, {
    type: "sub_agent",
    kind,
    agentName: "Claude",
    subagentId: CHILD,
    model: "claude-opus-4-7",
  } as AgentEventPayload);
const step = env(3, { type: "tool_use", toolUseId: "t1", toolName: "Read", input: {} } as AgentEventPayload, CHILD);
const reply = (text: string) => env(4, { type: "message", role: "assistant", text } as AgentEventPayload, CHILD);

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

let stepRenders = 0;

function mount(
  answer: string | null,
  end: "completed" | "errored" | null = "completed",
): { container: HTMLElement; showReply: (text: string, seq: number) => void } {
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
  const failed = env(5, {
    type: "sub_agent",
    kind: "errored",
    agentName: "Claude",
    subagentId: CHILD,
    model: "claude-opus-4-7",
    failureCause: "Provider quota exceeded — try again later, and check the plan limits in settings",
  } as AgentEventPayload);
  const runOf = (text: string | null, replySeq: number) => {
    const [found] = buildSubAgentRuns([
      lifecycle(2, "started"),
      step,
      ...(text === null ? [] : [{ ...reply(text), id: `env-${replySeq}`, seq: replySeq }]),
      ...(end === "completed" ? [lifecycle(9, "completed")] : end === "errored" ? [failed] : []),
    ]);
    if (!found) throw new Error("expected a run");
    return found;
  };
  const draw = (run: ReturnType<typeof runOf>) => (
    <SubAgentRunCard
      run={run}
      renderEnvelope={(envelope) => {
        if (envelope.content.type === "tool_use") stepRenders += 1;
        return (
          <p data-envelope-id={envelope.id}>{envelope.content.type === "message" ? envelope.content.text : "step"}</p>
        );
      }}
    />
  );
  root = createRoot(container);
  act(() => {
    root?.render(draw(runOf(answer, 4)));
  });
  return {
    container,
    showReply: (text, seq) =>
      act(() => {
        root?.render(draw(runOf(text, seq)));
      }),
  };
}

const cardTrigger = (container: HTMLElement) =>
  container.querySelector('[data-testid="sub-agent-run-card"] > button') as HTMLButtonElement;

describe("SubAgentRunCard expanded", () => {
  test("opens on the Result first and keeps the other steps behind their own row", () => {
    const { container } = mount("Found 3 bugs.\n\n- one\n- two");
    act(() => cardTrigger(container).click());
    const body = container.querySelector('[data-testid="sub-agent-run-steps"]');
    const result = body?.querySelector('[data-testid="sub-agent-result"]');
    const log = body?.querySelector('[data-testid="sub-agent-log"]');
    expect(result?.textContent).toContain("Result");
    expect(result?.textContent).toContain("Found 3 bugs.");
    expect(log?.textContent).toContain("1 step");
    // The reply sits above the step log, and the step itself is not drawn until asked for.
    expect(result && log && result.compareDocumentPosition(log) & 4).toBeTruthy();
    expect(body?.querySelectorAll("[data-envelope-id]")).toHaveLength(1);
    act(() => (log?.querySelector("button") as HTMLButtonElement).click());
    expect(body?.querySelectorAll("[data-envelope-id]")).toHaveLength(2);
    expect(cardTrigger(container).getAttribute("aria-expanded")).toBe("true");
  });

  test("a one-line reply is the whole answer: no Result heading", () => {
    const { container } = mount("Found 3 bugs.");
    act(() => cardTrigger(container).click());
    expect(container.querySelector('[data-testid="sub-agent-result"] h4')).toBeNull();
  });

  test("a long reply is capped with Show full result, which lifts the cap", () => {
    const { container } = mount(`${"A sentence of the long report. ".repeat(Math.ceil(2000 / 20))}`);
    act(() => cardTrigger(container).click());
    const capped = () => container.querySelector('[data-testid="sub-agent-result"] [data-capped]');
    expect(capped()).not.toBeNull();
    const more = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Show full result");
    expect(more).toBeDefined();
    act(() => (more as HTMLButtonElement).click());
    expect(capped()).toBeNull();
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Show full result")).toBe(
      false,
    );
  });

  test("a medium reply grows naturally, with no cap and no button", () => {
    const { container } = mount("Medium reply. ".repeat(60));
    act(() => cardTrigger(container).click());
    expect(container.querySelector("[data-capped]")).toBeNull();
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Show full result")).toBe(
      false,
    );
  });

  test("both toggles are the shared disclosure trigger, so the chat holds the tapped row in place", () => {
    const { container } = mount("Found 3 bugs.\n\nMore.");
    act(() => cardTrigger(container).click());
    const triggers = container.querySelectorAll('[data-slot="collapsible-trigger"]');
    expect(triggers).toHaveLength(2);
    expect(Array.from(triggers).every((trigger) => trigger.tagName === "BUTTON")).toBe(true);
  });

  test("a child with no reply opens straight onto its steps, with no nested row to tap", () => {
    const { container } = mount(null, null);
    act(() => cardTrigger(container).click());
    const body = container.querySelector('[data-testid="sub-agent-run-steps"]');
    expect(body?.querySelector('[data-testid="sub-agent-result"]')).toBeNull();
    expect(body?.querySelector('[data-testid="sub-agent-log"] button')).toBeNull();
    expect(body?.querySelectorAll("[data-envelope-id]")).toHaveLength(1);
  });

  test("a failed child gives its full cause in the opened card", () => {
    const { container } = mount("Partial notes.", "errored");
    act(() => cardTrigger(container).click());
    const failure = container.querySelector('[data-testid="sub-agent-failure"]');
    expect(failure?.textContent).toContain("check the plan limits in settings");
  });

  test("a capped long reply is cut without a scroller", () => {
    const { container } = mount("A sentence of the long report. ".repeat(100));
    act(() => cardTrigger(container).click());
    const cut = container.querySelector("[data-capped]");
    expect(cut?.className).toContain("overflow-hidden");
    expect(cut?.getAttribute("tabindex")).toBeNull();
    expect(container.querySelector('[aria-label="Copy result"]')).not.toBeNull();
  });

  test("a different reply starts cut again, even after the first was shown in full", () => {
    const long = "A sentence of the long report. ".repeat(100);
    const { container, showReply } = mount(long);
    act(() => cardTrigger(container).click());
    const more = () =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Show full result");
    act(() => (more() as HTMLButtonElement).click());
    expect(container.querySelector("[data-capped]")).toBeNull();
    showReply(`Second ${long}`, 6);
    expect(container.querySelector("[data-capped]")).not.toBeNull();
  });

  test("a child still working keeps its last words in its steps, not as a Result", () => {
    const { container } = mount("Let me check the build config.", null);
    act(() => cardTrigger(container).click());
    const body = container.querySelector('[data-testid="sub-agent-run-steps"]');
    expect(body?.querySelector('[data-testid="sub-agent-result"]')).toBeNull();
    expect(body?.querySelector('[data-testid="sub-agent-log"] button')).toBeNull();
    expect(body?.querySelectorAll("[data-envelope-id]")).toHaveLength(2);
  });

  test("a collapsed card, and a closed nested log, never run the step renderers", () => {
    stepRenders = 0;
    const { container } = mount("Found 3 bugs.\n\nMore.");
    expect(stepRenders).toBe(0);
    act(() => cardTrigger(container).click());
    // Opened onto the Result: the steps are still behind their own closed row.
    expect(stepRenders).toBe(0);
    act(() => (container.querySelector('[data-testid="sub-agent-log"] button') as HTMLButtonElement).click());
    expect(stepRenders).toBeGreaterThan(0);
  });

  test("a running card with no reply runs the step renderers only once opened", () => {
    stepRenders = 0;
    const { container } = mount(null, null);
    expect(stepRenders).toBe(0);
    act(() => cardTrigger(container).click());
    expect(stepRenders).toBeGreaterThan(0);
  });
});
