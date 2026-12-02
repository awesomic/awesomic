import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import type { TaskConversationItem } from "../../../api/task-conversation";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import type { TaskConversationTaskState } from "../../../stores/task-conversation-store";
import { makeStorage } from "../../../test-utils/storage-polyfill";
import { TooltipProvider } from "../../ui";

(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage();
mock.module("@/assets/provider-logos/claude-code.svg", () => ({ default: "claude-code.svg" }));
mock.module("@/assets/provider-logos/codex.svg", () => ({ default: "codex.svg" }));
mock.module("@/assets/provider-logos/opencode.svg", () => ({ default: "opencode.svg" }));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | null | false | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("sonner", () => ({ toast: { success: mock(() => undefined), error: mock(() => undefined) } }));

const { TaskConversationTimeline, lastDrawnConversationCreatedAt, runningTailToolGroupId } = await import(
  "../TaskConversationTimeline"
);

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useChatSessionStore.getState().reset();
});

describe("TaskConversationTimeline", () => {
  it("renders provider epochs as one continuous task timeline and gates reset to the active session", () => {
    const html = renderTimeline(
      taskState([
        userMessage("archived-message", 1, "session-claude", "First provider turn"),
        assistantMessage("archived-reply", 1, "session-claude", "First response"),
        userMessage("active-message", 2, "session-codex", "Continue with Codex"),
        assistantMessage("active-reply", 2, "session-codex", "Second response"),
      ]),
    );

    expect(html).toContain('data-conversation-item-id="archived-message"');
    expect(html).toContain('data-conversation-epoch="1"');
    expect(html).toContain('data-conversation-epoch="2"');
    expect(html).toContain('data-chat-reading-anchor-id="message:archived-reply"');
    expect(html).toContain('data-chat-reading-anchor-id="message:active-reply"');
    expect(html).not.toContain('data-chat-reading-anchor-id="message:archived-message"');
    expect(html).toContain("First provider turn");
    expect(html).toContain("Continue with Codex");
    expect(html).not.toContain("Provider epoch");
    const resetButtons = Array.from(
      html.matchAll(/<button[^>]*aria-label="Reset chat to this message"[^>]*>/g),
      (match) => match[0],
    );
    expect(resetButtons).toHaveLength(4);
    expect(resetButtons.slice(0, 2).every((button) => button.includes(' disabled=""'))).toBe(true);
    expect(resetButtons.slice(2).every((button) => !button.includes(' disabled=""'))).toBe(true);
  });

  it("shows Studio's continuation after an update as a note, not as the person's message", () => {
    const html = renderTimeline(
      taskState([
        userMessage("asked", 2, "session-codex", "Build the landing page"),
        {
          ...userMessage("continued", 2, "session-codex", "Studio was updated and restarted while you were working."),
          continuation: "worker_restart",
        },
      ]),
    );

    expect(html).toContain("Build the landing page");
    expect(html).toContain('data-testid="studio-continuation-note"');
    expect(html).toContain("Studio continued your request after an update");
    expect(html).not.toContain("Studio was updated and restarted");
  });

  it("names a continuation after a project computer restart, and an unnamed cut in generic words", () => {
    const html = renderTimeline(
      taskState([
        userMessage("asked", 2, "session-codex", "Build the landing page"),
        {
          ...userMessage("continued", 2, "session-codex", "The project computer reached its session limit."),
          continuation: "project_vm_session_limit",
        },
        {
          ...userMessage("future", 2, "session-codex", "A future cut."),
          continuation: "unknown",
        },
      ]),
    );

    expect(html).toContain("Studio continued your request on a fresh project computer");
    expect(html).toContain("Studio continued your request<");
    expect(html).not.toContain("The project computer reached its session limit.");
  });

  it("shows You only for a durable message authored by the current user id", () => {
    const html = renderTimeline(
      taskState([
        userMessage("mine", 2, "session-codex", "My prompt", {
          id: "viewer-1",
          name: "Roman",
          avatarUrl: "/api/users/viewer-1/avatar?v=1",
        }),
      ]),
      {
        currentUser: {
          id: "viewer-1",
          email: "roman@example.test",
          name: "Roman",
          avatarUrl: "/api/users/viewer-1/avatar?v=1",
        },
      },
    );

    expect(html).toContain(">You<");
    expect(html).toContain('aria-label="Your avatar"');
    expect(html).toContain('title="Roman"');
  });

  it("draws one day divider per local day, as the Talent chat does", () => {
    const first = { ...userMessage("day-1", 2, "session-codex", "Monday"), createdAt: "2026-07-27T12:00:00.000Z" };
    const sameDay = { ...userMessage("day-1b", 2, "session-codex", "Later"), createdAt: "2026-07-27T13:00:00.000Z" };
    const nextDay = { ...userMessage("day-2", 2, "session-codex", "Tuesday"), createdAt: "2026-07-28T12:00:00.000Z" };
    const html = renderTimeline(taskState([first, sameDay, nextDay]));
    const pills = html.match(/rounded-full bg-background px-3 py-1 text-xs text-muted-foreground/g) ?? [];
    expect(pills.length).toBe(2);
    expect(html.indexOf("Monday")).toBeGreaterThan(html.indexOf("rounded-full bg-background"));
  });

  it("shows another durable sender's name and avatar instead of the current viewer", () => {
    const html = renderTimeline(
      taskState([
        userMessage("theirs", 2, "session-codex", "Serge prompt", {
          id: "author-1",
          name: "Serge",
          avatarUrl: "/api/users/author-1/avatar?v=1",
        }),
      ]),
      {
        currentUser: {
          id: "viewer-1",
          email: "roman@example.test",
          name: "Roman",
          avatarUrl: "/api/users/viewer-1/avatar?v=1",
        },
      },
    );

    expect(html).toContain(">Serge<");
    expect(html).toContain('aria-label="Serge avatar"');
    expect(html).toContain('title="Serge"');
    expect(html).not.toContain(">You<");
    expect(html).not.toContain("/api/users/viewer-1/avatar?v=1");
  });

  it("uses a generic User identity when a durable message has no author", () => {
    const html = renderTimeline(taskState([userMessage("legacy", 2, "session-codex", "Legacy prompt")]), {
      currentUser: {
        id: "viewer-1",
        email: "roman@example.test",
        name: "Roman",
        avatarUrl: "/api/users/viewer-1/avatar?v=1",
      },
    });

    expect(html).toContain(">User<");
    expect(html).toContain('aria-label="User avatar"');
    expect(html).not.toContain(">You<");
    expect(html).not.toContain("/api/users/viewer-1/avatar?v=1");

    const beforeAuthHydration = renderTimeline(
      taskState([userMessage("legacy-no-viewer", 2, "session-codex", "Legacy prompt")]),
    );
    expect(beforeAuthHydration).toContain(">User<");
    expect(beforeAuthHydration).not.toContain(">You<");
  });

  it("renders durable Instant Read notes once per persisted id across provider epochs", () => {
    const html = renderTimeline(
      taskState([
        instantRead("boot-claude", 1, "session-claude", "Got it — reading the Claude brief."),
        instantRead("boot-codex", 2, "session-codex", "Got it — reading the Codex continuation."),
      ]),
    );

    expect(html.match(/data-testid="instant-read-message"/g)).toHaveLength(2);
    expect(html.match(/data-conversation-item-id="boot-claude"/g)).toHaveLength(1);
    expect(html.match(/data-conversation-item-id="boot-codex"/g)).toHaveLength(1);
    expect(html).toContain("Got it — reading the Claude brief.");
    expect(html).toContain("Got it — reading the Codex continuation.");
    expect(html.match(/data-testid="instant-read-message" aria-live="off"/g)).toHaveLength(2);
    expect(html.match(/Awesomic/g)).toHaveLength(6);
    expect(html.match(/Awesomic assistant avatar/g)).toHaveLength(2);
    expect(html.match(/data-testid="message-action-slot"/g)).toHaveLength(2);
    expect(html.match(/min-h-6/g)).toHaveLength(2);
    expect(html).not.toContain("GPT-5.5");
  });

  it("leaves its rows alone when the page re-renders with nothing new for them", () => {
    const root = installDom();
    let parses = 0;
    const BaseParser = globalThis.DOMParser;
    globalThis.DOMParser = class extends BaseParser {
      constructor() {
        super();
        parses += 1;
      }
    } as typeof DOMParser;
    try {
      const state = taskState([
        assistantMessage("reply-1", 2, "session-codex", "First **reply**"),
        assistantMessage("reply-2", 2, "session-codex", "Second **reply**"),
      ]);
      const onFileClick = () => {};
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(state, { onFileClick })));
      // Each reply's markdown is parsed once on mount.
      expect(parses).toBe(2);

      // The chat page re-renders for its route, panes and composer, handing the timeline fresh unrelated props.
      act(() =>
        mountedRoot?.render(timelineNode(state, { onFileClick, onRetry: () => {}, onLoadEarlier: async () => {} })),
      );
      expect(parses).toBe(2);

      // A prop the rows draw from still reaches them: their file links take the new handler.
      act(() => mountedRoot?.render(timelineNode(state, { onFileClick: () => {} })));
      expect(parses).toBe(4);
      expect(root.innerHTML).toContain("Second <strong>reply</strong>");
    } finally {
      globalThis.DOMParser = BaseParser;
    }
  });

  it("a live batch for the active session leaves settled rows alone", () => {
    const root = installDom();
    const parses = countMarkdownParses("First", "Second");
    try {
      useChatSessionStore.getState().setSessionId("session-codex");
      useChatSessionStore.getState().appendEnvelopes([{ ...activeUserEnvelope("ask", []), seq: 1 }]);
      const items = [
        assistantMessageAt("reply-1", 2, "session-codex", "First `notes.md`", 2),
        fileWrite("file-1", 2, "session-codex", "notes.md", 3),
        assistantMessageAt("reply-2", 2, "session-codex", "Second **reply**", 4),
      ];
      const onFileClick = () => {};
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(taskState(items), { onFileClick })));
      expect(parses.count).toBe(2);

      // A streamed batch with no image result, then the store's merge handing over a new items array.
      act(() => useChatSessionStore.getState().appendEnvelopes([liveAssistantEnvelope("live-1", 5, "Working")]));
      act(() => mountedRoot?.render(timelineNode(taskState([...items]), { onFileClick })));
      expect(parses.count).toBe(2);
    } finally {
      parses.restore();
    }
  });

  it("a new history item re-renders only itself", () => {
    const root = installDom();
    const parses = countMarkdownParses("First", "Second", "Third");
    try {
      useChatSessionStore.getState().setSessionId("session-codex");
      const items = [
        assistantMessageAt("reply-1", 2, "session-codex", "First `notes.md`", 2),
        fileWrite("file-1", 2, "session-codex", "notes.md", 3),
        assistantMessageAt("reply-2", 2, "session-codex", "Second **reply**", 4),
      ];
      const onFileClick = () => {};
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(taskState(items), { onFileClick })));
      expect(parses.count).toBe(2);

      const next = [...items, assistantMessageAt("reply-3", 2, "session-codex", "Third **reply**", 5)];
      act(() => mountedRoot?.render(timelineNode(taskState(next), { onFileClick })));
      expect(parses.count).toBe(3);
    } finally {
      parses.restore();
    }
  });

  it("a live file write leaves history replies alone", () => {
    const root = installDom();
    let commits = 0;
    const state = taskState([
      assistantMessageAt("reply-1", 2, "session-codex", "First `notes.md`", 2),
      assistantMessageAt("reply-2", 2, "session-codex", "Second **reply**", 4),
    ]);
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        createElement(
          Profiler,
          {
            id: "timeline",
            onRender: () => {
              commits += 1;
            },
          },
          timelineNode(state),
        ),
      ),
    );
    const before = commits;

    act(() =>
      useChatSessionStore.setState({
        files: new Map([["notes.md", { seq: 9, deletedAt: null }]]) as unknown as ReturnType<
          typeof useChatSessionStore.getState
        >["files"],
      }),
    );

    expect(commits).toBe(before);
  });

  it("a new image result still reaches its rows", () => {
    const root = installDom();
    // The reply without the image is the one to watch: only the new set can make it re-read its links.
    const parses = countMarkdownParses("Earlier");
    try {
      const [request, ...imageResult] = activeImageResultEnvelopes();
      useChatSessionStore.getState().setSessionId("session-codex");
      useChatSessionStore.getState().appendEnvelopes(request ? [request] : []);
      const state = taskState([
        assistantMessageAt("reply-1", 2, "session-codex", "Earlier **reply**", 2),
        assistantMessageAt("active-image-reply", 2, "session-codex", "Done: `src/assets/generated-hero.png`", 4),
      ]);
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(state, { onFileClick: () => undefined })));
      expect(parses.count).toBe(1);

      // A new generated path is a new set, so every active-session reply re-reads its links.
      act(() => useChatSessionStore.getState().appendEnvelopes(imageResult));
      expect(parses.count).toBe(2);
      expect(root.innerHTML).toContain("google/gemini-3.1-flash-image");
    } finally {
      parses.restore();
    }
  });

  it("keeps an unattributed persisted failure out of chat without restoring inline Retry", () => {
    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            userMessage("active-message", 2, "session-codex", "Use these files"),
            {
              id: "active-error",
              epochIndex: 2,
              seq: 2,
              createdAt: "2026-07-27T12:01:00.000Z",
              type: "error",
              message: "provider failed",
              recoverable: true,
              causeCode: null,
            },
          ]),
        ),
      ),
    );

    expect(root.querySelector('[data-testid="provider-error-message"]')).toBeNull();
    expect(Array.from(root.querySelectorAll("button")).some((button) => button.textContent === "Retry")).toBe(false);
  });

  // Regression: the live list's day boundary must come from the last row the history actually
  // draws, not from a hidden item (review on PR #3338).
  it("takes the live list's day boundary from the last drawn history row, skipping hidden ones", () => {
    const visible = { ...userMessage("monday", 2, "session-codex", "Monday"), createdAt: "2026-07-27T12:00:00.000Z" };
    const reply = assistantMessage("reply", 2, "session-codex", "Done.");
    const resolvedReply = { ...reply, createdAt: "2026-07-27T12:02:00.000Z" };
    const hiddenError: TaskConversationItem = {
      id: "stale-error",
      epochIndex: 2,
      seq: 3,
      createdAt: "2026-07-28T09:00:00.000Z",
      type: "error",
      message: "provider failed",
      recoverable: true,
      causeCode: null,
    };
    const laterReply = {
      ...assistantMessage("later", 2, "session-codex", "Recovered."),
      createdAt: "2026-07-27T12:03:00.000Z",
    };
    // The error is superseded by the reply after it, so the history hides it.
    expect(lastDrawnConversationCreatedAt([visible, resolvedReply, hiddenError, laterReply])).toBe(
      laterReply.createdAt,
    );
    const fallback = {
      id: "fallback",
      epochIndex: 2,
      seq: 4,
      createdAt: "2026-07-28T10:00:00.000Z",
      type: "model_fallback",
    } as unknown as TaskConversationItem;
    expect(lastDrawnConversationCreatedAt([visible, fallback])).toBe(visible.createdAt);
    expect(lastDrawnConversationCreatedAt([])).toBeNull();
  });

  it("hides a recoverable error that a later assistant reply already resolved", () => {
    const html = renderTimeline(
      taskState([
        userMessage("active-message", 2, "session-codex", "Publish the site"),
        {
          id: "stale-error",
          epochIndex: 2,
          seq: 2,
          createdAt: "2026-07-27T12:01:00.000Z",
          type: "error",
          message: "provider failed",
          recoverable: true,
          causeCode: null,
        },
        assistantMessage("recovered-reply", 2, "session-codex", "Published, all pages live."),
      ]),
    );

    expect(html).toContain("Published, all pages live.");
    expect(html).not.toContain("agent-error-card");
    expect(html).not.toContain("couldn&#x27;t complete");
  });

  it("does not load older pages solely to reconstruct the removed inline Retry", async () => {
    const onLoadEarlier = mock(async () => undefined);
    const root = installDom();
    mountedRoot = createRoot(root);

    await act(async () => {
      mountedRoot?.render(
        timelineNode(
          {
            ...taskState([
              {
                id: "boundary-error",
                epochIndex: 2,
                seq: 200,
                createdAt: "2026-07-27T12:01:00.000Z",
                type: "error",
                message: "provider failed",
                recoverable: true,
                causeCode: null,
              },
            ]),
            nextCursor: "earlier-page",
            hasMore: true,
          },
          { onLoadEarlier },
        ),
      );
    });

    expect(onLoadEarlier).toHaveBeenCalledTimes(0);
  });

  it("history start auto-loads once when its sentinel scrolls into view", async () => {
    const onLoadEarlier = mock(async () => undefined);
    const observers = installIntersectionObservers();
    try {
      const root = installDom();
      mountedRoot = createRoot(root);
      await act(async () => {
        mountedRoot?.render(timelineNode(olderHistoryState({}), { onLoadEarlier }));
      });

      const watcher = observers.at(-1);
      if (!watcher) throw new Error("history start is not watched");
      // It reaches one screen above the view, so the next page is there before the reader is.
      expect(watcher.options?.rootMargin).toBe("100% 0px 0px 0px");
      watcher.fire(false);
      expect(onLoadEarlier).toHaveBeenCalledTimes(0);

      watcher.fire(true);
      watcher.fire(true);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      // The button stays for retry and keyboard or screen-reader users.
      expect(root.querySelector('[data-testid="load-earlier-messages"]')).not.toBeNull();
    } finally {
      observers.restore();
    }
  });

  it("history start watches the scroller it is given, not a guessed ancestor", async () => {
    const observers = installIntersectionObservers();
    try {
      const root = installDom();
      const scroller = root.ownerDocument.createElement("div");
      mountedRoot = createRoot(root);
      await act(async () => {
        mountedRoot?.render(timelineNode(olderHistoryState({}), { scrollerRef: { current: scroller } }));
      });

      expect(observers.at(-1)?.options?.root).toBe(scroller);
    } finally {
      observers.restore();
    }
  });

  it("history start does not auto-load while loading, after an error, or with no more history", async () => {
    const onLoadEarlier = mock(async () => undefined);
    const observers = installIntersectionObservers();
    try {
      const root = installDom();
      mountedRoot = createRoot(root);
      for (const state of [
        olderHistoryState({ pageLoading: true }),
        olderHistoryState({ pageError: "network interrupted" }),
        olderHistoryState({ hasMore: false }),
      ]) {
        await act(async () => {
          mountedRoot?.render(timelineNode(state, { onLoadEarlier }));
        });
        for (const watcher of observers.filter((observer) => observer.connected)) watcher.fire(true);
      }
      expect(onLoadEarlier).toHaveBeenCalledTimes(0);
    } finally {
      observers.restore();
    }
  });

  it("renders a skeleton before REST history resolves and a fail-closed access state after denial", () => {
    const loading = renderTimeline(null);
    expect(loading).toContain('aria-label="Loading chat history"');

    const denied = renderTimeline({
      ...taskState([]),
      loadState: "access_denied",
      accessDenied: true,
    });
    expect(denied).toContain('data-testid="task-conversation-access-error"');
    expect(denied).toContain("no longer have access");
  });

  it("renders no empty-state copy after an empty conversation loads", () => {
    expect(renderTimeline(taskState([]))).not.toContain("No messages yet");
  });

  it("downgrades a REST history failure when the current session replay is already visible", () => {
    const html = renderTimeline(
      {
        ...taskState([]),
        loadState: "transient_error",
        error: "network interrupted",
      },
      { hasVisibleSessionReplay: true },
    );

    expect(html).not.toContain("Refresh failed. Showing the conversation already loaded.");
    expect(html).not.toContain('data-testid="task-conversation-load-error"');
    expect(html).not.toContain("Conversation history couldn&#x27;t be loaded");
  });

  it("keeps a blocking history error when neither REST nor session replay has messages", () => {
    const html = renderTimeline({
      ...taskState([]),
      loadState: "transient_error",
      error: "network interrupted",
    });

    expect(html).toContain('data-testid="task-conversation-load-error"');
    expect(html).toContain("Conversation history couldn&#x27;t be loaded");
    expect(html).not.toContain("Showing the conversation already loaded.");
  });

  it("keeps archived pending questions read-only while an editor can answer the active-session question", () => {
    const archived = renderTimeline(taskState([question("archived-question", 1, "session-claude")]));
    const active = renderTimeline(taskState([question("active-question", 2, "session-codex")]));

    expect(archived).toContain("Archived question");
    expect(archived.match(/<button[^>]*role="radio"[^>]*>/)?.[0]).toContain('disabled=""');
    expect(active).not.toContain("Archived question");
    expect(active.match(/<button[^>]*role="radio"[^>]*>/)?.[0]).not.toContain('disabled=""');
  });

  it("makes active questions and reset controls read-only for a task viewer", () => {
    const html = renderTimeline(
      taskState([
        userMessage("active-message", 2, "session-codex", "Continue here"),
        question("active-question", 2, "session-codex"),
      ]),
      { canEditTask: false },
    );

    expect(html).toContain("View only");
    expect(html.match(/<button[^>]*role="radio"[^>]*>/)?.[0]).toContain('disabled=""');
    expect(html).not.toContain('aria-label="Reset chat to this message"');
  });

  it("keeps same-id Studio Plan items distinct across provider epochs", () => {
    const html = renderTimeline(
      taskState([
        planCard("plan-claude", 1, "shared-plan-id", "Claude plan"),
        planCard("plan-codex", 2, "shared-plan-id", "Codex plan"),
      ]),
    );

    expect(html).toContain("Claude plan");
    expect(html).toContain("Codex plan");
  });

  it("scopes a Studio Plan delete to its provider epoch", () => {
    const html = renderTimeline(
      taskState([
        planCard("plan-claude", 1, "shared-plan-id", "Claude plan"),
        planCard("plan-codex", 2, "shared-plan-id", "Codex plan"),
        planCard("delete-codex", 2, "shared-plan-id", null, "delete"),
      ]),
    );

    expect(html).toContain("Claude plan");
    expect(html).not.toContain("Codex plan");
  });

  it("renders one completed plan on its previous turn after reload", () => {
    const firstCreate = { ...planCard("create-first", 2, "1", "First checkpoint"), seq: 2 };
    const secondCreate = { ...planCard("create-second", 2, "2", "Second checkpoint"), seq: 3 };
    const firstUpdate = {
      ...planCard("update-first", 2, "1", null, "update"),
      seq: 4,
      status: "completed" as const,
    };
    const secondUpdate = {
      ...planCard("update-second", 2, "2", null, "update"),
      seq: 5,
      status: "completed" as const,
    };
    const html = renderTimeline(
      taskState([
        userMessage("first-prompt", 2, "session-codex", "Create two checkpoints"),
        firstCreate,
        secondCreate,
        firstUpdate,
        secondUpdate,
        assistantMessageAt("first-reply", 2, "session-codex", "Both are complete.", 6),
        { ...userMessage("second-prompt", 2, "session-codex", "Second turn complete"), seq: 7 },
        assistantMessageAt("second-reply", 2, "session-codex", "Second turn complete.", 8),
      ]),
    );
    const { document } = parseHTML(`<body>${html}</body>`);
    const plans = document.querySelectorAll('[aria-label="Agent plan"]');

    expect(plans).toHaveLength(1);
    expect(plans[0]?.textContent).toContain("2/2");
    expect(plans[0]?.textContent).toContain("First checkpoint");
    expect(plans[0]?.textContent).toContain("Second checkpoint");
    expect(plans[0]?.closest("[data-conversation-item-id]")?.getAttribute("data-conversation-item-id")).toBe(
      "update-second",
    );
    expect(html.indexOf("Second checkpoint")).toBeLessThan(html.indexOf("Second turn complete"));
  });

  it("does not let a projected subagent user message split the root turn plan", () => {
    const rootAuthor = { id: "user-1", name: "Ada", avatarUrl: null };
    const html = renderTimeline(
      taskState([
        userMessage("root-prompt", 2, "session-codex", "Create one checkpoint", rootAuthor),
        { ...planCard("create-first", 2, "1", "First checkpoint"), seq: 2 },
        { ...userMessage("subagent-prompt", 2, "session-codex", "Check the checkpoint"), seq: 3 },
        {
          ...planCard("update-first", 2, "1", null, "update"),
          seq: 4,
          status: "completed" as const,
        },
        { ...userMessage("next-root-prompt", 2, "session-codex", "Continue", rootAuthor), seq: 5 },
      ]),
    );
    const { document } = parseHTML(`<body>${html}</body>`);
    const plans = document.querySelectorAll('[aria-label="Agent plan"]');

    expect(plans).toHaveLength(1);
    expect(plans[0]?.textContent).toContain("1/1");
    expect(plans[0]?.textContent).toContain("First checkpoint");
    expect(plans[0]?.closest("[data-conversation-item-id]")?.getAttribute("data-conversation-item-id")).toBe(
      "update-first",
    );
  });

  it("does not recreate a previous turn plan from an update-only later turn", () => {
    const rootAuthor = { id: "user-1", name: "Ada", avatarUrl: null };
    const html = renderTimeline(
      taskState([
        userMessage("first-prompt", 2, "session-codex", "Create one checkpoint", rootAuthor),
        { ...planCard("create-first", 2, "1", "First checkpoint"), seq: 2 },
        assistantMessageAt("first-reply", 2, "session-codex", "Created.", 3),
        { ...userMessage("second-prompt", 2, "session-codex", "Continue without a new plan", rootAuthor), seq: 4 },
        {
          ...planCard("orphan-update", 2, "1", "First checkpoint", "update"),
          seq: 5,
          status: "completed" as const,
        },
      ]),
    );
    const { document } = parseHTML(`<body>${html}</body>`);
    const plans = document.querySelectorAll('[aria-label="Agent plan"]');

    expect(plans).toHaveLength(1);
    expect(plans[0]?.textContent).toContain("First checkpoint");
    expect(plans[0]?.closest("[data-conversation-item-id]")?.getAttribute("data-conversation-item-id")).toBe(
      "create-first",
    );
    expect(html.indexOf("First checkpoint")).toBeLessThan(html.indexOf("Continue without a new plan"));
  });

  it("keeps a grown tool group's DOM node and open state and loads only its new steps", async () => {
    const group = (toSeq: number): TaskConversationItem => ({
      id: "tool_group:session-codex:4",
      epochIndex: 2,
      seq: 4,
      createdAt: "2026-07-27T12:01:00.000Z",
      type: "tool_group",
      sessionId: "session-codex",
      fromSeq: 4,
      toSeq,
      toolNames: ["Read"],
      callCount: 1,
      thinkingCount: 0,
      subagentCount: 0,
      previews: [],
      contentTruncated: true,
    });
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = mock((url: string) => {
      urls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ messages: [], next_from_seq: null }),
      } as Response);
    }) as unknown as typeof fetch;
    try {
      const root = installDom();
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(taskState([group(5)]))));
      const row = root.querySelector('[data-testid="tool-group-row"]');
      act(() => (row?.querySelector("button") as HTMLButtonElement).click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      act(() => mountedRoot?.render(timelineNode(taskState([group(9)]))));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(root.querySelector('[data-testid="tool-group-row"]')).toBe(row);
      expect(row?.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
      expect(urls).toHaveLength(2);
      expect(urls[1]).toContain("from_seq=6&to_seq=9");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("joins active attachment presentation onto the durable user row exactly once", () => {
    useChatSessionStore.getState().reset();
    useChatSessionStore.getState().setSessionId("session-codex");
    useChatSessionStore.getState().appendEnvelopes([
      activeUserEnvelope("active-message", [
        {
          type: "file",
          fileId: "file-brief",
          name: "brief.pdf",
          mimeType: "application/pdf",
          workspacePath: "uploads/brief.pdf",
        },
        {
          type: "image",
          fileId: "image-hero",
          name: "hero.png",
          mimeType: "image/png",
        },
      ]),
    ]);

    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(taskState([userMessage("active-message", 2, "session-codex", "Use these files")])),
      ),
    );
    const html = root.innerHTML;

    expect(html.match(/data-conversation-item-id="active-message"/g)).toHaveLength(1);
    expect(html.match(/Use these files/g)).toHaveLength(1);
    expect(html.match(/href="\/api\/files\/file-brief\/stream"/g)).toHaveLength(1);
    expect(html.match(/<img/g)).toHaveLength(1);
  });

  it("shows a reopened idle chat's attachment and skill chips from the loaded rows alone", () => {
    useChatSessionStore.getState().reset();
    useChatSessionStore.getState().setSessionId("session-codex");

    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            {
              ...userMessage("rest-message", 2, "session-codex", "Use the brief"),
              skills: [{ id: "skill-brand", slug: "brand", name: "Brand voice", insertAt: 0 }],
              attachments: [
                {
                  type: "file",
                  fileId: "file-rest",
                  name: "rest-brief.pdf",
                  mimeType: "application/pdf",
                  workspacePath: "uploads/rest-brief.pdf",
                },
              ],
            },
          ]),
        ),
      ),
    );
    const html = root.innerHTML;

    expect(html).toContain("Brand voice");
    expect(html).toContain('title="/brand"');
    expect(html.match(/href="\/api\/files\/file-rest\/stream"/g)).toHaveLength(1);
  });

  it("does not join the active session attachment presentation onto an archived row", () => {
    useChatSessionStore.getState().reset();
    useChatSessionStore.getState().setSessionId("session-codex");
    useChatSessionStore.getState().appendEnvelopes([
      activeUserEnvelope("shared-message-id", [
        {
          type: "file",
          fileId: "file-active",
          name: "active-only.pdf",
          mimeType: "application/pdf",
          workspacePath: "uploads/active-only.pdf",
        },
      ]),
    ]);

    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(taskState([userMessage("shared-message-id", 1, "session-claude", "Archived message")])),
      ),
    );
    const html = root.innerHTML;

    expect(html).toContain("Archived message");
    expect(html).not.toContain("active-only.pdf");
  });

  it("keeps the running turn's pre-write link inert and opens its post-write link through the pending retry path", () => {
    useChatSessionStore.getState().setSessionId("session-codex");
    useChatSessionStore.getState().appendEnvelopes([{ ...activeUserEnvelope("ask", []), seq: 1 }]);
    const onFileClick = mock((_path: string, _options?: { sourceSessionId?: string; waitForReady?: boolean }) => {});
    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            assistantMessageAt("promise", 2, "session-codex", "`design.md`", 2),
            fileWrite("design-write", 2, "session-codex", "design.md", 3),
            assistantMessageAt("ready", 2, "session-codex", "`design.md`", 4),
          ]),
          {
            activeSessionStatus: "running",
            onFileClick,
            pendingFileOpen: { kind: "opening", path: "design.md" },
          },
        ),
      ),
    );

    expect(root.querySelectorAll('a[href$="/design.md"]')).toHaveLength(1);
    expect(root.querySelectorAll("code")).toHaveLength(2);
    const link = root.querySelector('a[aria-label="Opening design.md…"]');
    expect(link).not.toBeNull();
    act(() => (link as HTMLElement).click());
    expect(onFileClick).toHaveBeenCalledWith("design.md", {
      sourceSessionId: "session-codex",
      waitForReady: true,
    });
  });

  it("links every mention of a written file once its turn has finished, even one made before the write", () => {
    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            assistantMessageAt("promise", 2, "session-codex", "`design.md`", 2),
            fileWrite("design-write", 2, "session-codex", "design.md", 3),
            assistantMessageAt("ready", 2, "session-codex", "`design.md`", 4),
          ]),
          { onFileClick: () => {} },
        ),
      ),
    );

    expect(root.querySelectorAll('a[href$="/design.md"]')).toHaveLength(2);
  });

  it("keeps a finished reply's file link clickable when the loaded page starts at a later rewrite", () => {
    // History loads newest page first: the first write of index.html is on an
    // earlier page, so the first write this page holds is a rewrite after the reply.
    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            assistantMessageAt("summary", 2, "session-codex", "Files: `site/index.html`", 6),
            fileWrite("rewrite", 2, "session-codex", "site/index.html", 7),
          ]),
          { onFileClick: () => {} },
        ),
      ),
    );

    expect(root.querySelector('a[href$="/site/index.html"]')).not.toBeNull();
  });

  it("keeps a finished reply's file link clickable while the next message waits in the queue", () => {
    useChatSessionStore.getState().setSessionId("session-codex");
    useChatSessionStore.getState().appendEnvelopes([
      { ...activeUserEnvelope("first-ask", []), seq: 1 },
      { ...activeUserEnvelope("next-ask", []), seq: 3 },
    ]);
    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            { ...userMessage("first-ask", 2, "session-codex", "Write the script"), seq: 1 },
            assistantMessageAt("files", 2, "session-codex", "Files: [script.md](script.md).", 2),
            { ...userMessage("next-ask", 2, "session-codex", "Now critique it"), seq: 3 },
          ]),
          { activeSessionStatus: "queued", onFileClick: () => {} },
        ),
      ),
    );

    expect(root.querySelector('a[href*="/sessions/session-codex/files/script.md"]')).not.toBeNull();
  });

  it("keeps an archived file link owned by its source session", () => {
    const onFileClick = mock((_path: string, _options?: { sourceSessionId?: string; waitForReady?: boolean }) => {});
    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            fileWrite("archived-write", 1, "session-claude", "notes.md", 3),
            assistantMessageAt("archived-ready", 1, "session-claude", "`notes.md`", 4),
          ]),
          { onFileClick },
        ),
      ),
    );

    const link = root.querySelector('a[href*="/sessions/session-claude/files/notes.md"]');
    expect(link).not.toBeNull();
    act(() => (link as HTMLElement).click());
    expect(onFileClick).toHaveBeenCalledWith("notes.md", {
      sourceSessionId: "session-claude",
      waitForReady: true,
    });
  });

  it("keeps an archived generated-image preview owned by its source session", () => {
    const html = renderTimeline(
      taskState([
        fileWrite("archived-image", 1, "session-claude", "images/hero.png", 3),
        assistantMessageAt("archived-image-reply", 1, "session-claude", "`images/hero.png`", 4),
      ]),
      { onFileClick: () => undefined },
    );

    expect(html).toContain('aria-label="Open hero.png full screen"');
    expect(html).toContain("/sessions/session-claude/files/images/hero.png");
  });

  it("keeps a completed active image tool result visible on the durable assistant row", () => {
    useChatSessionStore.getState().setSessionId("session-codex");
    useChatSessionStore.getState().appendEnvelopes(activeImageResultEnvelopes());

    const root = installDom();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(
          taskState([
            userMessage("active-image-request", 2, "session-codex", "Generate a hero"),
            assistantMessageAt("active-image-reply", 2, "session-codex", "Done: `src/assets/generated-hero.png`", 4),
          ]),
          { onFileClick: () => undefined },
        ),
      ),
    );
    const html = root.innerHTML;

    expect(html).toContain("/sessions/session-codex/files/src/assets/generated-hero.png");
    expect(html).toContain("google/gemini-3.1-flash-image");
  });
});

