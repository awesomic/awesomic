import { describe, expect, test } from "bun:test";
import {
  getProjectRailTasks,
  getRecentRailTasks,
  getVisibleRailProjects,
  type RailTaskLike,
  sortRailTasksNewestFirst,
} from "../project-rail-utils";

interface TestTask extends RailTaskLike {
  id: string;
  projectId?: string | null;
}

function task(
  id: string,
  createdAt: string,
  lastActivityAt: string | null = null,
  projectId: string | null = null,
): TestTask {
  return { id, createdAt, lastActivityAt, projectId };
}

describe("getRecentRailTasks", () => {
  test("keeps only the requested number of newest tasks", () => {
    const tasks = Array.from({ length: 12 }, (_, index) => {
      const id = String(index + 1).padStart(2, "0");
      return task(id, new Date(Date.UTC(2026, 3, 28, 12, -index, 0)).toISOString());
    });

    expect(getRecentRailTasks(tasks, 10).map((item) => item.id)).toEqual([
      "01",
      "02",
      "03",
      "04",
      "05",
      "06",
      "07",
      "08",
      "09",
      "10",
    ]);
  });

  test("sorts by lastActivityAt when present", () => {
    const tasks = [
      task("created-newer", "2026-04-28T12:00:00.000Z"),
      task("active-newest", "2026-04-28T08:00:00.000Z", "2026-04-28T13:00:00.000Z"),
      task("old", "2026-04-28T07:00:00.000Z"),
    ];

    expect(getRecentRailTasks(tasks, 2).map((item) => item.id)).toEqual(["active-newest", "created-newer"]);
    expect(sortRailTasksNewestFirst(tasks).map((item) => item.id)).toEqual(["active-newest", "created-newer", "old"]);
  });
});

describe("getProjectRailTasks", () => {
  test("groups every project task, including chats also visible in Recents", () => {
    const tasks = [
      task("new", "2026-04-28T12:00:00.000Z", null, "project-a"),
      task("older", "2026-04-28T11:00:00.000Z", null, "project-a"),
    ];

    const groups = getProjectRailTasks(tasks, { inboxProjectId: "inbox" });

    expect(groups.get("project-a")?.map((item) => item.id)).toEqual(["new", "older"]);
  });

  test("falls back legacy projectless tasks to the inbox project", () => {
    const tasks = [task("legacy", "2026-04-28T12:00:00.000Z")];

    const groups = getProjectRailTasks(tasks, { inboxProjectId: "inbox" });

    expect(groups.get("inbox")?.map((item) => item.id)).toEqual(["legacy"]);
  });
});

describe("getVisibleRailProjects", () => {
  const projects = Array.from({ length: 8 }, (_, index) => ({ id: `project-${index + 1}` }));

  test("keeps the active project visible when it falls outside the collapsed project limit", () => {
    const visible = getVisibleRailProjects(projects, {
      activeProjectId: "project-8",
      expanded: false,
      isSearching: false,
      limit: 5,
    });

    expect(visible.map((project) => project.id)).toEqual([
      "project-1",
      "project-2",
      "project-3",
      "project-4",
      "project-8",
    ]);
  });

  test("returns all projects while expanded or searching", () => {
    expect(
      getVisibleRailProjects(projects, {
        activeProjectId: "project-8",
        expanded: true,
        isSearching: false,
        limit: 5,
      }).map((project) => project.id),
    ).toEqual(projects.map((project) => project.id));

    expect(
      getVisibleRailProjects(projects, {
        activeProjectId: "project-8",
        expanded: false,
        isSearching: true,
        limit: 5,
      }).map((project) => project.id),
    ).toEqual(projects.map((project) => project.id));
  });

  test("keeps pinned projects visible above the collapsed project limit", () => {
    const visible = getVisibleRailProjects(projects, {
      activeProjectId: null,
      expanded: false,
      isSearching: false,
      limit: 5,
      pinnedProjectIds: new Set(["project-7", "project-8"]),
    });

    expect(visible.map((project) => project.id)).toEqual([
      "project-7",
      "project-8",
      "project-1",
      "project-2",
      "project-3",
    ]);
  });

  test("does not replace a pinned project when keeping an out-of-limit active project visible", () => {
    const visible = getVisibleRailProjects(projects, {
      activeProjectId: "project-6",
      expanded: false,
      isSearching: false,
      limit: 5,
      pinnedProjectIds: new Set(["project-7", "project-8"]),
    });

    expect(visible.map((project) => project.id)).toEqual([
      "project-7",
      "project-8",
      "project-1",
      "project-2",
      "project-6",
    ]);
  });
});
