import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ComponentProps, createElement, createRef, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import * as v from "valibot";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { snakeToCamel } from "../../../api/case";
import {
  type AgentExecutionReceipt,
  type TaskConversationItem,
  TaskConversationPageSchema,
} from "../../../api/task-conversation";
import { projectTaskConversationPresentation } from "../../../hooks/use-task-conversation";
import {
  type AgentSessionDisplayState,
  resolveAgentSessionDisplayState,
} from "../../../lib/agent-session-display-state";
import { buildTurnWorkPreviews } from "../../../lib/turn-work-preview";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import {
  createTaskConversationStore,
  type TaskConversationTaskState,
  useTaskConversationStore,
} from "../../../stores/task-conversation-store";
import { makeStorage } from "../../../test-utils/storage-polyfill";
import * as uiComponents from "../../ui";
import { TooltipProvider } from "../../ui";

(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage();

function MockConfirmDialog(): null {
  return null;
}

const mockedUi = { ...uiComponents, ConfirmDialog: MockConfirmDialog };
mock.module("@/assets/provider-logos/claude-code.svg", () => ({ default: "claude-code.svg" }));
mock.module("@/assets/provider-logos/codex.svg", () => ({ default: "codex.svg" }));
mock.module("@/assets/provider-logos/opencode.svg", () => ({ default: "opencode.svg" }));
mock.module("@/components/ui", () => mockedUi);
mock.module("../../ui", () => mockedUi);
mock.module("../../push/TaskPushPrompt", () => ({
  TaskPushPrompt: () => null,
}));
mock.module("sonner", () => ({ toast: { success: mock(() => undefined), error: mock(() => undefined) } }));

const { ChatConversationPanel } = await import("../ChatConversationPanel");
const { useChatSearch } = await import("../use-chat-search");
type ChatSearchController = import("../use-chat-search").ChatSearchController;
type ConversationRowScroller = import("../use-conversation-virtualizer").ConversationRowScroller;

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIRST_PROMPT = "Create a first-turn pricing page";
const AGENT_MESSAGE = "Got it — I’m reading the brief and starting the first pass.";
const RECEIPT: AgentExecutionReceipt = {
  requestedProvider: "codex",
  requestedModel: "gpt-5.6-terra",
  effectiveProvider: "cursor",
  effectiveModel: "cursor/gpt-5.6-terra-high",
  reasoningEffort: "high",
  reason: "cursor",
  studioMediaFunding: "studio",
  hostObservedImageGen: { model: "openai/gpt-5-image", funding: "studio" },
};

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useChatSessionStore.getState().reset();
});