function olderHistoryState(overrides: Partial<TaskConversationTaskState>): TaskConversationTaskState {
  return {
    ...taskState([assistantMessage("reply-1", 2, "session-codex", "Latest reply")]),
    nextCursor: "earlier-page",
    hasMore: true,
    ...overrides,
  };
}

interface ControlledIntersectionObserver {
  options: IntersectionObserverInit | undefined;
  connected: boolean;
  fire: (isIntersecting: boolean) => void;
}

function installIntersectionObservers(): ControlledIntersectionObserver[] & { restore: () => void } {
  const globals = globalThis as unknown as { IntersectionObserver?: unknown };
  const original = globals.IntersectionObserver;
  const observers = [] as unknown as ControlledIntersectionObserver[] & { restore: () => void };
  globals.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      const watcher: ControlledIntersectionObserver = {
        options,
        connected: true,
        fire: (isIntersecting) => {
          if (!watcher.connected) return;
          act(() =>
            callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
          );
        },
      };
      observers.push(watcher);
      this.disconnect = () => {
        watcher.connected = false;
      };
    }
    observe() {}
    disconnect() {}
  };
  observers.restore = () => {
    globals.IntersectionObserver = original;
  };
  return observers;
}

function renderTimeline(state: TaskConversationTaskState | null, extraProps: Record<string, unknown> = {}): string {
  return renderToString(timelineNode(state, extraProps));
}

