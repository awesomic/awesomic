import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { browserTabPath } from "../../../lib/browser-contract";
import { useProjectStore } from "../../../stores/project-store";
import { useTabsStore } from "../../../stores/tabs-store";
import { useTaskStore } from "../../../stores/task-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { type FetchStub, stubFetch, wireTab } from "../../browser/__tests__/browser-test-kit";
import { useBrowserStore } from "../../browser/browser-store";
import { renderSafeMarkdownNode } from "../assistant-markdown";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";
const TASK = "55555555-5555-4555-8555-555555555555";
/** A second project, so the once-a-minute re-read of the first one's list does not hold its test back. */
const P2 = "33333333-3333-4333-8333-333333333333";
const TASK2 = "66666666-6666-4666-8666-666666666666";

let api: FetchStub;
let listedTabs: Record<string, string[]> = {};

let root: Root | null = null;

async function renderReply(markup: string, at: string): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
  });
  const holder = document.createElement("div");
  holder.innerHTML = markup;
  const node = holder.firstChild;
  if (!node) throw new Error("missing markdown node");
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[at]}>
        {renderSafeMarkdownNode(node as unknown as ChildNode, "reply", { sessionId: null, onFileClick: undefined })}
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return document as unknown as Document;
}

describe("browser tab chip", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
    useTaskStore.setState({
      tasks: [
        { id: TASK, projectId: P, title: "Research", brief: "" } as never,
        { id: TASK2, projectId: P2, title: "Docs", brief: "" } as never,
      ],
    });
    useProjectStore.setState({ activeProjectId: null });
    useBrowserStore.setState({ tabs: {}, gone: {}, projectTabs: {}, listed: {} });
    listedTabs = {};
    api = stubFetch((call) => {
      const project = /^\/projects\/([^/]+)\/browser/.exec(call.path)?.[1] ?? "";
      return { state: "ready", tabs: (listedTabs[project] ?? []).map((id) => wireTab(id)) };
    });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    api.restore();
  });

  test("an agent's browser-tab link renders as a chip, not text", async () => {
    const document = await renderReply(`<p>Here: <a href="browser-tab:${T}">Example Domain</a></p>`, `/tasks/${TASK}`);
    const chip = document.querySelector(`[data-browser-tab-link="${T}"]`);
    expect(chip?.textContent).toContain("Example Domain");
    expect(chip?.textContent).toContain("Open tab");
  });

  test("clicking it focuses the tab already open for that page — no duplicate", async () => {
    const { openTab } = useTabsStore.getState();
    openTab({ kind: "browser", path: browserTabPath(P, T), title: "Example Domain" });
    const browserTabId = useTabsStore.getState().activeTabId;
    openTab({ kind: "chat", path: `/tasks/${TASK}` });
    expect(useTabsStore.getState().activeTabId).not.toBe(browserTabId);

    const document = await renderReply(`<p><a href="browser-tab:${T}">Example Domain</a></p>`, `/tasks/${TASK}`);
    const chip = document.querySelector(`[data-browser-tab-link="${T}"]`) as unknown as HTMLButtonElement;
    await act(async () => chip.click());

    const state = useTabsStore.getState();
    expect(state.activeTabId).toBe(browserTabId);
    expect(state.tabs).toHaveLength(2);
  });

  test("a chip for a tab this window does not have opens it in the chat's project", async () => {
    const document = await renderReply(`<p><a href="browser-tab:${T}">Docs</a></p>`, `/tasks/${TASK}`);
    const chip = document.querySelector(`[data-browser-tab-link="${T}"]`) as unknown as HTMLButtonElement;
    await act(async () => chip.click());
    const active = useTabsStore.getState().tabs.find((tab) => tab.id === useTabsStore.getState().activeTabId);
    expect(active).toMatchObject({ kind: "browser", path: browserTabPath(P, T), title: "Docs" });
  });

  test("a teammate's tab, missing from the viewer's known tab list, is plain text and opens nothing", async () => {
    useBrowserStore.setState({ projectTabs: { [P]: [] }, listed: { [P]: true } });
    const document = await renderReply(`<p><a href="browser-tab:${T}">Docs</a></p>`, `/tasks/${TASK}`);
    const chip = document.querySelector(`[data-browser-tab-link="${T}"]`) as unknown as HTMLElement;
    expect(chip.tagName).toBe("SPAN");
    expect(chip.textContent).toBe("Docs(not in your browser)");
    expect(document.querySelector("button")).toBeNull();
    await act(async () => chip.click());
    expect(useTabsStore.getState().tabs).toEqual([]);
  });

  test("a tab of the viewer's that is gone is plain text too; while the list is unknown it stays a chip", async () => {
    useBrowserStore.setState({ projectTabs: { [P]: [T] }, listed: { [P]: true }, gone: { [T]: true } });
    let document = await renderReply(`<p><a href="browser-tab:${T}">Docs</a></p>`, `/tasks/${TASK}`);
    expect(document.querySelector(`[data-browser-tab-link="${T}"]`)?.tagName).toBe("SPAN");
    await act(async () => root?.unmount());

    useBrowserStore.setState({ projectTabs: {}, listed: {}, gone: { [T]: true } });
    document = await renderReply(`<p><a href="browser-tab:${T}">Docs</a></p>`, `/tasks/${TASK}`);
    const chip = document.querySelector(`[data-browser-tab-link="${T}"]`);
    expect(chip?.tagName).toBe("BUTTON");
    expect(chip?.textContent).toContain("Open tab");
    expect(chip?.textContent).not.toContain("closed");
  });

  test("any other non-http link keeps its old handling", async () => {
    const document = await renderReply(`<p><a href="browser-tab:nope">Docs</a></p>`, `/tasks/${TASK}`);
    expect(document.querySelector("[data-browser-tab-link]")).toBeNull();
  });

  test("an inert chip re-reads a stale tab list once, without waking the browser, and turns back into a chip", async () => {
    // This window missed the event: its list says the person has no tabs, but the browser has this one.
    useBrowserStore.setState({ projectTabs: { [P2]: [] }, listed: { [P2]: true } });
    listedTabs = { [P2]: [T] };
    const document = await renderReply(
      `<p><a href="browser-tab:${T}">Docs</a> and <a href="browser-tab:${T}">again</a></p>`,
      `/tasks/${TASK2}`,
    );
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    const reads = api.calls.filter((call) => call.path.startsWith(`/projects/${P2}/browser`));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.method).toBe("GET");
    const chip = document.querySelector(`[data-browser-tab-link="${T}"]`);
    expect(chip?.tagName).toBe("BUTTON");
    expect(chip?.textContent).toContain("Open tab");
  });
});
