import { beforeEach, describe, expect, test } from "bun:test";
import { canCloseViewTab, useChatViewsStore } from "../chat-views-store";

describe("view tab leave checks", () => {
  beforeEach(() => useChatViewsStore.setState({ byTabId: {}, leaveChecks: {} }));

  test("a view tab with no check closes freely", async () => {
    expect(await canCloseViewTab("tab-files")).toBe(true);
  });

  test("closing asks the view tab's own check and follows its answer", async () => {
    let answer = false;
    const check = async () => answer;
    useChatViewsStore.getState().registerLeaveCheck("tab-video", check);
    expect(await canCloseViewTab("tab-video")).toBe(false);
    answer = true;
    expect(await canCloseViewTab("tab-video")).toBe(true);
  });

  test("a stale unregister leaves a newer check in place", async () => {
    const older = async () => true;
    const newer = async () => false;
    const store = useChatViewsStore.getState();
    store.registerLeaveCheck("tab-video", older);
    store.registerLeaveCheck("tab-video", newer);
    store.unregisterLeaveCheck("tab-video", older);
    expect(await canCloseViewTab("tab-video")).toBe(false);
    store.unregisterLeaveCheck("tab-video", newer);
    expect(useChatViewsStore.getState().leaveChecks).toEqual({});
  });
});