function timelineNode(
  state: TaskConversationTaskState | null,
  extraProps: Record<string, unknown> = {},
): ReturnType<typeof createElement> {
  return createElement(
    MemoryRouter,
    null,
    createElement(
      TooltipProvider,
      null,
      createElement(TaskConversationTimeline, {
        state,
        currentUser: null,
        fallbackModel: "gpt-5.5",
        activeSessionStatus: "idle",
        canEditTask: true,
        taskId: "task-1",
        onLoadEarlier: async () => {},
        onRetry: () => {},
        onResetMessage: async () => {},
        scrollerRef: { current: null },
        ...extraProps,
      }),
    ),
  );
}

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    HTMLButtonElement: typeof HTMLButtonElement;
    Element: typeof Element;
    Node: typeof Node;
    DOMParser: typeof DOMParser;
    getComputedStyle: typeof getComputedStyle;
    navigator: Navigator;
    requestAnimationFrame: typeof requestAnimationFrame;
    cancelAnimationFrame: typeof cancelAnimationFrame;
    IS_REACT_ACT_ENVIRONMENT: boolean;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  globals.DOMParser = window.DOMParser as unknown as typeof DOMParser;
  globals.getComputedStyle = (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle;
  globals.navigator = window.navigator as unknown as Navigator;
  globals.requestAnimationFrame = (callback) => setTimeout(callback, 0) as unknown as number;
  globals.cancelAnimationFrame = (id) => clearTimeout(id);
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing test root");
  return root as unknown as HTMLElement;
}

