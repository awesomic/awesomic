import { describe, expect, test } from "bun:test";
import { BROWSER_TABS_CHANGED_EVENT_TYPE, parseBrowserTabsChangedEvent } from "../useProjectEvents";

const P = "11111111-1111-4111-8111-111111111111";
const U = "44444444-4444-4444-8444-444444444444";

describe("browser_tabs_changed", () => {
  test("reads the project and owner", () => {
    expect(
      parseBrowserTabsChangedEvent({
        type: BROWSER_TABS_CHANGED_EVENT_TYPE,
        payload: { project_id: P, owner_user_id: U.toUpperCase() },
        ts: "",
      }),
    ).toEqual({ projectId: P, ownerUserId: U });
  });

  test("drops other events and malformed payloads", () => {
    expect(parseBrowserTabsChangedEvent({ type: "project_chats_changed", payload: {}, ts: "" })).toBeNull();
    expect(
      parseBrowserTabsChangedEvent({ type: BROWSER_TABS_CHANGED_EVENT_TYPE, payload: { project_id: P }, ts: "" }),
    ).toBeNull();
    expect(
      parseBrowserTabsChangedEvent({
        type: BROWSER_TABS_CHANGED_EVENT_TYPE,
        payload: { project_id: "x", owner_user_id: U },
        ts: "",
      }),
    ).toBeNull();
  });
});
