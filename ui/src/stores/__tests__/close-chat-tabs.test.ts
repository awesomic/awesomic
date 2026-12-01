import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { setVideoStudioEnabledForTests } from "../../lib/video-studio-availability";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { useChatViewsStore } from "../chat-views-store";
import { closeChatPane, closeChatTab, closeChatViews, closeOtherChatTabs, closeViewTab } from "../close-chat-tabs";
import { useTabsStore } from "../tabs-store";

installStoragePolyfills();

// The Video view is hidden for now; these tests close and refuse it, so they switch it on for this file.
beforeAll(() => setVideoStudioEnabledForTests(true));
afterAll(() => setVideoStudioEnabledForTests(null));

const VIDEO = "/tasks/a?view=video&layout=full";
const PREVIEW = "/tasks/a?view=preview&layout=full";

function seed() {
  useTabsStore.setState({
    tabs: [
      { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
      { id: "b", kind: "chat", path: "/tasks/b", title: "B" },
      { id: "video-a", kind: "preview", path: VIDEO, title: "Video" },
      { id: "preview-a", kind: "preview", path: PREVIEW, title: "Preview" },
    ],
    activeTabId: "a",
    layout: {
      type: "split",
      id: "s",
      direction: "row",
      ratio: 0.5,
      a: { type: "pane", id: "pane-chat", tabId: "a" },
      b: { type: "pane", id: "pane-view", tabId: "video-a" },
    },
    focusedPaneId: "pane-chat",
    parkedLayouts: [],
  });
}

const ids = () => useTabsStore.getState().tabs.map((tab) => tab.id);

/** Video Studio with unsaved work: it refuses to leave, once or always. */
function refuseLeaving() {
  let asked = 0;
  useChatViewsStore.setState({
    leaveChecks: {
      "video-a": async () => {
        asked += 1;
        return false;
      },
    },
  });
  return () => asked;
}

describe("closing a chat's tabs asks each view first", () => {
  beforeEach(() => {
    seed();
    useChatViewsStore.setState({ leaveChecks: {} });
  });

  test("a chat's tab closes with its views when none refuses", async () => {
    await closeChatTab("a");
    expect(ids()).toEqual(["b"]);
  });

  test("a refusing view keeps the chat, its views and the split", async () => {
    const asked = refuseLeaving();
    await closeChatTab("a");
    expect(asked()).toBe(1);
    expect(ids()).toEqual(["a", "b", "video-a", "preview-a"]);
  });

  test("closing the other tabs asks the views of the chats it would close, and keeps everything on a refusal", async () => {
    // Keeping B closes A with its views, Video Studio among them.
    const asked = refuseLeaving();
    await closeOtherChatTabs("b");
    expect(asked()).toBe(1);
    expect(ids()).toEqual(["a", "b", "video-a", "preview-a"]);
    // Keeping A closes only B, which has no view to ask.
    await closeOtherChatTabs("a");
    expect(ids()).toEqual(["a", "video-a", "preview-a"]);
  });

  test("closing the split's views asks them, and closes none when one refuses", async () => {
    const asked = refuseLeaving();
    await closeChatViews("a");
    expect(asked()).toBe(1);
    expect(ids()).toEqual(["a", "b", "video-a", "preview-a"]);
    useChatViewsStore.setState({ leaveChecks: {} });
    await closeChatViews("a");
    expect(ids()).toEqual(["a", "b"]);
  });

  test("closing the pane of a view closes the split's views, asked first; any other pane just leaves the window", async () => {
    const asked = refuseLeaving();
    await closeChatPane("pane-view");
    expect(asked()).toBe(1);
    expect(ids()).toEqual(["a", "b", "video-a", "preview-a"]);
    useChatViewsStore.setState({ leaveChecks: {} });
    await closeChatPane("pane-chat");
    // The chat's pane left the window; every tab is still in the strip.
    expect(ids()).toEqual(["a", "b", "video-a", "preview-a"]);
    await closeChatPane("pane-view");
    expect(ids()).toEqual(["a", "b"]);
  });

  test("closing one view asks that view alone", async () => {
    const asked = refuseLeaving();
    await closeViewTab("preview-a");
    expect(ids()).toEqual(["a", "b", "video-a"]);
    await closeViewTab("video-a");
    expect(asked()).toBe(1);
    expect(ids()).toEqual(["a", "b", "video-a"]);
  });

  test("a Video Studio opened fullscreen is a tab of its own: closing it, or the other tabs, asks it", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
        { id: "video-solo", kind: "preview", path: `${VIDEO}&standalone=1`, title: "Video" },
      ],
      activeTabId: "a",
      layout: { type: "pane", id: "p1", tabId: "a" },
      focusedPaneId: "p1",
      parkedLayouts: [],
    });
    let asked = 0;
    useChatViewsStore.setState({
      leaveChecks: {
        "video-solo": async () => {
          asked += 1;
          return false;
        },
      },
    });
    await closeChatTab("video-solo");
    await closeOtherChatTabs("a");
    expect(asked).toBe(2);
    expect(ids()).toEqual(["a", "video-solo"]);
  });
});