function activeUserEnvelope(
  id: string,
  attachments: NonNullable<Extract<AgentEventEnvelope["content"], { type: "message" }>["attachments"]>,
): AgentEventEnvelope {
  return {
    id,
    sessionId: "session-codex",
    seq: 1,
    ts: "2026-07-27T12:00:00.000Z",
    content: {
      type: "message",
      role: "user",
      text: "Use these files",
      attachments,
    },
  };
}

/**
 * Counts markdown parses of the given rows' texts. Matching by text keeps a
 * view another test file left mounted, which parses live envelopes, out of the count.
 */
function countMarkdownParses(...rowTexts: string[]): { readonly count: number; restore: () => void } {
  const BaseParser = globalThis.DOMParser;
  const counter = {
    count: 0,
    restore: () => {
      globalThis.DOMParser = BaseParser;
    },
  };
  globalThis.DOMParser = class extends BaseParser {
    override parseFromString(source: string, type: DOMParserSupportedType): Document {
      if (rowTexts.some((text) => source.includes(text))) counter.count += 1;
      return super.parseFromString(source, type);
    }
  } as typeof DOMParser;
  return counter;
}

function liveAssistantEnvelope(id: string, seq: number, text: string): AgentEventEnvelope {
  return {
    id,
    sessionId: "session-codex",
    seq,
    ts: "2026-07-27T12:00:05.000Z",
    content: { type: "message", role: "assistant", text },
  };
}

