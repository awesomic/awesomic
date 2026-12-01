import { afterEach } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type FakeTimers, installFakeTimers } from "../../test-utils/fake-timers";
import { useAgentSession } from "../AgentSessionProvider";
import { EVENT_STREAM_BACKGROUND_STALE_MS } from "../foreground-recovery";
import { __resetAllWatermarksForTest } from "../seq-watermark";

/** Longer than a tab flip: a return after this always resumes the stream. */
export const LONG_AWAY_MS = EVENT_STREAM_BACKGROUND_STALE_MS + 1;

type Listener = (event?: MessageEvent<string>) => void;

let mountedRoot: Root | null = null;
let fakeTimers: FakeTimers | null = null;
export const agentSessionTestState = { visibilityState: "visible" };

let originalVisibilityStateDescriptor: PropertyDescriptor | undefined;
const originalDateNow = Date.now;
const DOM_GLOBAL_KEYS = [
  "document",
  "window",
  "HTMLElement",
  "DocumentFragment",
  "Event",
  "MessageEvent",
  "EventSource",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originalDomGlobals = new Map(
  DOM_GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
);

export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  listeners = new Map<string, Listener[]>();
  closed = false;
  readyState = FakeEventSource.CONNECTING;

  constructor(
    readonly url: string,
    readonly init?: EventSourceInit,
  ) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event?: MessageEvent<string>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

export function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const ConstructibleDocumentFragment = function DocumentFragment(): DocumentFragment {
    return globalThis.document.createDocumentFragment();
  };
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    DocumentFragment: ConstructibleDocumentFragment,
    Event: window.Event,
    MessageEvent: window.MessageEvent,
    EventSource: FakeEventSource,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  originalVisibilityStateDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
  agentSessionTestState.visibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    get: () => agentSessionTestState.visibilityState,
    configurable: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  const root = createRoot(container);
  mountedRoot = root;
  return { root, container };
}

export interface TestEnvelope {
  id: string;
  sessionId: string;
  seq: number;
  role: "assistant";
  messageType: "message";
  content: { type: "message"; role: "assistant"; text: string };
  parentId: string | null;
  subagentId: string | null;
  createdAt: string;
}

export function messageEnvelope(seq: number): TestEnvelope {
  return {
    id: `msg-${seq}`,
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq,
    role: "assistant",
    messageType: "message",
    content: { type: "message", role: "assistant", text: `message ${seq}` },
    parentId: null,
    subagentId: null,
    createdAt: "2026-06-19T00:00:00.000Z",
  };
}

export function compactBoundaryEnvelope(seq: number, deferredRequestId?: string) {
  return {
    id: `boundary-${seq}`,
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq,
    role: "system" as const,
    messageType: "compact_boundary" as const,
    content: {
      type: "compact_boundary" as const,
      summary: `recap ${seq}`,
      compactedThroughSeq: seq - 2,
      ...(deferredRequestId
        ? { trigger: "deferred" as const, requestId: deferredRequestId }
        : { trigger: "manual" as const }),
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T08:00:00.000Z",
  };
}

export function lifecycleEnvelope(
  seq: number,
  status: "idle" | "running" | "compacting",
  sessionId = "00000000-0000-4000-8000-000000000001",
) {
  return {
    id: `lifecycle-${seq}`,
    sessionId,
    seq,
    role: "system" as const,
    messageType: "lifecycle" as const,
    content: {
      type: "lifecycle" as const,
      status,
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T08:00:00.000Z",
  };
}

export function deferredErrorEnvelope(seq: number, requestId: string) {
  return {
    id: `error-${seq}`,
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq,
    role: "system" as const,
    messageType: "error" as const,
    content: {
      type: "error" as const,
      message: "display-only prose",
      recoverable: true,
      code: "context_compaction_failed" as const,
      requestId,
      reason: "summary_timeout" as const,
      turnContinued: true,
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T08:00:00.000Z",
  };
}

export function bootNoteEnvelope(seq: number): Record<string, unknown> {
  return {
    id: `boot-${seq}`,
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq,
    role: "system",
    messageType: "boot_note",
    content: {
      kind: "instant_read",
      text: "A launch page — got it.",
      turnId: "turn-1",
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-26T00:00:00.000Z",
  };
}

export function LiveActivityProbe({ capture }: { capture: (getter: () => number) => void }): null {
  capture(useAgentSession().getLastLiveActivityAt);
  return null;
}

export function SessionStatusProbe({ capture }: { capture: (status: string | null) => void }): null {
  capture(useAgentSession().sessionStatus);
  return null;
}

export function ResumeFailureProbe({ capture }: { capture: (failure: string | null) => void }): null {
  capture(useAgentSession().resumeFailure);
  return null;
}

export function SessionStateProbe({
  capture,
}: {
  capture: (state: Pick<ReturnType<typeof useAgentSession>, "sessionStatus" | "liveStatusRevision">) => void;
}) {
  const { sessionStatus, liveStatusRevision } = useAgentSession();
  capture({ sessionStatus, liveStatusRevision });
  return null;
}
afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  __resetAllWatermarksForTest();
  fakeTimers?.restore();
  fakeTimers = null;
  Date.now = originalDateNow;
  FakeEventSource.instances = [];
  if (originalVisibilityStateDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityStateDescriptor);
  } else {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
  originalVisibilityStateDescriptor = undefined;
  agentSessionTestState.visibilityState = "visible";
  for (const key of DOM_GLOBAL_KEYS) {
    const descriptor = originalDomGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

export function enableFakeTimers(): FakeTimers {
  fakeTimers = installFakeTimers();
  return fakeTimers;
}

export async function advanceReconnect(timers: FakeTimers): Promise<void> {
  await act(async () => {
    timers.advanceBy(3_100);
    await Promise.resolve();
    await Promise.resolve();
  });
}
