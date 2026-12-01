import { beforeEach, describe, expect, test } from "bun:test";
import { useRenderedPreviewSourceStore } from "../rendered-preview-source-store";

const source = (nonce: string) => useRenderedPreviewSourceStore.getState().sources[nonce];

describe("rendered preview source store", () => {
  beforeEach(() => useRenderedPreviewSourceStore.setState({ sources: {}, ended: {}, pages: {}, saving: {} }));

  test("holds each shown document's own source, so two copies of one page never mix", () => {
    const { hold } = useRenderedPreviewSourceStore.getState();
    hold("split-doc", "<h1>v1</h1>", "a.html");
    hold("fullscreen-doc", "<h1>v2</h1>", "a.html");
    expect(source("split-doc")).toBe("<h1>v1</h1>");
    expect(source("fullscreen-doc")).toBe("<h1>v2</h1>");
  });

  test("keeps an editing frame's source however many documents other panes load", () => {
    const { hold, release } = useRenderedPreviewSourceStore.getState();
    hold("editing-doc", "<h1>Mine</h1>", "a.html");
    for (let i = 0; i < 100; i++) {
      hold(`other-${i}`, `${i}`, "a.html");
      // The other pane moves on: each new document replaces its previous one.
      if (i > 0) release(`other-${i - 1}`);
    }
    expect(source("editing-doc")).toBe("<h1>Mine</h1>");
    expect(Object.keys(useRenderedPreviewSourceStore.getState().sources)).toEqual(["editing-doc", "other-99"]);
  });

  test("a frame shown again (a hidden tab back on screen) holds its source again", () => {
    const { hold, release } = useRenderedPreviewSourceStore.getState();
    hold("doc", "<h1>A</h1>", "a.html");
    release("doc");
    expect(source("doc")).toBeUndefined();
    hold("doc", "<h1>A</h1>", "a.html");
    expect(source("doc")).toBe("<h1>A</h1>");
  });

  test("a document whose edit session ended stays unknown, even when its frame is shown again", () => {
    const { hold, release, forget } = useRenderedPreviewSourceStore.getState();
    hold("doc", "<h1>A</h1>", "a.html");
    forget("doc");
    expect(source("doc")).toBeUndefined();
    release("doc");
    hold("doc", "<h1>A</h1>", "a.html");
    expect(source("doc")).toBeUndefined();
    // The reload brings a new document, which is known again.
    hold("reloaded-doc", "<h1>A + edits</h1>", "a.html");
    expect(source("reloaded-doc")).toBe("<h1>A + edits</h1>");
  });

  test("a frame loaded while its page is being saved stays unknown, even when shown again", () => {
    const { hold, release, beginSave, endSave } = useRenderedPreviewSourceStore.getState();
    beginSave("a.html");
    // It may show the copy from before the save.
    hold("loaded-during-save", "<h1>A</h1>", "a.html");
    hold("other-page", "<h1>B</h1>", "b.html");
    expect(source("loaded-during-save")).toBeUndefined();
    expect(source("other-page")).toBe("<h1>B</h1>");
    endSave("a.html");
    release("loaded-during-save");
    hold("loaded-during-save", "<h1>A</h1>", "a.html");
    expect(source("loaded-during-save")).toBeUndefined();
  });

  test("a queued save forgets every frame of its page, so each reloads into the saved page", () => {
    const { hold, release, beginSave, endSave } = useRenderedPreviewSourceStore.getState();
    hold("shown-before", "<h1>A</h1>", "a.html");
    hold("hidden-before", "<h1>A</h1>", "a.html");
    release("hidden-before");
    hold("other-page", "<h1>B</h1>", "b.html");
    beginSave("a.html");
    // A frame already on screen when the save is queued shows the copy from before it.
    expect(source("shown-before")).toBeUndefined();
    beginSave("a.html");
    endSave("a.html");
    // One save of the page is still queued: frames stay unknown until it is done too.
    hold("loaded-between", "<h1>A + 1</h1>", "a.html");
    expect(source("loaded-between")).toBeUndefined();
    endSave("a.html");
    hold("hidden-before", "<h1>A</h1>", "a.html");
    expect(source("hidden-before")).toBeUndefined();
    expect(source("other-page")).toBe("<h1>B</h1>");
    expect(useRenderedPreviewSourceStore.getState().saving).toEqual({});
    hold("reloaded", "<h1>A + 2</h1>", "a.html");
    expect(source("reloaded")).toBe("<h1>A + 2</h1>");
  });

  test("a save in one chat makes every chat's frame of that page stale: they share the project's files", () => {
    const { hold, beginSave, endSave } = useRenderedPreviewSourceStore.getState();
    hold("chat-a-doc", "<h1>A</h1>", "index.html");
    hold("chat-b-doc", "<h1>A</h1>", "index.html");
    beginSave("index.html");
    expect(source("chat-b-doc")).toBeUndefined();
    endSave("index.html");
    hold("chat-b-reloaded", "<h1>A + edits</h1>", "index.html");
    expect(source("chat-b-reloaded")).toBe("<h1>A + edits</h1>");
  });
});