function activeImageResultEnvelopes(): AgentEventEnvelope[] {
  return [
    {
      ...activeUserEnvelope("active-image-request", []),
      content: {
        type: "message",
        role: "user",
        text: "Generate a hero",
      },
    },
    {
      id: "active-image-tool",
      sessionId: "session-codex",
      seq: 2,
      role: "assistant",
      messageType: "tool_use",
      content: {
        type: "tool_use",
        toolName: "mcp__imagegen__generate_image",
        toolUseId: "image-tool-use",
        input: {},
      },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:00:01.000Z",
    },
    {
      id: "active-image-result",
      sessionId: "session-codex",
      seq: 3,
      role: "tool",
      messageType: "tool_result",
      content: {
        type: "tool_result",
        toolUseId: "image-tool-use",
        output: {
          content: [],
          structured_content: {
            url: "src/assets/generated-hero.png",
            path: "src/assets/generated-hero.png",
            image_id: "img-hero",
            model: "google/gemini-3.1-flash-image",
          },
        },
        isError: false,
      },
      parentId: "active-image-tool",
      subagentId: null,
      createdAt: "2026-07-27T12:00:02.000Z",
    },
    {
      id: "active-image-reply",
      sessionId: "session-codex",
      seq: 4,
      role: "assistant",
      messageType: "message",
      content: {
        type: "message",
        role: "assistant",
        text: "Done: `src/assets/generated-hero.png`",
        model: "gpt-5.5",
      },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:00:03.000Z",
    },
  ];
}

