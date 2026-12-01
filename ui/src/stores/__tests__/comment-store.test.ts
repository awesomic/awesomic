import { beforeEach, describe, expect, it } from "bun:test";
import { detachedQuoteKey, holdPinnedGeneration, useCommentStore } from "../comment-store";

describe("comment mode scope", () => {
  beforeEach(() => {
    useCommentStore.setState({
      isCommentMode: false,
      commentModeTaskId: null,
      commentFilter: "open",
      selectedCommentId: null,
      focusedCommentId: null,
      focusTick: 0,
    });
  });

  it("scopes comment mode to the task that opened it", () => {
    useCommentStore.getState().setCommentMode(true, "task-a");

    const state = useCommentStore.getState();
    expect(state.isCommentMode).toBe(true);
    expect(state.commentModeTaskId).toBe("task-a");
    expect(state.commentModeTaskId === "task-a").toBe(true);
    expect(state.commentModeTaskId === "task-b").toBe(false);
  });

  it("clears the active task when comment mode closes", () => {
    useCommentStore.getState().setCommentMode(true, "task-a");
    useCommentStore.getState().setCommentMode(false, "task-a");

    expect(useCommentStore.getState().isCommentMode).toBe(false);
    expect(useCommentStore.getState().commentModeTaskId).toBeNull();
  });
});

describe("pinned generation", () => {
  beforeEach(() => {
    useCommentStore.setState({ pinnedGeneration: {} });
  });

  it("pins each task's preview on its own, so a chat and its preview pane agree", () => {
    useCommentStore.getState().setPinnedGeneration("task-a", 2);
    expect(useCommentStore.getState().pinnedGeneration).toEqual({ "task-a": 2 });
    expect(useCommentStore.getState().pinnedGeneration["task-b"] ?? null).toBeNull();

    const before = useCommentStore.getState();
    useCommentStore.getState().setPinnedGeneration("task-a", 2);
    expect(useCommentStore.getState()).toBe(before);

    useCommentStore.getState().setPinnedGeneration("task-a", null);
    expect(useCommentStore.getState().pinnedGeneration["task-a"]).toBeNull();
  });

  it("drops a chat's pin when its last page goes and no tab keeps the chat, not while one is just hidden", () => {
    let tabOpen = true;
    const stillOpen = () => tabOpen;
    const releaseChat = holdPinnedGeneration("task-a", stillOpen);
    const releasePreview = holdPinnedGeneration("task-a", stillOpen);
    useCommentStore.getState().setPinnedGeneration("task-a", 2);
    useCommentStore.getState().setPinnedGeneration("task-b", 1);

    // The preview tab closes: the chat still holds the pin.
    releasePreview();
    expect(useCommentStore.getState().pinnedGeneration["task-a"]).toBe(2);
    // The chat is hidden in a kept-alive tab: its tab still keeps the chat.
    releaseChat();
    expect(useCommentStore.getState().pinnedGeneration["task-a"]).toBe(2);

    // Shown again, then its tab closes: reopening starts on the latest generation.
    const releaseAgain = holdPinnedGeneration("task-a", stillOpen);
    tabOpen = false;
    releaseAgain();
    releaseAgain();
    expect(useCommentStore.getState().pinnedGeneration["task-a"] ?? null).toBeNull();
    expect(useCommentStore.getState().pinnedGeneration["task-b"]).toBe(1);
  });
});

describe("detached passage comments", () => {
  beforeEach(() => {
    useCommentStore.setState({ detachedQuoteIds: {} });
  });

  it("keeps each document's list on its own and leaves the store alone when nothing changed", () => {
    const { setDetachedQuoteIds } = useCommentStore.getState();
    setDetachedQuoteIds("task-a", "docs/plan.md", ["c1"]);
    // A second preview on another file of the same task never overwrites the first's.
    setDetachedQuoteIds("task-a", "README.md", ["c2"]);
    const state = useCommentStore.getState();
    expect(state.detachedQuoteIds[detachedQuoteKey("task-a", "docs/plan.md")]).toEqual(["c1"]);
    expect(state.detachedQuoteIds[detachedQuoteKey("task-a", "README.md")]).toEqual(["c2"]);

    setDetachedQuoteIds("task-a", "docs/plan.md", ["c1"]);
    expect(useCommentStore.getState()).toBe(state);
  });
});
