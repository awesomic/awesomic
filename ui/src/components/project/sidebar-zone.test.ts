import { describe, expect, test } from "bun:test";
import { parseStoredZone, zoneBadge, zoneForPath } from "./sidebar-zone";

describe("zoneForPath", () => {
  test("people routes are Messages", () => {
    expect(zoneForPath("/messages")).toBe("messages");
    expect(zoneForPath("/chats/abc")).toBe("messages");
  });
  test("work routes are Tasks", () => {
    for (const path of ["/board", "/tasks/abc", "/recents", "/projects", "/projects/p1/chats", "/explore/skills"])
      expect(zoneForPath(path)).toBe("tasks");
  });
  test("a prefix is not a match", () => {
    expect(zoneForPath("/messages-archive")).toBeNull();
    expect(zoneForPath("/chatsroom")).toBeNull();
  });
  test("neutral pages keep the open zone", () => {
    for (const path of ["/settings/billing", "/admin", "/docs", "/"]) expect(zoneForPath(path)).toBeNull();
  });
});

describe("zoneBadge", () => {
  test("Tasks shows its own count, never a dot", () => {
    expect(zoneBadge("tasks", { tasks: 3, messages: 0, messagesDot: 4 })).toEqual({
      count: 3,
      dot: false,
      ariaLabel: "Tasks, 3 need you",
    });
    expect(zoneBadge("tasks", { tasks: 0, messages: 2, messagesDot: 0 }).count).toBe(0);
  });
  test("Messages shows a number for mentions and DMs", () => {
    expect(zoneBadge("messages", { tasks: 0, messages: 5, messagesDot: 2 })).toEqual({
      count: 5,
      dot: false,
      ariaLabel: "Chats, 5 need you",
    });
  });
  test("Messages with only plain unread shows a dot, with nothing it shows nothing", () => {
    expect(zoneBadge("messages", { tasks: 0, messages: 0, messagesDot: 2 }).dot).toBe(true);
    expect(zoneBadge("messages", { tasks: 9, messages: 0, messagesDot: 0 })).toEqual({
      count: 0,
      dot: false,
      ariaLabel: "Chats",
    });
  });
});

describe("stored zone", () => {
  test("a bad zone falls back to Tasks", () => {
    expect(parseStoredZone("messages")).toBe("messages");
    expect(parseStoredZone("x")).toBe("tasks");
    expect(parseStoredZone(null)).toBe("tasks");
  });
});