function taskState(items: readonly TaskConversationItem[]): TaskConversationTaskState {
  return {
    principalKey: "user-1:team-1",
    accessGeneration: 1,
    items,
    nextCursor: null,
    hasMore: false,
    loadState: "ready",
    error: null,
    pageLoading: false,
    pageError: null,
    accessDenied: false,
    stateGeneration: 1,
    latestRequestGeneration: 1,
    pageRequestGeneration: 1,
    recoveryRequestGeneration: 0,
    adoptionGeneration: 1,
    activeSessionId: "session-codex",
    activeEpochIndex: 2,
    scrollTop: 0,
    followsTail: true,
  };
}

function userMessage(
  id: string,
  epochIndex: number,
  sourceSessionId: string,
  text: string,
  author?: { id: string; name: string; avatarUrl: string | null },
): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq: 1,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "message",
    sourceSessionId,
    role: "user",
    text,
    model: null,
    ...(author ? { author } : {}),
  };
}

/**
 * The settlement notice explains a turn that recovery settled instead of the
 * provider. These pin that it lands on the exact reply it is bound to and
 * nowhere else, and that it never turns the reply above it into an error.
 */
describe("runningTailToolGroupId", () => {
  const group = (id: string, sessionId: string): TaskConversationItem => ({
    id,
    epochIndex: 2,
    seq: 4,
    createdAt: "2026-07-27T12:01:00.000Z",
    type: "tool_group",
    sessionId,
    fromSeq: 4,
    toSeq: 5,
    toolNames: ["Read"],
    callCount: 1,
    thinkingCount: 0,
    subagentCount: 0,
    previews: [],
    contentTruncated: true,
  });
  const items = [
    group("archived-group", "session-claude"),
    userMessage("prompt", 2, "session-codex", "Go"),
    group("older-group", "session-codex"),
    assistantMessage("reply", 2, "session-codex", "Halfway"),
    group("tail-group", "session-codex"),
  ];

  it("is the active session's newest group while that session runs", () => {
    expect(runningTailToolGroupId(items, "session-codex", "running")).toBe("tail-group");
  });

  it("is none once the session settled or its status is unknown", () => {
    expect(runningTailToolGroupId(items, "session-codex", "interrupted")).toBeNull();
    expect(runningTailToolGroupId(items, "session-codex", "idle")).toBeNull();
    expect(runningTailToolGroupId(items, "session-codex", null)).toBeNull();
  });

  it("is none when a newer prompt started a turn after the last group", () => {
    const nextTurn = [...items, userMessage("next-prompt", 2, "session-codex", "Again")];
    expect(runningTailToolGroupId(nextTurn, "session-codex", "running")).toBeNull();
  });
});