describe("ChatConversationPanel first-prompt ownership", () => {
  it("swaps the entire studio transcript subtree for native mode", () => {
    const envelopes = [userEnvelope(), instantReadEnvelope(), runningEnvelope()];
    const container = renderPanel({
      items: [durableReceiptUser()],
      envelopes,
      workPreviews: [],
      durableEnvelopeIds: new Set(["active-user"]),
      displayState: runningDisplayState(),
      viewMode: "native",
    });

    expect(container.querySelector('[data-testid="native-session-view"]')?.textContent).toContain(
      "# current agent session",
    );
    expect(container.querySelector('[data-testid="task-conversation-timeline"]')).toBeNull();
    expect(container.querySelector('[aria-label="Chat conversation"]')?.classList).not.toContain("chat-scroll-fade");
  });

  it("lets the live replay show the sole user prompt alongside the agent acknowledgement", () => {
    const envelopes = [userEnvelope(), instantReadEnvelope(), thinkingEnvelope(), runningEnvelope()];
    const workPreviews = buildTurnWorkPreviews(envelopes, { resolvedCurrentStatus: "running" });
    const container = renderPanel({
      items: [],
      envelopes,
      workPreviews,
      durableEnvelopeIds: new Set(),
      displayState: runningDisplayState(),
      activeOverlaysOnly: false,
    });

    expect(container.textContent?.match(new RegExp(FIRST_PROMPT, "g"))).toHaveLength(1);
    expect(container.querySelectorAll('[aria-label="Your avatar"]')).toHaveLength(1);
    expect(container.querySelector('[aria-label="Chat conversation"]')?.classList).not.toContain("chat-scroll-fade");
    expect(container.textContent).not.toContain("Requested");
    expect(container.textContent).not.toContain("cursor/gpt-5.6-terra-high");
    expect(container.textContent).not.toContain("Routed through Cursor");
    expect(container.textContent).not.toContain("Studio-funded when used");
    expect(container.textContent?.match(new RegExp(AGENT_MESSAGE, "g"))).toHaveLength(1);
    expect(container.querySelector('[data-testid="instant-read-message"]')?.textContent).toBe(AGENT_MESSAGE);
    expect(container.querySelectorAll('[data-work-preview-id="work-preview:active-user"]')).toHaveLength(1);
  });

  it("keeps Instant Read visible on the first prompt before Work Preview exists", () => {
    const envelopes = [userEnvelope(), instantReadEnvelope(), runningEnvelope()];
    const container = renderPanel({
      items: [durableReceiptUser()],
      envelopes,
      workPreviews: [],
      durableEnvelopeIds: new Set(["active-user"]),
      displayState: runningDisplayState(),
      activeOverlaysOnly: true,
    });

    expect(container.textContent?.match(new RegExp(FIRST_PROMPT, "g"))).toHaveLength(1);
    expect(container.textContent?.match(new RegExp(AGENT_MESSAGE, "g"))).toHaveLength(1);
    expect(container.querySelector('[data-testid="instant-read-message"]')?.textContent).toBe(AGENT_MESSAGE);
    expect(container.textContent).not.toContain("Requested");
    expect(container.textContent).not.toContain("cursor/gpt-5.6-terra-high");
    expect(container.textContent).not.toContain("Routed through Cursor");
    expect(container.textContent).not.toContain("Studio-funded when used");
  });
});

