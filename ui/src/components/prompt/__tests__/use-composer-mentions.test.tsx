import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type KeyboardEvent, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import type { PromptDocumentSelection } from "../prompt-document";

// Keep the globals this file replaces and put them back afterwards.
const GLOBAL_NAMES = ["window", "document", "HTMLElement", "localStorage", "sessionStorage"] as const;
const originalGlobals = GLOBAL_NAMES.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
installStoragePolyfills();

const { useProjectStore } = await import("../../../stores/project-store");
const { useComposerMentions } = await import("../use-composer-mentions");
type ComposerMentions = ReturnType<typeof useComposerMentions>;
type EditorHandle = import("../PromptComposerEditor").PromptComposerEditorHandle;

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let mentions: ComposerMentions | null = null;
let setText: (value: string) => void = () => {};
const editorCalls: Array<["focus" | "focusAfterDocumentChange", PromptDocumentSelection | undefined]> = [];

function Harness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  const [picked, setPicked] = useState<Parameters<typeof useComposerMentions>[0]["mentions"]>([]);
  setText = setValue;
  const editorRef = useRef<EditorHandle | null>({
    focus: (selection) => editorCalls.push(["focus", selection]),
    focusAfterDocumentChange: (selection) => editorCalls.push(["focusAfterDocumentChange", selection]),
    getSelection: () => ({ start: 0, end: 0 }),
  });
  mentions = useComposerMentions({ value, setValue, editorRef, mentions: picked, setMentions: setPicked });
  return null;
}

async function mount(initial: string): Promise<void> {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  // The "@" query also lists projects; an already-fetched store keeps the test off the network.
  useProjectStore.setState({ projects: [], hasFetched: true });
  root = createRoot(container);
  await act(async () => root?.render(<Harness initial={initial} />));
  await act(async () => mentions?.refreshMentionTokens(initial, initial.length));
}

async function press(key: string): Promise<boolean> {
  let handled = false;
  await act(async () => {
    handled =
      mentions?.onMentionKeyDown({ key, shiftKey: false, preventDefault: () => {} } as KeyboardEvent<HTMLElement>) ??
      false;
  });
  return handled;
}

const activeKey = () => (mentions ? mentions.suggestions[mentions.navigation.activeIndex]?.key : undefined);

describe("useComposerMentions", () => {
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    mentions = null;
    editorCalls.length = 0;
  });

  afterAll(() => {
    for (const [name, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  test("Right on an agent whose model list is open moves onto its model and leaves nothing pending", async () => {
    await mount("@");
    expect(activeKey()).toBe("agent-codex");
    expect(await press("ArrowRight")).toBe(true);
    const defaultModelKey = activeKey();
    expect(defaultModelKey).toStartWith("agent-codex-model-");

    // Back up to the open agent: Right moves onto its model again instead of doing nothing.
    await act(async () => mentions?.navigation.setActiveIndex(0));
    expect(activeKey()).toBe("agent-codex");
    expect(await press("ArrowRight")).toBe(true);
    expect(activeKey()).toBe(defaultModelKey);

    // The next list (a narrower query) starts on its first row, not on a leaked model row.
    await act(async () => mentions?.refreshMentionTokens("@c", 2));
    expect(mentions?.suggestions[0]?.key).toBe("agent-codex");
    expect(activeKey()).toBe("agent-codex");
  });

  test("a menu that closes without closeMenu reopens with its model list shut", async () => {
    await mount("@");
    await press("ArrowRight");
    expect(mentions?.suggestions.some((suggestion) => suggestion.type === "agent-model")).toBe(true);

    // The tag is typed away: no agent token, no closeMenu.
    await act(async () => mentions?.refreshMentionTokens("hello", 5));
    await act(async () => mentions?.refreshMentionTokens("hello @", 7));
    expect(mentions?.suggestions.some((suggestion) => suggestion.type === "agent-model")).toBe(false);
    expect(mentions?.suggestions[0]).toMatchObject({ key: "agent-codex", expanded: false });
    expect(activeKey()).toBe("agent-codex");
  });

  test("a pick that leaves the text as it is focuses the caret directly instead of queueing it", async () => {
    await mount("@codex ");
    await act(async () => mentions?.refreshMentionTokens("@codex ", 6));
    const codex = mentions?.suggestions.find((suggestion) => suggestion.key === "agent-codex");
    if (!codex) throw new Error("missing codex row");
    await act(async () => mentions?.selectMention(codex));
    expect(editorCalls).toEqual([["focus", { start: 7, end: 7 }]]);

    // A pick that changes the text still queues the caret for the new document.
    await act(async () => setText("@co"));
    await act(async () => mentions?.refreshMentionTokens("@co", 3));
    const next = mentions?.suggestions.find((suggestion) => suggestion.key === "agent-codex");
    if (!next) throw new Error("missing codex row");
    await act(async () => mentions?.selectMention(next));
    expect(editorCalls.at(-1)).toEqual(["focusAfterDocumentChange", { start: 7, end: 7 }]);
  });
});
