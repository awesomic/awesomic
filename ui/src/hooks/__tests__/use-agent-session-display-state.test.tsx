import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope, AgentEventPayload, AgentSessionStatus } from "../../api/agent-session";
import { useChatSessionStore } from "../../stores/chat-session-store";

interface AgentSessionStub {
  sessionStatus: AgentSessionStatus | null;
  isReplayComplete: boolean;
  resumeFailure: { reason: string } | null;
  following?: boolean;
}

let agentSession: AgentSessionStub = {
  sessionStatus: null,
  isReplayComplete: false,
  resumeFailure: null,
};
mock.module(new URL("../../providers/AgentSessionProvider.tsx", import.meta.url).pathname, () => ({
  useAgentSession: () => agentSession,
}));

const completionSoundCalls: Array<{ status: AgentSessionStatus | null; canPlay: boolean }> = [];
mock.module(new URL("../use-completion-sound.ts", import.meta.url).pathname, () => ({
  useCompletionSound: (status: AgentSessionStatus | null, canPlay: boolean) => {
    completionSoundCalls.push({ status, canPlay });
  },
}));

const { useAgentSessionDisplayState } = await import("../use-agent-session-display-state");

type Owner = ReturnType<typeof useAgentSessionDisplayState>;

let latestOwner: Owner | null = null;
let mountedRoot: Root | null = null;

function HookProbe({
  fallbackStatus = null,
  initialStatus = null,
  allowReplayCompletionSound = false,
}: {
  fallbackStatus?: AgentSessionStatus | null;
  initialStatus?: AgentSessionStatus | null;
  allowReplayCompletionSound?: boolean;
}) {
  latestOwner = useAgentSessionDisplayState({ fallbackStatus, initialStatus, allowReplayCompletionSound });
  return null;
}

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  latestOwner = null;
  completionSoundCalls.length = 0;
  agentSession = { sessionStatus: null, isReplayComplete: false, resumeFailure: null };
  useChatSessionStore.getState().reset();
});

function render(props: Parameters<typeof HookProbe>[0] = {}): Owner {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  const root = createRoot(container);
  mountedRoot = root;
  act(() => root.render(<HookProbe {...props} />));
  if (!latestOwner) throw new Error("hook did not render");
  return latestOwner;
}

describe("useAgentSessionDisplayState", () => {
  test("projects the live session status when the stream is healthy", () => {
    agentSession = { sessionStatus: "running", isReplayComplete: true, resumeFailure: null };

    expect(render().base).toMatchObject({
      status: "running",
      label: "Working",
      isBusy: true,
      isAgentTurnBusy: true,
      isComposerDisabled: false,
    });
  });

  test("turns a terminal resume failure into the streamTerminated projection", () => {
    agentSession = { sessionStatus: "running", isReplayComplete: true, resumeFailure: { reason: "auth_expired" } };

    // The lifecycle status stays honest; only the derived busy/label/composer
    // signals reflect that no further envelope can arrive.
    expect(render().base).toMatchObject({
      status: "running",
      label: "Disconnected",
      isBusy: false,
      isAgentTurnBusy: false,
      isRunning: false,
      isSettled: true,
      isComposerDisabled: true,
    });
  });

  test("prefers a stale-confirmed terminal fallback over the live status", () => {
    agentSession = { sessionStatus: "running", isReplayComplete: true, resumeFailure: null };

    expect(render({ fallbackStatus: "error", initialStatus: "queued" }).base).toMatchObject({
      status: "error",
      label: "Failed",
      isBusy: false,
      isSettled: true,
    });
  });

  test("falls back to the REST seed status before any lifecycle envelope", () => {
    expect(render({ initialStatus: "queued" }).base.status).toBe("queued");
  });

  test("projects question and saved-answer overlays from the dispatched envelope store", () => {
    agentSession = { sessionStatus: "queued", isReplayComplete: true, resumeFailure: null };
    useChatSessionStore.getState().setSessionId("session-1");
    useChatSessionStore.getState().appendEnvelope(
      envelope(1, {
        type: "agent_question",
        questionId: "question-1",
        header: "Choose",
        question: "Which one?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
    );

    expect(render().base).toMatchObject({ label: "Needs your input", isBusy: false, needsUserInput: true });

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    useChatSessionStore.getState().appendEnvelope(
      envelope(2, {
        type: "agent_answer",
        questionId: "question-1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "Continue",
      }),
    );
    expect(render().base).toMatchObject({ label: "Waiting to resume", isBusy: true, needsUserInput: false });
  });

  test("withLocalCompacting overlays the local request without disturbing the base", () => {
    agentSession = { sessionStatus: "idle", isReplayComplete: true, resumeFailure: null };
    const owner = render({ initialStatus: "idle" });

    expect(owner.base.status).toBe("idle");
    expect(owner.withLocalCompacting(true)).toMatchObject({
      status: "compacting",
      label: "Compacting context",
      isBusy: true,
      isAgentTurnBusy: false,
      isComposerDisabled: true,
    });
    expect(owner.withLocalCompacting(false).status).toBe("idle");
  });

  test("withLocalCompacting keeps the terminated stream disconnected", () => {
    agentSession = { sessionStatus: "running", isReplayComplete: true, resumeFailure: { reason: "chat_ended" } };

    expect(render().withLocalCompacting(true)).toMatchObject({
      status: "compacting",
      label: "Disconnected",
      isBusy: false,
      isComposerDisabled: true,
    });
  });

  test("keys the completion chime off the same projected status as the badge", () => {
    agentSession = { sessionStatus: "idle", isReplayComplete: true, resumeFailure: null };
    render();

    expect(completionSoundCalls.at(-1)).toEqual({ status: "idle", canPlay: true });
  });

  test("lets a locally submitted session chime before replay completes", () => {
    agentSession = { sessionStatus: "idle", isReplayComplete: false, resumeFailure: null };
    render({ allowReplayCompletionSound: true });

    expect(completionSoundCalls.at(-1)).toEqual({ status: "idle", canPlay: true });

    completionSoundCalls.length = 0;
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    render({ allowReplayCompletionSound: false });

    expect(completionSoundCalls.at(-1)).toEqual({ status: "idle", canPlay: false });
  });

  test("leaves the chime to the chat when a view tab beside it follows the chat's stream", () => {
    agentSession = { sessionStatus: "idle", isReplayComplete: true, resumeFailure: null, following: true };
    render({ allowReplayCompletionSound: true });

    expect(latestOwner?.base.status).toBe("idle");
    expect(completionSoundCalls.at(-1)).toEqual({ status: "idle", canPlay: false });
  });
});

function envelope(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: `2026-10-10T10:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}
