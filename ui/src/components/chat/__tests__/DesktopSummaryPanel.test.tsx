import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../../api/agent-session";
import { COMPOSER_QUEUED_LABEL, resolveComposerRunningLabel } from "../../../lib/agent-v2-page-status";
import type { MobileActivityEntry } from "../../../lib/mobile-tool-activity";
import { buildSubAgentRuns } from "../../../lib/sub-agent-runs";
import type { TurnWorkPreview as TurnWorkPreviewModel } from "../../../lib/turn-work-preview";
import { ChatRunningStatus, DesktopReasoningWorkspace } from "../DesktopReasoningWorkspace";
import { DesktopSummaryTimeline } from "../DesktopSummaryTimeline";
import { DesktopTurnWorkPreview } from "../DesktopTurnWorkPreview";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
afterEach(() => {
  if (!mountedRoot) return;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const key of ["window", "document", "HTMLElement", "HTMLButtonElement", "Element", "Node", "navigator"]) {
    globals[key] = key === "window" ? window : (window as unknown as Record<string, unknown>)[key];
  }
  globals.getComputedStyle = () => ({ animationName: "none" });
  globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
  globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing test root");
  return root as unknown as HTMLElement;
}

function mount(element: ReactElement): HTMLElement {
  const container = installDom();
  mountedRoot = createRoot(container);
  act(() => mountedRoot?.render(element));
  return container;
}

const bashCall: AgentEventEnvelope = {
  id: "tool-1",
  sessionId: "session-1",
  seq: 2,
  role: "system",
  messageType: "tool_use",
  content: { type: "tool_use", toolName: "Bash", toolUseId: "call-1", input: { command: "ls" } },
  parentId: null,
  subagentId: null,
  createdAt: "2026-10-12T07:00:00.000Z",
};

const workingPreview: TurnWorkPreviewModel = {
  id: "work-preview:user-1",
  rootUserEnvelopeId: "user-1",
  sessionId: "session-1",
  status: "working",
  live: true,
  narration: null,
  routineGroups: [],
  consequentialEnvelopes: [bashCall],
  consumedEnvelopeIds: [bashCall.id],
  evidenceRevision: "tool-1:pending:ok",
  summaryText: "Ran 1 command",
  startedAtMs: 0,
  durationMs: null,
  announcement: { stateKey: "work-preview:user-1:working", stateText: "", summaryText: "" },
  reportedBackgroundWork: { activeTasks: [], stoppedAtTurnEnd: null },
  subAgentRuns: [],
};

const backgroundStart: AgentEventEnvelope = {
  id: "agent-1",
  sessionId: "session-1",
  seq: 3,
  role: "system",
  messageType: "sub_agent",
  content: { type: "sub_agent", kind: "started", agentName: "Dev server", subagentId: "bg-1" },
  parentId: null,
  subagentId: null,
  createdAt: "2026-10-12T07:00:00.000Z",
};

const previewWithBackgroundWork: TurnWorkPreviewModel = {
  ...workingPreview,
  reportedBackgroundWork: {
    activeTasks: [
      {
        subagentId: "bg-1",
        description: "Dev server",
        startedAt: backgroundStart.createdAt,
        startedAtMs: Date.parse(backgroundStart.createdAt),
        envelope: backgroundStart,
      },
    ],
    stoppedAtTurnEnd: null,
  },
};

function Workspace({
  withControl,
  sessionStatus = "running",
  preview = workingPreview,
}: {
  withControl: boolean;
  sessionStatus?: AgentSessionStatus | null;
  preview?: TurnWorkPreviewModel;
}) {
  return (
    <DesktopReasoningWorkspace
      enabled
      activePreviewId={workingPreview.id}
      runningLabel={resolveComposerRunningLabel(sessionStatus)}
    >
      {withControl ? (
        <DesktopTurnWorkPreview
          preview={preview}
          activityEnvelopes={[bashCall, ...(preview === workingPreview ? [] : [backgroundStart])]}
          activitySessionStatus={sessionStatus}
          ContentRenderer={() => null}
          onFileClick={undefined}
          renderEnvelope={() => null}
        />
      ) : null}
      <ChatRunningStatus visible startedAtMs={0} label="Composer status" />
    </DesktopReasoningWorkspace>
  );
}

function entry(id: string, status: MobileActivityEntry["status"]): MobileActivityEntry {
  return { id, kind: "thinking", label: id, createdAt: "2026-10-12T07:00:00.000Z", status, envelopes: [] };
}