// Live defect 2026-11-30: a cloud runner turn refused for the runner terms showed
// only "Failed". History dropped the lifecycle's error code, and the live view
// skips every row history holds, so neither view drew the provider-auth card.
describe("ChatConversationPanel provider-auth refusal from history", () => {
  /** The worker's /conversation page as the browser receives it (snake_case, then the real parse). */
  function refusedPage() {
    return v.parse(
      TaskConversationPageSchema,
      snakeToCamel({
        items: [
          {
            id: "active-user",
            epoch_index: 1,
            seq: 1,
            created_at: "2026-07-27T12:00:00.000Z",
            type: "message",
            source_session_id: "session-cursor",
            role: "user",
            text: FIRST_PROMPT,
            model: null,
          },
          {
            id: "refused-error",
            epoch_index: 1,
            seq: 2,
            created_at: "2026-07-27T12:00:01.000Z",
            type: "error",
            message: "The agent turn failed. Please retry.",
            recoverable: true,
            cause_code: null,
          },
          {
            id: "refused-lifecycle",
            epoch_index: 1,
            seq: 3,
            created_at: "2026-07-27T12:00:01.500Z",
            type: "lifecycle",
            status: "error",
            provider_auth_failure: {
              error_code: "risk_ack_required",
              provider: "claude",
              account_id: "81000000-0000-4000-8000-000000000008",
              session_id: "session-cursor",
              parent_id: "active-user",
            },
          },
        ],
        next_cursor: null,
        has_more: false,
      }),
    );
  }

  /** The same rows as the live session stream delivers them. */
  function refusedEnvelopes(): AgentEventEnvelope[] {
    return [
      userEnvelope(),
      {
        id: "refused-error",
        sessionId: "session-cursor",
        seq: 2,
        role: "system",
        messageType: "error",
        content: { type: "error", message: "Review and accept the latest account terms.", recoverable: true },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T12:00:01.000Z",
      },
      {
        id: "refused-lifecycle",
        sessionId: "session-cursor",
        seq: 3,
        role: "system",
        messageType: "lifecycle",
        content: {
          type: "lifecycle",
          status: "error",
          errorCode: "risk_ack_required",
          provider: "claude",
          accountId: "81000000-0000-4000-8000-000000000008",
        },
        parentId: "active-user",
        subagentId: null,
        createdAt: "2026-07-27T12:00:01.500Z",
      },
    ];
  }

  function renderRefusal(state: TaskConversationTaskState, envelopes: readonly AgentEventEnvelope[]): HTMLElement {
    // A settled chat after a reload: history is seeded through seq 3, so the replay window is durable.
    const presentation = projectTaskConversationPresentation(state, envelopes, "error", [], {
      liveFromSeq: 3,
      streamFailed: false,
      replayPending: false,
    });
    expect(presentation.hasActiveWorkPreview).toBe(false);
    expect(presentation.durableConversationEnvelopeIds.has("refused-lifecycle")).toBe(true);
    return renderPanel({
      items: presentation.visibleTaskConversation?.items ?? [],
      envelopes,
      workPreviews: presentation.workPreviews,
      durableEnvelopeIds: presentation.durableConversationEnvelopeIds,
      displayState: resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "error",
        initialStatus: null,
      }),
      // The page's own rule (AgentV2Page): without a Work Preview the live view draws only overlays.
      activeOverlaysOnly: !presentation.hasActiveWorkPreview,
    });
  }

  function expectOneTermsCard(container: HTMLElement): void {
    const text = container.textContent ?? "";
    expect(text.match(/needs updated terms/g)).toHaveLength(1);
    expect(text.match(/Manage in Models settings/g)).toHaveLength(1);
    expect(container.querySelector('a[href="/settings/models#ai-accounts"]')?.textContent).toBe(
      "Manage in Models settings",
    );
    expect(text).not.toContain("The agent turn failed");
    expect(text).not.toContain("Review and accept the latest account terms.");
  }

  it("draws the terms card once from the /conversation rows, with no contradicting error", () => {
    expectOneTermsCard(renderRefusal(taskState(refusedPage().items), refusedEnvelopes()));
  });

  // The real page: history loads into the store, then the session replay merges
  // into it and replaces each row of the same id with its live projection. The
  // replayed lifecycle row must keep the card's fields (live check on :5899).
  it("keeps the card after the session replay merges over the loaded history", async () => {
    const access = { principalKey: "user-1:team-1", generation: 1 };
    const store = createTaskConversationStore({ fetchPage: async () => refusedPage() });
    store.getState().activateTask("task-1", access);
    await store.getState().loadLatest("task-1", access);
    store.getState().mergeLiveEnvelopes("task-1", access, refusedEnvelopes());
    const merged = store.getState().tasks["task-1"];
    if (!merged) throw new Error("expected the task in the store");
    const lifecycle = merged.items.find((item) => item.id === "refused-lifecycle");
    expect(lifecycle).toMatchObject({
      type: "lifecycle",
      providerAuthFailure: {
        errorCode: "risk_ack_required",
        provider: "claude",
        // The replayed row keeps the refused account, so the owner's card still names it.
        accountId: "81000000-0000-4000-8000-000000000008",
        parentId: "active-user",
      },
    });
    expectOneTermsCard(renderRefusal(merged, refusedEnvelopes()));
  });
});

interface PanelInput {
  items: readonly TaskConversationItem[];
  envelopes: readonly AgentEventEnvelope[];
  workPreviews: ReturnType<typeof buildTurnWorkPreviews>;
  durableEnvelopeIds: ReadonlySet<string>;
  displayState: AgentSessionDisplayState;
  activeOverlaysOnly?: boolean;
  viewMode?: "studio" | "native";
}