describe("TaskConversationTimeline settlement notice", () => {
  const failedSettlement = {
    state: "settlement_failed",
    supportId: "0123456789abcdef",
    primary: { phase: "host_context_apply", reason: "host_apply_failed" },
    secondary: { action: "provider_replay_refused", count: 2 },
  } as const;

  it("attaches the notice to the reply it is bound to, leaving identical replies alone", () => {
    const settled = {
      ...assistantMessageAt("settled-reply", 2, "session-codex", "Here is the layout.", 2),
      settlement: failedSettlement,
    } as TaskConversationItem;
    const html = renderTimeline(
      taskState([
        userMessage("first-prompt", 2, "session-codex", "Test"),
        settled,
        userMessage("second-prompt", 2, "session-codex", "Test"),
        assistantMessageAt("plain-reply", 2, "session-codex", "Here is the layout.", 4),
      ]),
    );

    const { document } = parseHTML(`<body>${html}</body>`);
    const notices = document.querySelectorAll("[data-testid='settlement-notice']");
    expect(notices.length).toBe(1);
    expect(notices[0]?.getAttribute("data-settlement-state")).toBe("settlement_failed");
    const owner = notices[0]?.closest("[data-conversation-item-id]");
    expect(owner?.getAttribute("data-conversation-item-id")).toBe("settled-reply");
  });

  it("shows the cause and the support id behind Details, and the refusal as a safety action", () => {
    const html = renderTimeline(
      taskState([
        {
          ...assistantMessageAt("settled-reply", 2, "session-codex", "Here is the layout.", 2),
          settlement: failedSettlement,
        } as TaskConversationItem,
      ]),
    );

    expect(html).toContain("We couldn&#x27;t confirm this turn finished saving");
    expect(html).toContain("0123456789abcdef");
    expect(html).toContain("Stopped while saving this chat&#x27;s context back");
    expect(html).toContain("stopped this turn from being run again");
    expect(html).not.toContain("host_apply_failed");
    expect(html).not.toContain("provider_replay_refused");
  });

  it("announces politely rather than as an alert, so the reply above still reads as a result", () => {
    const html = renderTimeline(
      taskState([
        {
          ...assistantMessageAt("settled-reply", 2, "session-codex", "Here is the layout.", 2),
          settlement: failedSettlement,
        } as TaskConversationItem,
      ]),
    );

    const { document } = parseHTML(`<body>${html}</body>`);
    const notice = document.querySelector("[data-testid='settlement-notice']");
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.getAttribute("aria-live")).toBe("polite");
    expect(html).toContain("Here is the layout.");
    expect(document.querySelectorAll("[data-testid='agent-error-card']").length).toBe(0);
  });

  it("renders nothing extra for an ordinary reply", () => {
    const html = renderTimeline(
      taskState([assistantMessageAt("plain-reply", 2, "session-codex", "Here is the layout.", 2)]),
    );
    expect(html).not.toContain("settlement-notice");
  });
});

