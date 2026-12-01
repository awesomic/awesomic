import { describe, expect, test } from "bun:test";
import { keepSectionState } from "./keep-section";
import { routeSectionForLocation } from "./route-section";

describe("routeSectionForLocation", () => {
  test("a chat opened while Projects is open stays in Projects", () => {
    expect(routeSectionForLocation("/tasks/t1", null, "projects")).toBe("projects");
  });
  test("the Tasks rail item or Cmd/Ctrl+2 opens Tasks even when it returns to a chat page", () => {
    expect(routeSectionForLocation("/tasks/t1", keepSectionState("tasks"), "projects")).toBe("tasks");
  });
  test("a rail item opens its own section for its own pages", () => {
    expect(routeSectionForLocation("/projects", keepSectionState("projects"), "tasks")).toBe("projects");
    expect(routeSectionForLocation("/board", keepSectionState("tasks"), "projects")).toBe("tasks");
  });
  test("New task opens Tasks", () => {
    expect(routeSectionForLocation("/recents", { newTask: true }, "projects")).toBe("tasks");
    expect(routeSectionForLocation("/recents", { newTask: true }, "messages")).toBe("tasks");
  });
  test("New task before the first chat lands on Explore and opens Tasks too", () => {
    expect(routeSectionForLocation("/explore", { newTask: true }, "projects")).toBe("tasks");
  });
  test("a plain visit to Explore is not New task", () => {
    expect(routeSectionForLocation("/explore", null, "projects")).toBe("explore");
    expect(routeSectionForLocation("/explore", { from: "/trends" }, "projects")).toBe("explore");
  });
  test("without state the route decides", () => {
    expect(routeSectionForLocation("/explore", null, "projects")).toBe("explore");
    expect(routeSectionForLocation("/u/u1", null, "projects")).toBeNull();
  });
  test("Recents with Chats' URL marker opens Chats with no history state (new tab, reload)", () => {
    expect(routeSectionForLocation("/recents", null, null, "?in=chats")).toBe("messages");
    expect(routeSectionForLocation("/recents", null, "projects", "?in=chats")).toBe("messages");
  });
  test("Recents without the marker stays a Tasks page, and the marker does nothing on other pages", () => {
    expect(routeSectionForLocation("/recents", null, null, "")).toBe("tasks");
    expect(routeSectionForLocation("/recents", null, null, "?in=other")).toBe("tasks");
    expect(routeSectionForLocation("/board", null, null, "?in=chats")).toBe("tasks");
  });
  test("history state wins over the Chats marker", () => {
    expect(routeSectionForLocation("/recents", keepSectionState("tasks"), null, "?in=chats")).toBe("tasks");
  });
});
