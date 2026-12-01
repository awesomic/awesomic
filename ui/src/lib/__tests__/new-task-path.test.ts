import { describe, expect, test } from "bun:test";
import {
  EXPLORE_PATH,
  isExplorePath,
  isNewTaskNavigationState,
  NEW_TASK_PATH,
  newTaskNavigation,
} from "../new-task-path";

describe("new task path", () => {
  test("a new chat starts on Recents; Explore stays the catalog", () => {
    expect(NEW_TASK_PATH).toBe("/recents");
    expect(EXPLORE_PATH).toBe("/explore");
  });

  test("the Explore page is Explore itself and the two legacy paths, not an Explore detail", () => {
    expect(isExplorePath("/explore")).toBe(true);
    expect(isExplorePath("/new")).toBe(true);
    expect(isExplorePath("/new-task")).toBe(true);
    expect(isExplorePath("/explore/p/123")).toBe(false);
    expect(isExplorePath("/recents")).toBe(false);
  });

  test("New task from Recents replaces the entry; from elsewhere it pushes; both ask for a fresh prompt", () => {
    expect(newTaskNavigation("/recents").replace).toBe(true);
    expect(newTaskNavigation("/explore").replace).toBe(false);
    expect(newTaskNavigation("/explore/p/123").replace).toBe(false);
    expect(isNewTaskNavigationState(newTaskNavigation("/explore").state)).toBe(true);
  });

  test("an account with no chat yet starts on Explore: from Explore the press replaces, from Recents it pushes", () => {
    expect(newTaskNavigation("/explore", "", EXPLORE_PATH).replace).toBe(true);
    expect(newTaskNavigation("/explore", "?type=skills", EXPLORE_PATH).replace).toBe(false);
    expect(newTaskNavigation("/recents", "", EXPLORE_PATH).replace).toBe(false);
    expect(isNewTaskNavigationState(newTaskNavigation("/recents", "", EXPLORE_PATH).state)).toBe(true);
  });

  test("New task from Recents opened with a query (the Chats list) pushes, so Back returns there", () => {
    expect(newTaskNavigation("/recents", "").replace).toBe(true);
    expect(newTaskNavigation("/recents", "?in=chats").replace).toBe(false);
    expect(isNewTaskNavigationState(null)).toBe(false);
    expect(isNewTaskNavigationState({ from: "/trends" })).toBe(false);
  });
});