describe("TaskConversationTimeline provider errors", () => {
  it("shows the folder-limit guidance after reload instead of a bare failure", () => {
    const capMessage =
      'This generation could not start: your project has more than 5,000 folders. Add folders you don\'t need (like generated/ or tmp/) to "ignore" in somic.runtime.json. Send a new message once that is fixed.';
    const html = renderTimeline(
      taskState([
        {
          id: "restore-error",
          epochIndex: 2,
          seq: 2,
          createdAt: "2026-07-27T12:00:02.000Z",
          type: "error",
          message: capMessage,
          recoverable: false,
          causeCode: "workspace_restore_failed",
        },
      ]),
    );

    const { document } = parseHTML(`<body>${html}</body>`);
    const row = document.querySelector('[data-testid="provider-error-message"]');
    expect(row?.textContent).toContain("Studio could not get this chat ready");
    expect(row?.textContent).toContain('to "ignore" in somic.runtime.json');
    expect(row?.querySelector("a")).toBeNull();
  });

  it("explains a proxy that rejected its token instead of showing the raw 401", () => {
    const html = renderTimeline(
      taskState([
        {
          id: "proxy-error",
          epochIndex: 2,
          seq: 2,
          createdAt: "2026-07-27T12:00:02.000Z",
          type: "error",
          message: "The generation failed.",
          recoverable: false,
          causeCode: "custom_proxy_auth_rejected",
        },
      ]),
    );

    const { document } = parseHTML(`<body>${html}</body>`);
    const row = document.querySelector('[data-testid="provider-error-message"]');
    expect(row?.textContent).toContain("Your proxy rejected its token");
    expect(row?.textContent).not.toContain("OpenAI");
    expect(row?.querySelector('a[href="/settings/models#ai-accounts"]')?.textContent).toBe("Manage in Models settings");
  });

  it("renders the same provider attribution and verbatim message after reload", () => {
    const html = renderTimeline(
      taskState([
        {
          id: "provider-error",
          epochIndex: 2,
          seq: 2,
          createdAt: "2026-07-27T12:00:02.000Z",
          type: "error",
          message: "Selected model is at capacity. Please try a different model.",
          recoverable: false,
          provider: "codex",
          causeCode: null,
        },
      ]),
    );

    const { document } = parseHTML(`<body>${html}</body>`);
    expect(document.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
    expect(document.querySelector('[data-testid="provider-error-message"]')?.textContent).toContain("OpenAI");
    expect(html).toContain("Selected model is at capacity. Please try a different model.");
    expect(html).not.toContain("Details");
    expect(html).not.toContain("agent-error-card");
  });

  it("keeps a provider error visible after a later assistant reply is durable", () => {
    const html = renderTimeline(
      taskState([
        {
          id: "provider-error",
          epochIndex: 2,
          seq: 2,
          createdAt: "2026-07-27T12:00:02.000Z",
          type: "error",
          message: "The provider timed out. Please retry.",
          recoverable: true,
          provider: "cursor",
          causeCode: null,
        },
        assistantMessageAt("reply", 2, "session-codex", "Recovered", 3),
      ]),
    );

    expect(html).toContain("provider-error-message");
    expect(html).toContain("The provider timed out. Please retry.");
    expect(html).toContain("Recovered");
  });
});

function assistantMessage(id: string, epochIndex: number, sourceSessionId: string, text: string): TaskConversationItem {
  return assistantMessageAt(id, epochIndex, sourceSessionId, text, 2);
}

function instantRead(id: string, epochIndex: number, sourceSessionId: string, text: string): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq: 2,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "instant_read",
    sourceSessionId,
    text,
  };
}

function assistantMessageAt(
  id: string,
  epochIndex: number,
  sourceSessionId: string,
  text: string,
  seq: number,
): TaskConversationItem {
  return {
    ...userMessage(id, epochIndex, sourceSessionId, text),
    role: "assistant",
    seq,
    model: "gpt-5.5",
  };
}

function fileWrite(
  id: string,
  epochIndex: number,
  sourceSessionId: string,
  path: string,
  seq: number,
): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "file",
    sourceSessionId,
    path,
    size: 42,
    mimeType: "text/markdown",
    deletedAt: null,
  };
}

function question(id: string, epochIndex: number, sourceSessionId: string): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq: 3,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "question",
    sourceSessionId,
    questionId: `${id}-id`,
    header: "Choice",
    question: "Pick one",
    options: [{ id: "one", label: "One", description: "First", preview: null }],
    multiSelect: false,
    allowFreeText: false,
    status: "pending",
    selectedOptionIds: [],
    freeText: null,
  };
}

function planCard(
  id: string,
  epochIndex: number,
  planItemId: string,
  subject: string | null,
  action: "create" | "update" | "delete" = "create",
): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq: 4,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "plan_card",
    action,
    planItemId,
    subject,
    activeForm: subject,
    status: action === "delete" ? "deleted" : "pending",
  };
}
