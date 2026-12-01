import { describe, expect, test } from "bun:test";
import { keptSection } from "./keep-section";
import { activeMobileTab, mobileTabNavigation, mobileTabs } from "./mobile-tabs";
import { routeSectionForLocation } from "./route-section";
import { visibleNavSections } from "./sections";

describe("mobileTabs", () => {
  test("with chat v1 the bar is Chats, My tasks, Explore, Projects, Menu", () => {
    const tabs = mobileTabs(visibleNavSections({ role: "user", chatV1: true }));
    expect(tabs.map((tab) => tab.id)).toEqual(["messages", "tasks", "explore", "projects", "menu"]);
    expect(tabs.map((tab) => tab.label)).toEqual(["Chats", "My tasks", "Explore", "Projects", "Menu"]);
  });
  test("without chat v1 there is no Chats tab", () => {
    expect(mobileTabs(visibleNavSections({ role: "user", chatV1: false })).map((tab) => tab.id)).toEqual([
      "tasks",
      "explore",
      "projects",
      "menu",
    ]);
  });
  test("an admin sees the same tabs: Admin lives in the Menu sheet", () => {
    expect(mobileTabs(visibleNavSections({ role: "admin", chatV1: true })).map((tab) => tab.id)).toEqual([
      "messages",
      "tasks",
      "explore",
      "projects",
      "menu",
    ]);
  });
  test("a section tab carries its rail section's icon", () => {
    const sections = visibleNavSections({ role: "user", chatV1: true });
    for (const tab of mobileTabs(sections)) {
      if (tab.section) expect(tab.icon).toBe(sections.find((section) => section.id === tab.section)?.icon);
    }
  });
  test("Projects is the rail's own section: its home and label come from it", () => {
    const projects = mobileTabs(visibleNavSections({ role: "user", chatV1: true })).find(
      (tab) => tab.id === "projects",
    );
    expect(projects?.section).toBe("projects");
    expect(projects?.homePath).toBe("/projects");
  });
});

describe("activeMobileTab", () => {
  test("a section lights its own tab", () => {
    expect(activeMobileTab("messages")).toBe("messages");
    expect(activeMobileTab("tasks")).toBe("tasks");
    expect(activeMobileTab("explore")).toBe("explore");
    expect(activeMobileTab("projects")).toBe("projects");
  });
  test("Settings and Admin keep Menu lit", () => {
    expect(activeMobileTab("settings")).toBe("menu");
    expect(activeMobileTab("admin")).toBe("menu");
  });
});

describe("mobileTabNavigation", () => {
  const tab = (id: string) => {
    const found = mobileTabs(visibleNavSections({ role: "user", chatV1: true })).find(
      (candidate) => candidate.id === id,
    );
    if (!found) throw new Error(`no ${id} tab`);
    return found;
  };
  test("another tab returns to the page last open in its section", () => {
    expect(mobileTabNavigation(tab("messages"), false, "/chats/c1")?.path).toBe("/chats/c1");
    expect(mobileTabNavigation(tab("tasks"), false, "/tasks/t1?x=1")?.path).toBe("/tasks/t1?x=1");
    expect(mobileTabNavigation(tab("projects"), false, "/projects/p1")?.path).toBe("/projects/p1");
  });
  test("the open tab, or a section with nothing remembered, goes home", () => {
    expect(mobileTabNavigation(tab("tasks"), true, "/tasks/t1")?.path).toBe("/board");
    expect(mobileTabNavigation(tab("explore"), false, null)?.path).toBe(tab("explore").homePath);
    expect(mobileTabNavigation(tab("projects"), false, null)?.path).toBe("/projects");
  });
  test("every tap names its section, as the rail does", () => {
    for (const id of ["messages", "tasks", "explore", "projects"] as const) {
      expect(keptSection(mobileTabNavigation(tab(id), false, null)?.state)).toBe(id);
    }
  });
  test("tap My tasks with Projects stored: Tasks opens, not Projects", () => {
    // Projects was open, then a chat was opened from its panel: the remembered Tasks page is a chat page.
    const to = mobileTabNavigation(tab("tasks"), false, "/tasks/abc");
    if (!to) throw new Error("My tasks has a page");
    expect(to.path).toBe("/tasks/abc");
    // Without the state a chat page keeps the stored Projects section open (the bug); with it Tasks opens.
    expect(routeSectionForLocation(to.path, undefined, "projects")).toBe("projects");
    expect(routeSectionForLocation(to.path, to.state, "projects")).toBe("tasks");
  });
  test("Menu has no page: it opens the sheet", () => {
    expect(mobileTabNavigation(tab("menu"), false, null)).toBeNull();
    expect(mobileTabNavigation(tab("menu"), true, null)).toBeNull();
  });
});
