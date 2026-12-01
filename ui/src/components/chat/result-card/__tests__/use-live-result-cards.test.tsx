import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope } from "../../../../api/agent-session";
import type { TurnResult } from "../../../../api/turn-result";
import { useMessageResultStore } from "../../../../stores/message-result-store";
import { installStoragePolyfills } from "../../../../test-utils/storage-polyfill";
import { useLiveResultCards } from "../use-live-result-cards";

installStoragePolyfills();

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TASK = "t1";
const site: TurnResult = {
  v: 1,
  kind: "website",
  main: { path: "site/index.html" },
  files: ["site/index.html"],
  extraFiles: 0,
  next: [{ text: "Add a pricing page", kind: "keep_going" }],
};

function envelope(id: string, content: Record<string, unknown>): AgentEventEnvelope {
  return { id, sessionId: "s1", seq: 1, content } as unknown as AgentEventEnvelope;
}

const fileRow = envelope("f1", { type: "file_write", path: "site/index.html" });
const reply = envelope("m1", { type: "message", role: "assistant", text: "Your site is ready.", result: site });

let root: Root | null = null;
let seen: ReadonlySet<string> = new Set();

function Probe({ envelopes }: { envelopes: readonly AgentEventEnvelope[] }) {
  seen = useLiveResultCards(TASK, envelopes, new Set());
  return null;
}

async function mount(envelopes: readonly AgentEventEnvelope[]) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root?.render(<Probe envelopes={envelopes} />));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  useMessageResultStore.setState({ byMessageId: {}, slotsByTask: {} });
});

describe("useLiveResultCards", () => {
  test("covers the file rows of a drawn card and reports it as the chat's newest card", async () => {
    await mount([fileRow, reply]);
    expect(seen.has("f1")).toBe(true);
    const slots = useMessageResultStore.getState().slotsByTask[TASK];
    expect(slots?.liveLatest).toBe("m1");
    expect(slots?.liveFirst).toBe("m1");
  });

  test("a live result arriving for a reply without a stored one draws its card too", async () => {
    const bare = envelope("m2", { type: "message", role: "assistant", text: "Done." });
    await mount([fileRow, bare]);
    expect(seen.has("f1")).toBe(false);
    await act(async () => useMessageResultStore.getState().setResult("m2", site));
    expect(seen.has("f1")).toBe(true);
    expect(useMessageResultStore.getState().slotsByTask[TASK]?.liveLatest).toBe("m2");
  });

  test("releases the chat's slots when the view goes away", async () => {
    await mount([fileRow, reply]);
    await act(async () => root?.unmount());
    root = null;
    expect(useMessageResultStore.getState().slotsByTask[TASK]?.liveLatest).toBeNull();
  });
});
