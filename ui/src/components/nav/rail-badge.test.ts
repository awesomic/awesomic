import { describe, expect, test } from "bun:test";
import { railBadge } from "./rail-badge";

const counts = { tasks: 3, messages: 0, messagesDot: 2 };

describe("railBadge", () => {
  test("Tasks shows the number waiting on the reader", () => {
    expect(railBadge("tasks", counts)).toMatchObject({ count: 3, dot: false, ariaLabel: "Tasks, 3 need you" });
  });
  test("Messages falls back to a dot when only plain unread remain", () => {
    expect(railBadge("messages", counts)).toMatchObject({ count: 0, dot: true });
    expect(railBadge("messages", { ...counts, messages: 5 })).toMatchObject({ count: 5, dot: false });
  });
  test("other sections have no badge", () => {
    expect(railBadge("explore", counts)).toBeNull();
    expect(railBadge("settings", counts)).toBeNull();
    expect(railBadge("admin", counts)).toBeNull();
  });
});