describe("ChatConversationPanel in-chat search across both views", () => {
  // Value: protects a reply that just finished — while the live view owns the
  // turn, the timeline leaves that reply to it, and search must still count it
  // (from the store the live SSE path settled it into) and mark it where it is
  // drawn; a sub-agent's message folded into the Work Preview card is drawn
  // nowhere and must not be counted; stepping walks from the live view up into
  // the timeline.
  it("counts and marks what either view draws, after a reply settles, without a reload", async () => {
    const reply = replyEnvelope("The pricing table now sits under the testimonials.");
    const subAgentNote = subAgentEnvelope("Sub-agent: compared testimonials layouts on three sites.");
    const envelopes = [userEnvelope(), thinkingEnvelope(), subAgentNote, reply, completedEnvelope()];
    // The live SSE path: envelopes merge into the task's store items.
    const store = useTaskConversationStore.getState();
    store.resetAll();
    store.activateTask("task-1", SEARCH_ACCESS);
    store.mergeLiveEnvelopes("task-1", SEARCH_ACCESS, envelopes);
    const merged = useTaskConversationStore.getState().tasks["task-1"];
    if (!merged) throw new Error("expected the task in the store");
    // An earlier turn the history page loaded: the timeline draws it.
    const history: TaskConversationItem = {
      id: "history-note",
      epochIndex: 0,
      seq: 1,
      createdAt: "2026-07-26T12:00:00.000Z",
      type: "message",
      sourceSessionId: "session-earlier",
      role: "assistant",
      text: "Earlier: the testimonials sit above the footer.",
      model: null,
    };
    const conversation = { ...merged, items: [history, ...merged.items] };
    expect(conversation.items.some((item) => item.id === reply.id)).toBe(true);

    // The page's own split, through the function the page uses.
    const presentation = projectTaskConversationPresentation(conversation, envelopes, "completed", [], {
      liveFromSeq: 0,
      streamFailed: false,
      replayPending: false,
    });
    expect(presentation.hasActiveWorkPreview).toBe(true);
    const timelineItems = presentation.visibleTaskConversation?.items ?? [];
    expect(timelineItems.map((item) => item.id)).toEqual(["history-note"]);

    const search = renderSearchPanel(
      {
        items: timelineItems,
        envelopes,
        workPreviews: presentation.workPreviews,
        durableEnvelopeIds: presentation.durableConversationEnvelopeIds,
        displayState: runningDisplayState(),
        activeOverlaysOnly: false,
      },
      presentation.searchItems,
    );
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("testimonials"));
    await settleFrames();

    expect(search.current?.total).toBe(2);
    expect(activeSearchMark()).toEqual({ row: reply.id, text: "testimonials" });
    expect(searchHighlights.get("chat-search-match")?.ranges).toHaveLength(2);

    act(() => search.current?.step(1));
    await settleFrames();
    expect(activeSearchMark()).toEqual({ row: "history-note", text: "testimonials" });
  });
});