describe("Desktop Summary panel", () => {
  test("timeline status colours come from one variant per status, without overrides", () => {
    const html = renderToString(
      <DesktopSummaryTimeline
        entries={[entry("done", "completed"), entry("live", "running"), entry("waiting", "queued")]}
        renderEnvelope={() => null}
      />,
    );
    const { document } = parseHTML(`<div>${html}</div>`);
    const rows = [...document.querySelectorAll("li")];
    // Newest first: the entries arrive in stream order and render reversed.
    expect(
      rows.map((row) => row.querySelector("[data-activity-status]")?.getAttribute("data-activity-status")),
    ).toEqual(["queued", "running", "completed"]);
    const [, liveText, doneText] = rows.map((row) => row.querySelector("[data-activity-status]")?.className ?? "");
    expect(doneText).toContain("text-success");
    expect(doneText).not.toContain("text-muted-foreground");
    expect(liveText).toContain("text-muted-foreground");
    const railDots = rows.map((row) => row.querySelector("span[aria-hidden]")?.className ?? "");
    expect(railDots[2]).toContain("bg-success");
    expect(railDots[1]).toContain("bg-running");
    expect(railDots[0]).toContain("bg-foreground");
    expect(html).not.toMatch(/\w!\s|\[\d+px/);
  });

  test("the composer status stays until the compact desktop control is actually mounted", () => {
    const container = mount(<Workspace withControl={false} />);
    expect(container.textContent).toContain("Composer status");
    act(() => mountedRoot?.render(<Workspace withControl />));
    expect(container.querySelector('[data-testid="desktop-reasoning-control"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Composer status");
    act(() => mountedRoot?.render(<Workspace withControl={false} />));
    expect(container.textContent).toContain("Composer status");
  });

  test("a queued turn keeps the queued label on the compact bar that replaces the composer timer", () => {
    const container = mount(<Workspace withControl sessionStatus="queued" />);
    const control = container.querySelector('[data-testid="desktop-reasoning-control"]');
    expect(control?.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe(COMPOSER_QUEUED_LABEL);
    expect(control?.textContent).toContain(COMPOSER_QUEUED_LABEL);
    expect(control?.textContent).not.toContain("Generating");
  });

  test("a failed command keeps the compact bar while the turn runs; a turn that ended in error falls back", () => {
    const failedCommand = { ...workingPreview, status: "attention" as const };
    const container = mount(<Workspace withControl preview={{ ...failedCommand, live: true }} />);
    expect(container.querySelector('[data-testid="desktop-reasoning-control"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Composer status");
    act(() => mountedRoot?.render(<Workspace withControl preview={{ ...failedCommand, live: false }} />));
    expect(container.querySelector('[data-testid="desktop-reasoning-control"]')).toBeNull();
    expect(container.textContent).toContain("Composer status");
  });

  test("the open Summary swallows only Escape and keeps one expand label with a pressed state", () => {
    const container = mount(<Workspace withControl />);
    const toggle = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("View Summary"),
    );
    act(() => toggle?.click());
    const aside = container.querySelector("aside");
    const reachedRoot: string[] = [];
    // React listens on the root container, so observe one level above it, where app shortcuts live.
    container.ownerDocument.addEventListener("keydown", (event) => reachedRoot.push((event as KeyboardEvent).key));
    const keydown = (key: string) =>
      act(() => {
        // linkedom has no KeyboardEvent; React reads `key` from the native event.
        const event = new window.Event("keydown", { bubbles: true });
        Object.defineProperty(event, "key", { value: key });
        aside?.dispatchEvent(event);
      });
    const expand = () => container.querySelector('aside button[aria-label="Expand Summary"]');
    expect(expand()?.getAttribute("aria-pressed")).toBe("false");
    act(() => (expand() as HTMLButtonElement | null)?.click());
    expect(expand()?.getAttribute("aria-pressed")).toBe("true");
    keydown("k");
    expect(reachedRoot).toEqual(["k"]);
    expect(container.querySelector("aside")).not.toBeNull();
    keydown("Escape");
    expect(reachedRoot).toEqual(["k"]);
    expect(container.querySelector("aside")).toBeNull();
  });

  test("Summary rows use the real session status instead of assuming the turn is running", () => {
    const container = mount(<Workspace withControl sessionStatus="interrupted" />);
    const toggle = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("View Summary"),
    );
    act(() => toggle?.click());
    const status = container.querySelector("[data-activity-status]");
    expect(status?.getAttribute("data-activity-status")).toBe("stopped");
    expect(status?.textContent).toContain("Stopped");
  });

  test("background work stays visible as a working agent on the card and appears in the Summary timeline", () => {
    const container = mount(<Workspace withControl preview={previewWithBackgroundWork} />);
    const section = container.querySelector('[aria-label="Agent work preview"]');
    expect(section?.querySelector('[aria-label="Agents"]')?.textContent).toContain("1 working");
    expect(section?.querySelector('[data-agent-status="running"]')?.textContent).toContain("Dev server");
    const toggle = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("View Summary"),
    );
    act(() => toggle?.click());
    const agentRow = container.querySelector('aside li[data-activity-kind="agent"]');
    expect(agentRow?.textContent).toContain("Dev server");
    expect(agentRow?.textContent).toContain("No completion reported");
  });

  test("a live run_agent child is its own running card, not a bare row on the live card", () => {
    const child = "4b8f7d2e-0000-4000-8000-000000000009";
    const runStart: AgentEventEnvelope = {
      ...backgroundStart,
      id: "run-start",
      content: { type: "sub_agent", kind: "started", agentName: "Codex", subagentId: child, model: "gpt-5.5" },
    };
    const childStep: AgentEventEnvelope = {
      ...bashCall,
      id: "child-step",
      seq: 4,
      subagentId: child,
    };
    const preview = { ...workingPreview, subAgentRuns: buildSubAgentRuns([runStart, childStep]) };
    const container = mount(
      <DesktopReasoningWorkspace enabled activePreviewId={workingPreview.id} runningLabel="Generating">
        <DesktopTurnWorkPreview
          preview={preview}
          activityEnvelopes={[bashCall, runStart, childStep]}
          activitySessionStatus="running"
          ContentRenderer={() => null}
          onFileClick={undefined}
          renderEnvelope={() => null}
        />
      </DesktopReasoningWorkspace>,
    );
    const card = container.querySelector('[data-testid="sub-agent-run-card"]');
    expect(card?.getAttribute("data-status")).toBe("running");
    expect(card?.textContent).toContain("GPT-5.5");
    expect(card?.textContent).toContain("Running");
    expect(container.querySelector('[data-testid="live-activity-card"] [aria-label="Agents"]')).toBeNull();
  });
});
