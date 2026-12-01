// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope } from "../../api/agent-session";
import type { TaskNote } from "../../api/task-notes";

const postTaskNote = mock(async (_taskId: string, _body: string, _key: string): Promise<TaskNote> => {
  throw new Error("postTaskNote not mocked for this call");
});
const toastError = mock((_message: string) => undefined);
mock.module("../../api/task-notes", () => ({ postTaskNote }));
const realSonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...realSonner,
  toast: { ...realSonner.toast, error: toastError, success: mock(() => undefined) },
}));

const { useTaskNoteSend } = await import("../use-task-note-send");
const { useTaskConversationStore } = await import("../../stores/task-conversation-store");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACCESS = { principalKey: "user-daria:team-1", generation: 1 };
const AUTHOR = { id: "user-daria", name: "Daria Designer", avatarUrl: null };
const TASK = "task-1";

function liveNote(id: string, seq: number, text: string): AgentEventEnvelope {
  return {
    id,
    sessionId: "session-1",
    seq,
    role: "user",
    messageType: "message",
    content: { type: "message", role: "user", text },
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-23T01:05:00.000Z",
  };
}

let root: Root | null = null;
const latest: { send: ((text: string) => Promise<boolean>) | null } = { send: null };

function Probe({ sessionId }: { sessionId: string | null }) {
  latest.send = useTaskNoteSend({ taskId: TASK, access: ACCESS, sessionId, author: AUTHOR });
  return null;
}

async function mount(sessionId: string | null): Promise<void> {
  await act(async () => root?.render(<Probe sessionId={sessionId} />));
}

function itemIds(): string[] {
  return (useTaskConversationStore.getState().tasks[TASK]?.items ?? []).map((item) => item.id);
}

beforeEach(async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  postTaskNote.mockReset();
  toastError.mockReset();
  useTaskConversationStore.getState().resetAll();
  // Seed through the live path, not the fetch: in the CI hooks lane another file loads the store first,
  // so a module mock of the fetch would never reach it.
  const store = useTaskConversationStore.getState();
  store.activateTask(TASK, ACCESS);
  store.mergeLiveEnvelopes(TASK, ACCESS, [
    { ...liveNote("seed", 1, "Please check the pricing copy."), createdAt: "2026-10-23T01:00:00.000Z" },
  ]);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("useTaskNoteSend", () => {
  test("draws the message at once, then keeps exactly one copy at the server's seq when the live event lands", async () => {
    let resolve: (note: TaskNote) => void = () => {};
    postTaskNote.mockImplementation(() => new Promise<TaskNote>((done) => (resolve = done)));
    await mount("session-1");

    let sent: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      sent = latest.send?.("  On it  ") ?? sent;
    });
    const drawn = itemIds();
    expect(drawn).toHaveLength(2);
    expect(drawn[1]).toStartWith("note-pending-");
    expect(postTaskNote.mock.calls[0]?.[1]).toBe("On it");

    await act(async () => {
      resolve({ messageId: "note-1", seq: 7 });
      expect(await sent).toBe(true);
    });
    const items = useTaskConversationStore.getState().tasks[TASK]?.items ?? [];
    expect(items.map((item) => item.id)).toEqual(["seed", "note-1"]);
    expect(items[1]?.seq).toBe(7);

    useTaskConversationStore.getState().mergeLiveEnvelopes(TASK, ACCESS, [liveNote("note-1", 7, "On it")]);
    expect(itemIds()).toEqual(["seed", "note-1"]);
  });

  test("does not draw a second copy when the live event beat the reply", async () => {
    postTaskNote.mockImplementation(async () => {
      useTaskConversationStore.getState().mergeLiveEnvelopes(TASK, ACCESS, [liveNote("note-2", 8, "Done soon")]);
      return { messageId: "note-2", seq: 8 };
    });
    await mount("session-1");
    await act(async () => {
      await latest.send?.("Done soon");
    });
    expect(itemIds()).toEqual(["seed", "note-2"]);
  });

  test("a failed send takes the message back out and says why", async () => {
    postTaskNote.mockImplementation(async () => {
      throw new Error("You can't post in this task.");
    });
    await mount("session-1");
    let result = true;
    await act(async () => {
      result = (await latest.send?.("Hello")) ?? true;
    });
    expect(result).toBe(false);
    expect(itemIds()).toEqual(["seed"]);
    expect(toastError.mock.calls[0]?.[0]).toBe("You can't post in this task.");
  });

  test("with no session to draw into, sends and then reloads the chat", async () => {
    postTaskNote.mockImplementation(async () => ({ messageId: "note-3", seq: 2 }));
    // The reload goes through the store action the hook reads, so the test watches that action itself.
    const realLoadLatest = useTaskConversationStore.getState().loadLatest;
    const loadLatest = mock(async (_taskId: string, _access: typeof ACCESS) => undefined);
    useTaskConversationStore.setState({ loadLatest });
    try {
      await mount(null);
      await act(async () => {
        expect(await latest.send?.("First note")).toBe(true);
      });
      expect(itemIds()).toEqual(["seed"]);
      expect(loadLatest).toHaveBeenCalledTimes(1);
      expect(loadLatest.mock.calls[0]?.[0]).toBe(TASK);
    } finally {
      useTaskConversationStore.setState({ loadLatest: realLoadLatest });
    }
  });

  test("ignores a blank message", async () => {
    await mount("session-1");
    await act(async () => {
      expect(await latest.send?.("   ")).toBe(false);
    });
    expect(postTaskNote).not.toHaveBeenCalled();
  });
});