async function settleFrames(): Promise<void> {
  for (let frame = 0; frame < 8; frame += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function activeSearchMark(): { row: string | null; text: string } | null {
  const range = searchHighlights.get("chat-search-active")?.ranges[0] as unknown as
    | { endContainer: Node; toString: () => string }
    | undefined;
  if (!range) return null;
  const row = range.endContainer.parentElement?.closest("[data-conversation-item-id]");
  return { row: row?.getAttribute("data-conversation-item-id") ?? null, text: range.toString() };
}

function subAgentEnvelope(text: string): AgentEventEnvelope {
  return {
    id: "active-subagent-note",
    sessionId: "session-cursor",
    seq: 4,
    role: "assistant",
    messageType: "message",
    content: { type: "message", role: "assistant", text },
    parentId: null,
    subagentId: "task-research-1",
    createdAt: "2026-07-27T12:00:02.500Z",
  };
}

const SEARCH_ACCESS = { principalKey: "user-1:team-1", generation: 1 };
const searchHighlights = new Map<string, { ranges: Range[] }>();

function renderSearchPanel(input: PanelInput, searchItems: readonly TaskConversationItem[]) {
  const rootElement = installDom();
  installSearchDom(rootElement);
  useChatSessionStore.getState().setSessionId("session-cursor");
  useChatSessionStore.getState().appendEnvelopes(input.envelopes);
  const controller: { current: ChatSearchController | null } = { current: null };
  function Harness() {
    const chatScrollRef = useRef<HTMLDivElement | null>(null);
    const chatContentRef = useRef<HTMLDivElement | null>(null);
    const rowScrollerRef = useRef<ConversationRowScroller | null>(null);
    const props = panelProps(input);
    const search = useChatSearch({
      taskId: "task-1",
      items: searchItems,
      hasEarlier: false,
      scrollerRef: chatScrollRef,
      contentRef: chatContentRef,
      rowScrollerRef,
      pauseFollowing: () => {},
      shortcutEnabled: false,
    });
    controller.current = search;
    return createElement(ChatConversationPanel, {
      ...props,
      chatScrollRef,
      chatContentRef,
      timelineProps: { ...props.timelineProps, rowScrollerRef },
      search,
    });
  }
  mountedRoot = createRoot(rootElement);
  act(() => {
    mountedRoot?.render(
      createElement(MemoryRouter, null, createElement(TooltipProvider, null, createElement(Harness))),
    );
  });
  return controller;
}

/** What the search needs beyond the panel's DOM: the highlight registry, ranges, and a visible scroller. */
function installSearchDom(root: HTMLElement): void {
  const doc = root.ownerDocument;
  const view = doc.defaultView as unknown as { MutationObserver: typeof MutationObserver };
  searchHighlights.clear();
  class FakeHighlight {
    ranges: Range[];
    constructor(...ranges: Range[]) {
      this.ranges = ranges;
    }
  }
  class FakeRange {
    private start: [Node, number] | null = null;
    private end: [Node, number] | null = null;
    setStart(node: Node, offset: number) {
      this.start = [node, offset];
    }
    setEnd(node: Node, offset: number) {
      this.end = [node, offset];
    }
    get startContainer() {
      return this.start?.[0];
    }
    get endContainer() {
      return this.end?.[0];
    }
    getBoundingClientRect() {
      return { top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 };
    }
    toString() {
      if (!this.start || !this.end) return "";
      const [startNode, startOffset] = this.start;
      const [endNode, endOffset] = this.end;
      if (startNode === endNode) return (startNode.textContent ?? "").slice(startOffset, endOffset);
      return (startNode.textContent ?? "").slice(startOffset) + (endNode.textContent ?? "").slice(0, endOffset);
    }
  }
  (doc as unknown as { createRange: () => FakeRange }).createRange = () => new FakeRange();
  Object.assign(globalThis, {
    CSS: { highlights: searchHighlights },
    Highlight: FakeHighlight,
    MutationObserver: view.MutationObserver,
  });
  const proto = (doc.defaultView as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement.prototype;
  Object.defineProperties(proto, {
    getClientRects: { configurable: true, value: () => [{}] },
    scrollIntoView: { configurable: true, value: () => undefined },
  });
}

function replyEnvelope(text: string): AgentEventEnvelope {
  return {
    id: "active-reply",
    sessionId: "session-cursor",
    seq: 5,
    role: "assistant",
    messageType: "message",
    content: { type: "message", role: "assistant", text },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T12:00:03.000Z",
  };
}

function completedEnvelope(): AgentEventEnvelope {
  return {
    id: "active-completed",
    sessionId: "session-cursor",
    seq: 6,
    role: "system",
    messageType: "lifecycle",
    content: { type: "lifecycle", status: "completed" },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T12:00:04.000Z",
  };
}

function renderPanel(input: PanelInput): HTMLElement {
  const rootElement = installDom();
  useChatSessionStore.getState().setSessionId("session-cursor");
  useChatSessionStore.getState().appendEnvelopes(input.envelopes);
  mountedRoot = createRoot(rootElement);
  act(() => {
    mountedRoot?.render(
      createElement(
        MemoryRouter,
        null,
        createElement(TooltipProvider, null, createElement(ChatConversationPanel, panelProps(input))),
      ),
    );
  });
  return rootElement;
}

function panelProps(input: PanelInput): ComponentProps<typeof ChatConversationPanel> {
  const currentUser = {
    id: "viewer-1",
    email: "roman@example.test",
    name: "Roman",
    avatarUrl: null,
  };
  return {
    viewMode: input.viewMode ?? "studio",
    chatScrollRef: createRef<HTMLDivElement>(),
    chatContentRef: createRef<HTMLDivElement>(),
    checkpoints: [],
    activeCheckpointId: null,
    onSelectCheckpoint: () => {},
    onScroll: () => {},
    onInteraction: () => {},
    recoveryFailure: null,
    timelineProps: {
      state: taskState(input.items),
      currentUser,
      fallbackModel: "gpt-5.5",
      activeSessionStatus: "running",
      canEditTask: true,
      taskId: "task-1",
      onLoadEarlier: async () => {},
      onRetry: () => {},
      hasVisibleSessionReplay: true,
      onResetMessage: async () => {},
    },
    activeChatProps: {
      displayState: input.displayState,
      currentUser,
      fallbackModel: "gpt-5.5",
      canEditTask: true,
      workPreviews: input.workPreviews,
      loading: false,
      taskId: "task-1",
      activeOverlaysOnly: input.activeOverlaysOnly ?? false,
      durableEnvelopeIds: input.durableEnvelopeIds,
      onResetMessage: async () => {},
    },
    showActiveChat: true,
    followsTail: true,
    pendingSemanticUpdates: 0,
    onBackToLive: () => {},
    pushPromptRunning: false,
    taskNotification: {
      taskId: "task-1",
      following: false,
      busy: false,
      mutate: async () => ({ applied: true, following: false }),
    },
    pushPromptInHeader: false,
    settlementNotices: new Map(),
    search: {
      open: false,
      query: "",
      matchedQuery: "",
      total: 0,
      activeIndex: -1,
      hasEarlier: false,
      inputRef: createRef<HTMLInputElement>(),
      openSearch: () => {},
      close: () => {},
      setQuery: () => {},
      step: () => {},
    },
    trialStartedNotice: null,
  };
}

function runningDisplayState(): AgentSessionDisplayState {
  return resolveAgentSessionDisplayState({
    fallbackStatus: null,
    sessionStatus: "running",
    initialStatus: null,
  });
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
    pageRequestGeneration: 0,
    recoveryRequestGeneration: 0,
    adoptionGeneration: 1,
    activeSessionId: "session-cursor",
    activeEpochIndex: 1,
    scrollTop: 0,
    followsTail: true,
  };
}

function durableReceiptUser(): TaskConversationItem {
  return {
    id: "active-user",
    epochIndex: 1,
    seq: 1,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "message",
    sourceSessionId: "session-cursor",
    role: "user",
    text: FIRST_PROMPT,
    model: null,
    author: { id: "viewer-1", name: "Roman", avatarUrl: null },
    receipt: RECEIPT,
  };
}

function userEnvelope(): AgentEventEnvelope {
  return {
    id: "active-user",
    sessionId: "session-cursor",
    seq: 1,
    role: "user",
    messageType: "message",
    content: { type: "message", role: "user", text: FIRST_PROMPT },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T12:00:00.000Z",
  };
}

function instantReadEnvelope(): AgentEventEnvelope {
  return {
    id: "active-instant-read",
    sessionId: "session-cursor",
    seq: 2,
    role: "system",
    messageType: "boot_note",
    content: {
      type: "boot_note",
      kind: "instant_read",
      text: AGENT_MESSAGE,
      turnId: "active-user",
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T12:00:00.500Z",
  };
}

function thinkingEnvelope(): AgentEventEnvelope {
  return {
    id: "active-thinking",
    sessionId: "session-cursor",
    seq: 3,
    role: "assistant",
    messageType: "thinking",
    content: { type: "thinking", text: "Planning the pricing page." },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T12:00:01.000Z",
  };
}

function runningEnvelope(): AgentEventEnvelope {
  return {
    id: "active-running",
    sessionId: "session-cursor",
    seq: 4,
    role: "system",
    messageType: "lifecycle",
    content: { type: "lifecycle", status: "running" },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T12:00:02.000Z",
  };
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
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing test root");
  return root as unknown as HTMLElement;
}
