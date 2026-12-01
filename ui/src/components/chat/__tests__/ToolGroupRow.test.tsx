import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TaskConversationToolGroup } from "../../../api/task-conversation";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | null | false | undefined>) => values.filter(Boolean).join(" "),
}));

const { ToolGroupRow } = await import("../ToolGroupRow");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
let mountedRoot: Root | null = null;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (!mountedRoot) return;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = window;
  globals.document = window.document;
  globals.HTMLElement = window.HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement;
  globals.Event = window.Event;
  globals.Element = window.Element;
  globals.Node = window.Node;
  globals.getComputedStyle = () => ({ animationName: "none" });
  globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
  globals.cancelAnimationFrame = (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing test root");
  return root as unknown as HTMLElement;
}

const ITEM: TaskConversationToolGroup = {
  id: "tool_group:session-1:4",
  epochIndex: 1,
  seq: 4,
  createdAt: "2026-10-19T00:00:00.000Z",
  type: "tool_group",
  sessionId: "session-1",
  fromSeq: 4,
  toSeq: 9,
  toolNames: ["Read", "Bash", "Edit", "Grep"],
  callCount: 12,
  thinkingCount: 3,
  subagentCount: 1,
  previews: ["Reading the router"],
  contentTruncated: true,
};

function wireEnvelope(seq: number, content: Record<string, unknown>, parentId: string | null = null) {
  return {
    id: `envelope-${seq}`,
    session_id: "session-1",
    seq,
    role: "assistant",
    parent_id: parentId,
    subagent_id: null,
    created_at: "2026-10-19T00:00:00.000Z",
    message_type: content.type,
    content,
  };
}

const LOADED_BODY = {
  messages: [
    wireEnvelope(4, { type: "tool_use", tool_name: "Read", tool_use_id: "tool-4", input: { file_path: "router.ts" } }),
    wireEnvelope(5, { type: "tool_result", tool_use_id: "tool-4", output: "ok", is_error: false }, "envelope-4"),
    wireEnvelope(6, { type: "sub_agent", kind: "completed", agent_name: "explorer", subagent_id: "sub-1" }),
  ],
  next_from_seq: null,
};

type FetchResponder = () => Promise<Response>;

function installFetch(responders: FetchResponder[], signals: AbortSignal[] = []): string[] {
  const urls: string[] = [];
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    urls.push(url);
    if (init?.signal) signals.push(init.signal);
    const respond = responders.shift();
    if (!respond) throw new Error("unexpected fetch");
    return respond();
  }) as unknown as typeof fetch;
  return urls;
}

function okResponse(body: unknown): FetchResponder {
  return () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
}

function failingResponse(): FetchResponder {
  return () => Promise.reject(new TypeError("network down"));
}

function render(item: TaskConversationToolGroup = ITEM, settled = false): HTMLElement {
  const container = installDom();
  mountedRoot = createRoot(container);
  act(() => mountedRoot?.render(<ToolGroupRow item={item} settled={settled} onFileClick={undefined} />));
  return container;
}

function rerender(item: TaskConversationToolGroup): void {
  act(() => mountedRoot?.render(<ToolGroupRow item={item} settled={false} onFileClick={undefined} />));
}

const GROWN_ITEM: TaskConversationToolGroup = { ...ITEM, toSeq: 12, callCount: 13 };

const DELTA_BODY = {
  messages: [
    wireEnvelope(10, { type: "tool_use", tool_name: "Edit", tool_use_id: "tool-10", input: { file_path: "app.ts" } }),
  ],
  next_from_seq: null,
};

