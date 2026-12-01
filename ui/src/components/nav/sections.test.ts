import { describe, expect, test } from "bun:test";
import { navTarget, resolveActiveSection, routeSectionFor, visibleNavSections } from "./sections";

const member = { role: "user", chatV1: false };
const admin = { role: "admin", chatV1: true };

describe("visibleNavSections", () => {
  test("a member without chat v1 gets Tasks, Projects, Explore and Settings", () => {
    expect(visibleNavSections(member).map((s) => s.id)).toEqual(["tasks", "projects", "explore", "settings"]);
  });
  test("chat v1 adds Chats and an admin adds Admin where the edition has one, in rail order", () => {
    expect(visibleNavSections(admin).map((s) => s.id)).toEqual([
      "messages",
      "tasks",
      "projects",
      "explore",
      "settings",
    ]);
  });
  test("the shortcut digits follow the rail order", () => {
    expect(visibleNavSections(admin).map((s) => s.shortcutDigit)).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });
  test("shortcut digits are unique and stay fixed when a section is hidden", () => {
    const digits = visibleNavSections(admin).map((s) => s.shortcutDigit);
    expect(new Set(digits).size).toBe(digits.length);
    expect(visibleNavSections(member).find((s) => s.id === "settings")?.shortcutDigit).toBe(5);
  });
});

describe("navTarget", () => {
  test("opens the home when nothing is remembered", () => {
    expect(navTarget("tasks", null)).toBe("/board");
    expect(navTarget("settings", null)).toBe("/settings/account");
  });
  test("opens the remembered page, with its query", () => {
    expect(navTarget("settings", "/settings/team?tab=roles")).toBe("/settings/team?tab=roles");
  });
  test("ignores a remembered page from another section", () => {
    expect(navTarget("tasks", "/settings/team")).toBe("/board");
  });
  test("Tasks always opens the board, from any page last open in it", () => {
    for (const remembered of ["/board", "/tasks/t1", "/t/t1", "/scheduled", "/new", "/recents", "/recents?in=chats"]) {
      expect(navTarget("tasks", remembered)).toBe("/board");
    }
  });
  test("a Projects page remembered under Tasks before Projects had its own section opens My tasks", () => {
    expect(navTarget("tasks", "/projects/p1/files")).toBe("/board");
    expect(navTarget("projects", "/projects/p1/files")).toBe("/projects/p1/files");
  });
});

describe("Chats home", () => {
  test("Chats opens Recents, marked in the URL as Chats' own", () => {
    expect(navTarget("messages", null)).toBe("/recents?in=chats");
  });
  test("a remembered chat does not replace Recents: Chats always opens Recents", () => {
    expect(navTarget("messages", "/chats/c1?thread=t1")).toBe("/recents?in=chats");
  });
  test("other sections still return to their remembered page", () => {
    expect(navTarget("projects", "/projects/p1/files")).toBe("/projects/p1/files");
  });
});

describe("resolveActiveSection", () => {
  test("the route decides", () => {
    expect(resolveActiveSection("settings", "tasks", member)).toBe("settings");
  });
  test("a neutral page keeps the stored section", () => {
    expect(resolveActiveSection(null, "explore", member)).toBe("explore");
  });
  test("a neutral page with nothing stored opens Tasks", () => {
    expect(resolveActiveSection(null, null, member)).toBe("tasks");
  });
  test("a section the user cannot see falls back to Tasks", () => {
    expect(resolveActiveSection("messages", null, member)).toBe("tasks");
    expect(resolveActiveSection("admin", null, member)).toBe("tasks");
  });
});

describe("routeSectionFor", () => {
  test("a chat opened with Projects open keeps Projects", () => {
    expect(routeSectionFor("/tasks/t1", "tasks", "projects")).toBe("projects");
    expect(routeSectionFor("/t/t1", "tasks", "projects")).toBe("projects");
  });
  test("a chat opened from anywhere else opens Tasks", () => {
    expect(routeSectionFor("/tasks/t1", "tasks", "tasks")).toBe("tasks");
    expect(routeSectionFor("/tasks/t1", "tasks", "explore")).toBe("tasks");
    expect(routeSectionFor("/tasks/t1", "tasks", null)).toBe("tasks");
  });
  test("other Tasks pages always open Tasks", () => {
    expect(routeSectionFor("/board", "tasks", "projects")).toBe("tasks");
    expect(routeSectionFor("/recents", "tasks", "projects")).toBe("tasks");
    expect(routeSectionFor("/scheduled", "tasks", "projects")).toBe("tasks");
  });
  test("pages of other sections follow their route", () => {
    expect(routeSectionFor("/projects/p1", "projects", "tasks")).toBe("projects");
    expect(routeSectionFor("/explore", "explore", "projects")).toBe("explore");
    expect(routeSectionFor("/u/u1", null, "projects")).toBeNull();
  });
});
