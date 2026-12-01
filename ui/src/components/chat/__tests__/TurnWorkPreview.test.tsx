import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT } from "../../../lib/chat-tail-follow";
import type { TurnWorkPreview as TurnWorkPreviewModel, WorkPreviewStatus } from "../../../lib/turn-work-preview";
import {
  TurnWorkPreview,
  WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS,
  WorkPreviewAnnouncer,
  type WorkPreviewContentRendererProps,
} from "../TurnWorkPreview";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalDateNow = Date.now;
let mountedRoot: Root | null = null;

afterEach(() => {
  Date.now = originalDateNow;
  if (!mountedRoot) return;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    HTMLButtonElement: typeof HTMLButtonElement;
    Element: typeof Element;
    Node: typeof Node;
    navigator: Navigator;
    getComputedStyle: typeof getComputedStyle;
    requestAnimationFrame: typeof requestAnimationFrame;
    cancelAnimationFrame: typeof cancelAnimationFrame;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  globals.navigator = window.navigator as unknown as Navigator;
  globals.getComputedStyle = (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle;
  globals.requestAnimationFrame = (callback) => setTimeout(callback, 0) as unknown as number;
  globals.cancelAnimationFrame = (id) => clearTimeout(id);
  const rootElement = window.document.getElementById("root");
  if (!rootElement) throw new Error("missing test root");
  return rootElement as unknown as HTMLElement;
}

function envelope(id: string, toolName?: string): AgentEventEnvelope {
  return {
    id,
    sessionId: "session-1",
    seq: Number(id.replace(/\D/g, "")) || 1,
    role: "system",
    messageType: "tool_use",
    content: {
      type: "tool_use",
      toolName: toolName ?? (id.includes("routine") ? "Read" : "Bash"),
      toolUseId: `tool-${id}`,
      input: {},
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T07:00:00.000Z",
  };
}

function preview(status: WorkPreviewStatus, overrides: Partial<TurnWorkPreviewModel> = {}): TurnWorkPreviewModel {
  const routine = envelope("routine-2");
  const consequential = envelope("command-3");
  const nowMs = Date.now();
  return {
    id: "work-preview:user-1",
    rootUserEnvelopeId: "user-1",
    sessionId: "session-1",
    status,
    narration: {
      text: "Reviewing slides 12–20 and tracing why their styles diverge.",
      truncated: false,
      redacted: false,
      omitted: { chars: 0, lines: 0 },
    },
    routineGroups: [{ category: "read", count: 1, envelopes: [routine] }],
    consequentialEnvelopes: [consequential],
    consumedEnvelopeIds: [routine.id, consequential.id],
    evidenceRevision: `${routine.id}:pending:ok|${consequential.id}:pending:ok`,
    summaryText: "Reviewed 1 file · Ran 1 command",
    startedAtMs: nowMs - 125_000,
    durationMs: status === "completed" || status === "stopped" ? 125_000 : null,
    reportedBackgroundWork: { activeTasks: [], stoppedAtTurnEnd: null },
    subAgentRuns: [],
    announcement: {
      stateKey: `work-preview:user-1:${status}`,
      stateText:
        status === "completed"
          ? "Completed"
          : status === "waiting"
            ? "Waiting for you"
            : status === "attention"
              ? ""
              : status === "stopped"
                ? "Stopped"
                : "Working",
      blockingText: null,
      blockingEventId: null,
    },
    ...overrides,
  };
}

function PlainContent({ text }: WorkPreviewContentRendererProps): ReactElement {
  return <p data-narration>{text}</p>;
}

function renderPreview(
  model: TurnWorkPreviewModel,
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null = (item) => (
    <div data-envelope-id={item.id}>{item.id}</div>
  ),
  onFileClick?: (path: string) => void,
): HTMLElement {
  const container = installDom();
  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot?.render(
      <TurnWorkPreview
        preview={model}
        renderEnvelope={renderEnvelope}
        ContentRenderer={PlainContent}
        onFileClick={onFileClick}
      />,
    );
  });
  return container;
}

function deferAnimationFrames(): FrameRequestCallback[] {
  const callbacks: FrameRequestCallback[] = [];
  (globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame = (
    callback,
  ) => {
    callbacks.push(callback);
    return callbacks.length;
  };
  return callbacks;
}

function renderCompleted(): void {
  act(() => {
    mountedRoot?.render(
      <TurnWorkPreview
        preview={preview("completed")}
        renderEnvelope={(item) => <div data-envelope-id={item.id}>{item.id}</div>}
        ContentRenderer={PlainContent}
        onFileClick={undefined}
      />,
    );
  });
}

describe("TurnWorkPreview", () => {
  test("renders calm live state, bounded narration, compact summary, and consequential evidence", () => {
    const container = renderPreview(preview("working"));

    expect(container.textContent).not.toContain("Working");
    expect(container.textContent).toContain("Reviewing slides 12–20");
    expect(container.textContent).toContain("Reviewed 1 file · Ran 1 command");
    expect(container.querySelector('[data-envelope-id="command-3"]')).not.toBeNull();
    expect(
      container.querySelector(
        '[data-chat-reading-anchor-id="work-preview:user-1:envelope:command-3"] [data-envelope-id="command-3"]',
      ),
    ).not.toBeNull();
    expect(container.querySelector("[aria-live]")).toBeNull();

    const details = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => (details as HTMLButtonElement).click());
    expect(
      container.querySelector(
        '[data-chat-reading-anchor-id="work-preview:user-1:envelope:routine-2"] [data-envelope-id="routine-2"]',
      ),
    ).not.toBeNull();
  });

  test("a completed turn that ran with the sender's own key shows the ring on its collapsed row", () => {
    const base = envelope("command-3");
    const marked = {
      ...base,
      content: { ...base.content, personalConnection: { kind: "key", ownerName: "Maya" } },
    } as AgentEventEnvelope;
    const container = renderPreview(preview("completed", { consequentialEnvelopes: [marked] }));
    const summary = container.querySelector("[data-personal-connection-summary]");
    expect(summary?.className).toContain("ring-success");
    expect(summary?.textContent).toContain("Maya's own keys");
    expect(renderPreview(preview("completed")).querySelector("[data-personal-connection-summary]")).toBeNull();
  });

  test("preserves one DOM identity across live-to-completed transitions", async () => {
    const container = renderPreview(preview("working"));
    const first = container.querySelector('[data-work-preview-id="work-preview:user-1"]');
    expect(first).not.toBeNull();

    act(() => {
      mountedRoot?.render(
        <TurnWorkPreview
          preview={preview("completed")}
          renderEnvelope={(item) => <div data-envelope-id={item.id}>{item.id}</div>}
          ContentRenderer={PlainContent}
          onFileClick={undefined}
        />,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const next = container.querySelector('[data-work-preview-id="work-preview:user-1"]');
    expect(next).toBe(first);
    expect(container.textContent).toContain("Behind the scenes · 2m 05s · Reviewed 1 file · Ran 1 command");
    expect(container.textContent).not.toContain("Reviewing slides 12–20");
    expect(container.querySelector('[data-envelope-id="command-3"]')).toBeNull();

    const trigger = container.querySelector("button");
    act(() => (trigger as HTMLButtonElement).click());
    expect(container.querySelector('[data-envelope-id="command-3"]')).not.toBeNull();
  });

  test("signals once before user disclosure changes and once before the first completed model commit", async () => {
    const container = renderPreview(preview("working"));
    const trigger = container.querySelector<HTMLButtonElement>("button");
    const observed: Array<{ expanded: string | null; label: string }> = [];
    container.addEventListener(CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT, () => {
      observed.push({
        expanded: trigger?.getAttribute("aria-expanded") ?? null,
        label: trigger?.textContent ?? "",
      });
    });

    act(() => trigger?.click());
    expect(observed).toEqual([{ expanded: "false", label: "Behind the scenes" }]);
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    const callbacks = deferAnimationFrames();
    renderCompleted();
    expect(callbacks).toHaveLength(1);
    act(() => callbacks[0]?.(16));

    expect(observed).toEqual([
      { expanded: "false", label: "Behind the scenes" },
      { expanded: "true", label: "Behind the scenes" },
    ]);
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(trigger?.textContent).toContain("Reviewed 1 file · Ran 1 command");
  });

  test("a preview the user opened stays open when the turn completes", () => {
    const container = renderPreview(preview("working"));
    const trigger = container.querySelector<HTMLButtonElement>("button");
    act(() => trigger?.click());
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    const callbacks = deferAnimationFrames();
    renderCompleted();
    act(() => callbacks[0]?.(16));

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-envelope-id="command-3"]')).not.toBeNull();
    expect(trigger?.textContent).toContain("Reviewed 1 file · Ran 1 command");
  });

  test("a preview the user never opened stays closed when the turn completes", () => {
    const container = renderPreview(preview("working"));
    const trigger = container.querySelector<HTMLButtonElement>("button");

    const callbacks = deferAnimationFrames();
    renderCompleted();
    act(() => callbacks[0]?.(16));

    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  });

  test("hides live elapsed time and keeps the terminal duration", async () => {
    const container = renderPreview(preview("working", { startedAtMs: 0, durationMs: null }));
    expect(container.textContent).not.toContain("Working");

    act(() => {
      mountedRoot?.render(
        <TurnWorkPreview
          preview={preview("completed", { startedAtMs: 0, durationMs: 127_000 })}
          renderEnvelope={(item) => <div>{item.id}</div>}
          ContentRenderer={PlainContent}
          onFileClick={undefined}
        />,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Behind the scenes · 2m 07s");
  });

  test("passes workspace file clicks through to the bounded narration renderer", () => {
    let received: ((path: string) => void) | undefined;
    const onFileClick = (_path: string) => undefined;
    function CapturingContent(props: WorkPreviewContentRendererProps): ReactElement {
      received = props.onFileClick;
      return <p>{props.text}</p>;
    }
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() => {
      mountedRoot?.render(
        <TurnWorkPreview
          preview={preview("working")}
          renderEnvelope={(item) => <div>{item.id}</div>}
          ContentRenderer={CapturingContent}
          onFileClick={onFileClick}
        />,
      );
    });

    expect(received).toBe(onFileClick);
  });

  test("commits at most one latest semantic preview update per animation frame", () => {
    const container = installDom();
    const callbacks: FrameRequestCallback[] = [];
    (globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame = (
      callback,
    ) => {
      callbacks.push(callback);
      return callbacks.length;
    };
    mountedRoot = createRoot(container);
    let narrationRenderCount = 0;
    function CountingContent({ text }: WorkPreviewContentRendererProps): ReactElement {
      narrationRenderCount += 1;
      return <p data-narration>{text}</p>;
    }
    const render = (text: string) => {
      const model = preview("working", {
        narration: {
          text,
          truncated: false,
          redacted: false,
          omitted: { chars: 0, lines: 0 },
        },
      });
      act(() => {
        mountedRoot?.render(
          <TurnWorkPreview
            preview={model}
            renderEnvelope={(item) => <div>{item.id}</div>}
            ContentRenderer={CountingContent}
            onFileClick={undefined}
          />,
        );
      });
    };

    render("First semantic sentence.");
    callbacks.length = 0;
    render("Second semantic sentence.");
    render("Third semantic sentence.");
    render("Latest semantic sentence.");

    expect(callbacks).toHaveLength(1);
    expect(container.querySelector("[data-narration]")?.textContent).toBe("First semantic sentence.");
    expect(narrationRenderCount).toBe(1);

    act(() => callbacks[0]?.(16));
    expect(container.querySelector("[data-narration]")?.textContent).toBe("Latest semantic sentence.");
    expect(narrationRenderCount).toBe(2);
  });

  test("hides the live disclosure until routine activity exists", () => {
    const container = renderPreview(
      preview("working", {
        routineGroups: [],
        consequentialEnvelopes: [],
        consumedEnvelopeIds: [],
        evidenceRevision: "",
        summaryText: "Getting the work ready",
      }),
    );

    expect(container.textContent).toContain("Getting the work ready");
    expect(container.textContent).not.toContain("Behind the scenes");
    expect(container.textContent).not.toContain("No routine activity to show.");
  });

  test("keeps the completed disclosure even without routine activity", () => {
    const container = renderPreview(
      preview("completed", {
        routineGroups: [],
        consequentialEnvelopes: [],
        consumedEnvelopeIds: [],
        evidenceRevision: "",
      }),
    );

    expect(container.textContent).toContain("Behind the scenes");
  });

  test("mounts routine detail rows only after disclosure while keeping consequential rows visible", () => {
    const rendered: string[] = [];
    const container = renderPreview(preview("working"), (item) => {
      rendered.push(item.id);
      return <div data-envelope-id={item.id}>{item.id}</div>;
    });

    expect(rendered).toEqual(["command-3"]);
    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(trigger?.className).toContain("min-h-11");
    act(() => (trigger as HTMLButtonElement).click());
    expect(rendered).toContain("routine-2");
    expect(container.textContent).toContain("Reviewed files · 1");
  });

  test("reports the visible and total routine counts when details are incrementally mounted", () => {
    const routines = Array.from({ length: 30 }, (_, index) => envelope(`routine-${index + 10}`));
    const container = renderPreview(
      preview("working", {
        routineGroups: [{ category: "read", count: routines.length, envelopes: routines }],
      }),
    );

    const detailsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => (detailsTrigger as HTMLButtonElement).click());
    expect(container.textContent).toContain("Reviewed files · 24 of 30");

    const showMoreTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Show 6 more activities"),
    );
    act(() => (showMoreTrigger as HTMLButtonElement).click());
    expect(container.textContent).toContain("Reviewed files · 30");
    expect(container.textContent).not.toContain("Reviewed files · 30 of 30");
  });

  test("keeps a completed plan envelope visible without expanding Behind the scenes", () => {
    const planEnvelope = envelope("plan-4", "mcp__studio_plan__plan_create");
    const command = envelope("command-3");
    const container = renderPreview(
      preview("completed", {
        consequentialEnvelopes: [planEnvelope, command],
        consumedEnvelopeIds: [planEnvelope.id, command.id],
        evidenceRevision: `${planEnvelope.id}:pending:ok|${command.id}:pending:ok`,
      }),
    );

    expect(container.querySelector('[data-envelope-id="plan-4"]')).not.toBeNull();
    expect(container.querySelector('[data-envelope-id="command-3"]')).toBeNull();
    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    act(() => (trigger as HTMLButtonElement).click());
    expect(container.querySelectorAll('[data-envelope-id="plan-4"]')).toHaveLength(1);
    expect(container.querySelector('[data-envelope-id="command-3"]')).not.toBeNull();
  });

  test("omits the routine empty-state sentence when completed details contain consequential evidence", () => {
    const container = renderPreview(
      preview("completed", {
        routineGroups: [],
      }),
    );

    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => (trigger as HTMLButtonElement).click());
    expect(container.querySelector('[data-envelope-id="command-3"]')).not.toBeNull();
    expect(container.textContent).not.toContain("No routine activity to show.");
  });

  test("mounts a bounded recent-first consequential window while keeping older ordered evidence inspectable", () => {
    const consequential = Array.from({ length: WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS * 2 + 7 }, (_, index) =>
      envelope(`command-${index + 10}`),
    );
    const container = renderPreview(
      preview("working", {
        routineGroups: [],
        consequentialEnvelopes: consequential,
        consumedEnvelopeIds: consequential.map((item) => item.id),
        evidenceRevision: consequential.map((item) => item.id).join("|"),
      }),
    );

    expect(container.querySelectorAll("[data-envelope-id]")).toHaveLength(WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS);
    expect(container.querySelector(`[data-envelope-id="${consequential.at(-1)?.id}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-envelope-id="${consequential[0]?.id}"]`)).toBeNull();
    expect(container.textContent).toContain(
      `Showing activity ${consequential.length - WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS + 1}–${consequential.length} of ${consequential.length}`,
    );

    const older = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Show older activity"),
    );
    act(() => (older as HTMLButtonElement).click());
    expect(container.querySelectorAll("[data-envelope-id]")).toHaveLength(WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS);
    expect(container.querySelector(`[data-envelope-id="${consequential.at(-1)?.id}"]`)).toBeNull();

    const oldest = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Show older activity"),
    );
    act(() => (oldest as HTMLButtonElement).click());
    expect(container.querySelectorAll("[data-envelope-id]")).toHaveLength(7);
    expect(container.querySelector(`[data-envelope-id="${consequential[0]?.id}"]`)).not.toBeNull();
    expect(container.textContent).toContain(`Showing activity 1–7 of ${consequential.length}`);
  });

  test("uses the approved human state labels", () => {
    const cases: Array<[WorkPreviewStatus, string]> = [
      ["waiting", "Waiting for you"],
      ["stopped", "Stopped"],
    ];

    for (const [status, label] of cases) {
      const container = renderPreview(preview(status));
      expect(container.textContent).toContain(label);
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
    }
  });
});

describe("WorkPreviewAnnouncer", () => {
  test("announces live transitions once and seeds replay history without repeating stale states", () => {
    const container = installDom();
    mountedRoot = createRoot(container);
    const observed: string[] = [];
    const renderAnnouncement = (announcement: TurnWorkPreviewModel["announcement"], historyReplayActive = false) => {
      act(() =>
        mountedRoot?.render(
          <WorkPreviewAnnouncer announcement={announcement} historyReplayActive={historyReplayActive} />,
        ),
      );
      observed.push(container.textContent ?? "");
    };

    renderAnnouncement(preview("working").announcement);
    for (let index = 0; index < 100; index += 1) {
      renderAnnouncement({
        ...preview("working").announcement,
      });
    }
    expect(container.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
    expect(container.querySelector('[aria-live="polite"]')?.getAttribute("aria-atomic")).toBe("true");
    expect(container.textContent).toBe("Working");

    const waiting = {
      stateKey: "work-preview:user-1:waiting",
      stateText: "Waiting for you",
      blockingText: "A question needs your response.",
      blockingEventId: "question-2",
    };
    renderAnnouncement(waiting);
    expect(container.textContent).toBe("Waiting for you. A question needs your response.");

    const attention = {
      stateKey: "work-preview:user-1:attention",
      stateText: "",
      blockingText: null,
      blockingEventId: "error-3",
    };
    renderAnnouncement(attention);
    expect(container.textContent).toBe("");

    renderAnnouncement(preview("completed").announcement);
    expect(container.textContent).toBe("Completed");

    // Reconnect/history replay can revisit earlier states. Seed them as the
    // current baseline without announcing stale transitions or blockers.
    renderAnnouncement(waiting, true);
    expect(container.textContent).toBe("");
    renderAnnouncement(attention, true);
    expect(container.textContent).toBe("");
    renderAnnouncement(preview("completed").announcement, true);
    expect(container.textContent).toBe("");
    renderAnnouncement(preview("completed").announcement);
    expect(container.textContent).toBe("");

    expect(observed.filter((text) => text.includes("A question needs your response."))).toHaveLength(1);
    expect(observed.filter((text) => text.includes("An error needs review."))).toHaveLength(0);
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
  });
});