function trigger(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector("button");
  if (!button) throw new Error("missing trigger");
  return button as HTMLButtonElement;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("ToolGroupRow", () => {
  it("starts collapsed with plain counts and loads nothing", () => {
    const urls = installFetch([]);
    const container = render();

    expect(container.textContent).toContain("12 steps");
    expect(container.textContent).not.toContain("Used 12 tools");
    expect(container.textContent).not.toContain("helper");
    expect(container.textContent).not.toContain("Read, Bash, Edit");
    expect(trigger(container).getAttribute("aria-expanded")).toBe("false");
    expect(urls).toHaveLength(0);
  });

  it("mounts open with its steps loading when the reader had opened it, and reports open changes", async () => {
    const urls = installFetch([okResponse(LOADED_BODY)]);
    const changes: boolean[] = [];
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() =>
      mountedRoot?.render(
        <ToolGroupRow
          item={ITEM}
          settled
          defaultOpen
          onOpenChange={(open) => changes.push(open)}
          onFileClick={undefined}
        />,
      ),
    );
    expect(trigger(container).getAttribute("aria-expanded")).toBe("true");
    await flush();
    expect(urls).toEqual([expect.stringContaining("from_seq=4&to_seq=9")]);
    expect(container.textContent).toContain("router.ts");

    act(() => trigger(container).click());
    expect(changes).toEqual([false]);
  });

  it("loads the group's range once on open, shows progress, then the steps", async () => {
    let release: (() => void) | null = null;
    const urls = installFetch([
      () =>
        new Promise<Response>((resolve) => {
          release = () => void okResponse(LOADED_BODY)().then(resolve);
        }),
    ]);
    const container = render();

    act(() => trigger(container).click());
    expect(trigger(container).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading steps…");
    await flush();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/agent/sessions/session-1/messages?from_seq=4&to_seq=9");

    await act(async () => release?.());
    await flush();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain("router.ts");
    expect(container.textContent).toContain("Sub-agent explorer finished");

    act(() => trigger(container).click());
    act(() => trigger(container).click());
    expect(container.textContent).toContain("router.ts");
    expect(urls).toHaveLength(1);
  });

  it("explains a failed load and retries on request", async () => {
    const urls = installFetch([failingResponse(), okResponse(LOADED_BODY)]);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    expect(container.textContent).toContain("Couldn't load these steps.");

    const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    if (!retry) throw new Error("missing retry");
    act(() => (retry as HTMLButtonElement).click());
    await flush();

    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("from_seq=4&to_seq=9");
    expect(container.textContent).not.toContain("Couldn't load these steps.");
    expect(container.textContent).toContain("router.ts");
  });

  it("resumes Show more steps from the server's next seq, not the last parsed row", async () => {
    const firstPage = {
      // The malformed seq-7 row is dropped by the parser; the server still resumes after it.
      messages: [...LOADED_BODY.messages, { id: "broken", seq: 7 }],
      next_from_seq: 8,
    };
    const lastPage = {
      messages: [wireEnvelope(8, { type: "thinking", text: "Checking the tail" })],
      next_from_seq: null,
    };
    const urls = installFetch([okResponse(firstPage), okResponse(lastPage)]);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    const more = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Show more steps",
    );
    if (!more) throw new Error("missing show more");
    act(() => (more as HTMLButtonElement).click());
    await flush();

    expect(urls[1]).toContain("from_seq=8&to_seq=9");
    expect(container.textContent).not.toContain("Show more steps");
  });

  it("does not show a call as running while its result may be on the next page", async () => {
    const firstPage = {
      messages: [
        wireEnvelope(4, { type: "tool_use", tool_name: "Read", tool_use_id: "tool-4", input: { file_path: "a.ts" } }),
      ],
      next_from_seq: 5,
    };
    const lastPage = {
      messages: [wireEnvelope(5, { type: "tool_result", tool_use_id: "tool-4", output: "ok", is_error: false })],
      next_from_seq: null,
    };
    installFetch([okResponse(firstPage), okResponse(lastPage)]);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });

  it("shows a call without a result as running only in the running turn's tail group", async () => {
    const page = {
      messages: [
        wireEnvelope(4, { type: "tool_use", tool_name: "Read", tool_use_id: "tool-4", input: { file_path: "a.ts" } }),
      ],
      next_from_seq: null,
    };
    installFetch([okResponse(page)]);
    const live = render(ITEM, false);
    act(() => trigger(live).click());
    await flush();
    expect(live.querySelector(".animate-pulse")).not.toBeNull();
    act(() => mountedRoot?.unmount());

    installFetch([okResponse(page)]);
    const settled = render(ITEM, true);
    act(() => trigger(settled).click());
    await flush();
    expect(settled.textContent).toContain("a.ts");
    expect(settled.querySelector(".animate-pulse")).toBeNull();
    // Settled history says the call stopped; it does not claim it finished.
    expect(settled.textContent).toContain("stopped");
    expect(settled.textContent).not.toContain("done");
  });

  it("says how long a finished turn worked, and counts up while it runs", () => {
    const started: TaskConversationToolGroup = { ...ITEM, createdAt: "2026-10-19T00:00:00.000Z" };
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() =>
      mountedRoot?.render(
        <ToolGroupRow item={started} settled endedAt="2026-10-19T00:02:14.000Z" onFileClick={undefined} />,
      ),
    );
    expect(container.textContent).toContain("Worked for 2m 14s");
    act(() => mountedRoot?.render(<ToolGroupRow item={started} settled onFileClick={undefined} />));
    expect(container.textContent).toContain("Worked");
    expect(container.textContent).not.toContain("Worked for");
  });

  it("says what the run did in the Summary's words, and shows every call once opened", async () => {
    installFetch([okResponse(LOADED_BODY)]);
    const withCalls: TaskConversationToolGroup = {
      ...ITEM,
      toolCalls: [
        { name: "Read", count: 5 },
        { name: "Bash", count: 2 },
      ],
    };
    const container = render(withCalls);
    expect(container.textContent).toContain("Reviewed 5 files");
    expect(container.textContent).toContain("Ran 2 commands");
    act(() => trigger(container).click());
    await flush();
    // Everything that happened is there on open, without a switch.
    expect(container.textContent).toContain("done");
    expect(container.textContent).not.toContain("Technical details");
  });

  it("hides the steps while closed and keeps them loaded across a close and an open", async () => {
    const urls = installFetch([okResponse(LOADED_BODY)]);
    const container = render();
    act(() => trigger(container).click());
    await flush();
    const opened = container.querySelector("[data-testid=tool-group-row] > div");
    expect(opened?.getAttribute("data-state")).toBe("open");
    act(() => trigger(container).click());
    // Closed: the steps are mounted for the cache but carry the closed state that hides them.
    const closed = container.querySelector("[data-testid=tool-group-row] > div");
    expect(closed?.getAttribute("data-state")).toBe("closed");
    expect(closed?.className ?? "").toContain("data-[state=closed]:hidden");
    act(() => trigger(container).click());
    await flush();
    expect(container.textContent).toContain("router.ts");
    // Reopening does not fetch the steps again.
    expect(urls).toHaveLength(1);
  });

  it("loads each stored group of a merged row from its own range, and only the last can be running", async () => {
    const first: TaskConversationToolGroup = { ...ITEM, id: "g1", fromSeq: 4, toSeq: 6, callCount: 1 };
    const last: TaskConversationToolGroup = { ...ITEM, id: "g2", fromSeq: 10, toSeq: 12, callCount: 1 };
    const merged: TaskConversationToolGroup = { ...ITEM, id: "g1", fromSeq: 4, toSeq: 12, callCount: 2 };
    const call = (seq: number, file: string) =>
      wireEnvelope(seq, {
        type: "tool_use",
        tool_name: "Read",
        tool_use_id: `tool-${seq}`,
        input: { file_path: file },
      });
    const urls = installFetch([
      okResponse({ messages: [call(4, "one.ts")], next_from_seq: null }),
      okResponse({ messages: [call(10, "two.ts")], next_from_seq: null }),
    ]);
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() =>
      mountedRoot?.render(<ToolGroupRow item={merged} parts={[first, last]} settled={false} onFileClick={undefined} />),
    );
    act(() => trigger(container).click());
    await flush();
    // A call between the two ranges (a plan update, say) is in neither fetch: nothing from seq 7-9 is asked for.
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("from_seq=4&to_seq=6");
    expect(urls[1]).toContain("from_seq=10&to_seq=12");
    expect(container.textContent).toContain("one.ts");
    expect(container.textContent).toContain("two.ts");
  });

  it("draws a run_agent child as its sub-agent card, and a user-stopped child as stopped", async () => {
    const child = (seq: number, content: Record<string, unknown>) => ({
      ...wireEnvelope(seq, content),
      subagent_id: "child-1",
    });
    installFetch([
      okResponse({
        messages: [
          child(4, {
            type: "sub_agent",
            kind: "started",
            agent_name: "Codex",
            subagent_id: "child-1",
            model: "gpt-5.5",
          }),
          child(5, { type: "tool_use", tool_name: "Read", tool_use_id: "tool-5", input: { file_path: "a.ts" } }),
          child(6, {
            type: "sub_agent",
            kind: "errored",
            agent_name: "Codex",
            subagent_id: "child-1",
            model: "gpt-5.5",
            failure_cause: "Stopped",
          }),
        ],
        next_from_seq: null,
      }),
    ]);
    const container = render(ITEM, true);

    act(() => trigger(container).click());
    await flush();
    const card = container.querySelector('[data-testid="sub-agent-run-card"]');
    expect(card?.getAttribute("data-status")).toBe("stopped");
    expect(card?.textContent).toContain("Stopped");
    expect(container.textContent).not.toContain("failed");
    expect(container.textContent).not.toContain("Failed");
  });

  it("keeps a run_agent child's reply out of the card in history, where it already shows as a chat row", async () => {
    const child = (seq: number, content: Record<string, unknown>) => ({
      ...wireEnvelope(seq, content),
      subagent_id: "child-1",
    });
    installFetch([
      okResponse({
        messages: [
          child(4, {
            type: "sub_agent",
            kind: "started",
            agent_name: "Codex",
            subagent_id: "child-1",
            model: "gpt-5.5",
          }),
          child(5, { type: "tool_use", tool_name: "Read", tool_use_id: "tool-5", input: { file_path: "a.ts" } }),
          child(6, { type: "message", role: "assistant", text: "There are 12 files in the folder." }),
          child(7, {
            type: "sub_agent",
            kind: "completed",
            agent_name: "Codex",
            subagent_id: "child-1",
            model: "gpt-5.5",
          }),
        ],
        next_from_seq: null,
      }),
    ]);
    const container = render({ ...ITEM, toSeq: 7 }, true);
    act(() => trigger(container).click());
    await flush();
    const card = container.querySelector('[data-testid="sub-agent-run-card"]');
    expect(card).not.toBeNull();
    // No reply in the card: its summary line is the latest step, and opening it draws no empty Result.
    expect(card?.textContent).not.toContain("There are 12 files in the folder.");
    act(() => (card?.querySelector("button") as HTMLButtonElement).click());
    await flush();
    expect(card?.querySelector('[data-testid="sub-agent-result"]')).toBeNull();
  });

  it("draws only its own call when its result lies past a later group's call", async () => {
    installFetch([
      okResponse({
        messages: [
          wireEnvelope(10, { type: "tool_use", tool_name: "Read", tool_use_id: "a", input: { file_path: "a.ts" } }),
          wireEnvelope(11, { type: "message", text: "and the other file" }),
          wireEnvelope(12, { type: "tool_use", tool_name: "Read", tool_use_id: "b", input: { file_path: "b.ts" } }),
          wireEnvelope(13, { type: "tool_result", tool_use_id: "a", output: "ok", is_error: false }, "envelope-10"),
        ],
        next_from_seq: null,
      }),
    ]);
    const container = render(
      { ...ITEM, fromSeq: 10, toSeq: 13, callCount: 1, thinkingCount: 0, subagentCount: 0 },
      true,
    );

    act(() => trigger(container).click());
    await flush();
    expect(container.textContent).toContain("a.ts");
    expect(container.textContent).not.toContain("b.ts");
  });

  it("aborts an in-flight load when the row unmounts", async () => {
    const signals: AbortSignal[] = [];
    installFetch([() => new Promise<Response>(() => {})], signals);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    expect(signals[0]?.aborted).toBe(true);
  });

  it("an open group that grows stays open, keeps its steps, and fetches only the new range", async () => {
    const urls = installFetch([okResponse(LOADED_BODY), okResponse(DELTA_BODY)]);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    expect(container.textContent).toContain("router.ts");

    rerender(GROWN_ITEM);
    expect(trigger(container).getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("router.ts");
    await flush();

    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("from_seq=10&to_seq=12");
    expect(container.textContent).toContain("router.ts");
    expect(container.textContent).toContain("app.ts");
    expect(container.textContent).not.toContain("Show more steps");
  });

  it("a closed group that grew loads only the new range when reopened", async () => {
    const urls = installFetch([okResponse(LOADED_BODY), okResponse(DELTA_BODY)]);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    act(() => trigger(container).click());
    rerender(GROWN_ITEM);
    await flush();
    expect(urls).toHaveLength(1);

    act(() => trigger(container).click());
    await flush();
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("from_seq=10&to_seq=12");
    expect(container.textContent).toContain("app.ts");
  });

  it("a group that grows while its first load is in flight then loads the new range", async () => {
    let release: (() => void) | null = null;
    const urls = installFetch([
      () =>
        new Promise<Response>((resolve) => {
          release = () => void okResponse(LOADED_BODY)().then(resolve);
        }),
      okResponse(DELTA_BODY),
    ]);
    const container = render();

    act(() => trigger(container).click());
    await flush();
    rerender(GROWN_ITEM);
    await act(async () => release?.());
    await flush();
    await flush();

    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("from_seq=4&to_seq=9");
    expect(urls[1]).toContain("from_seq=10&to_seq=12");
    expect(container.textContent).toContain("router.ts");
    expect(container.textContent).toContain("app.ts");
  });
});
