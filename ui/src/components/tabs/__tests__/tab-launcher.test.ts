import { describe, expect, test } from "bun:test";
import { tabTargetForRoute } from "@/hooks/use-tab-route-sync";
import { newChatTab } from "@/lib/tab-targets";
import { launcherChats, menuProjectId, projectAppsTab, projectFilesTab, recentChatTabs } from "../TabLauncher";

describe("tab launcher actions", () => {
  test("New chat opens the tab the route layer builds for its page (Recents until the read says Explore)", () => {
    expect(newChatTab()).toEqual({ kind: "preview", path: "/recents", title: "Recents" });
    expect(newChatTab()).toEqual(tabTargetForRoute("/recents", ""));
    expect(tabTargetForRoute("/explore", "").title).toBe("Explore");
  });

  test("builds Files only for an active project present in the current project list", () => {
    const projects = [
      { id: "project-1", name: "Brand refresh" },
      { id: "project-2", name: "Campaign" },
    ];
    expect(projectFilesTab("project-1", projects)).toEqual({
      kind: "file",
      path: "/projects/project-1/files",
      title: "Brand refresh Files",
    });
    expect(projectFilesTab("missing", projects)).toBeNull();
    expect(projectFilesTab(null, projects)).toBeNull();
  });

  test("builds the project's Apps tab, scoped to that project", () => {
    const projects = [{ id: "project-1", name: "Brand refresh" }];
    expect(projectAppsTab("project-1", projects)).toEqual({
      kind: "chat",
      path: "/explore?project=project-1&type=apps",
      title: "Brand refresh Apps",
    });
    expect(projectAppsTab("missing", projects)).toBeNull();
    // An Apps tab the project page opened (its address names where it came from) is reused, not doubled.
    const opened = "/explore?project=project-1&from=%2Fprojects%2Fproject-1&type=apps";
    expect(projectAppsTab("project-1", projects, ["/tasks/t1", opened])?.path).toBe(opened);
    expect(projectAppsTab("project-1", [{ id: "project-1", name: "  " }])?.title).toBe("Apps");
    expect(projectAppsTab(null, projects)).toBeNull();
  });

  test("prefers the current task's project over a stale stored project", () => {
    const tasks = [{ id: "task-1", projectId: "project-current" }];
    expect(menuProjectId("/tasks/task-1", tasks, "project-stale")).toBe("project-current");
    expect(menuProjectId("/projects/project-route/files", tasks, "project-stale")).toBe("project-route");
    // On a project's Apps the query names the project; another project stored as active must not win.
    expect(menuProjectId("/explore", tasks, "project-a", "?project=project-b&type=apps")).toBe("project-b");
    expect(menuProjectId("/explore", tasks, "project-a", "")).toBe("project-a");
  });

  test("limits recent chats and preserves their useful labels", () => {
    const tasks = Array.from({ length: 7 }, (_, index) => ({
      id: `task-${index}`,
      title: index === 0 ? "Homepage polish" : null,
      brief: `Brief ${index}`,
    }));
    expect(recentChatTabs(tasks)).toEqual([
      { id: "task-0", kind: "chat", path: "/tasks/task-0", title: "Homepage polish" },
      { id: "task-1", kind: "chat", path: "/tasks/task-1", title: "Brief 1" },
      { id: "task-2", kind: "chat", path: "/tasks/task-2", title: "Brief 2" },
      { id: "task-3", kind: "chat", path: "/tasks/task-3", title: "Brief 3" },
      { id: "task-4", kind: "chat", path: "/tasks/task-4", title: "Brief 4" },
    ]);
  });

  test("lists the user's own five newest chats before typing, as the sidebar's Recents does", () => {
    const tasks = Array.from({ length: 14 }, (_, index) => ({
      id: `task-${index}`,
      createdAt: "2026-10-01T00:00:00.000Z",
      // Store order is not activity order: the newest sit last.
      lastActivityAt: `2026-10-${String(index + 2).padStart(2, "0")}T00:00:00.000Z`,
      createdBy: index % 4 === 0 ? "teammate" : "me",
    }));
    const listed = launcherChats(tasks, "me", "").map((task) => task.id);
    expect(listed).toEqual(["task-13", "task-11", "task-10", "task-9", "task-7"]);
    // "View more" asks for five more, still newest first.
    expect(launcherChats(tasks, "me", "", 10).map((task) => task.id)).toEqual([
      "task-13",
      "task-11",
      "task-10",
      "task-9",
      "task-7",
      "task-6",
      "task-5",
      "task-3",
      "task-2",
      "task-1",
    ]);
    expect(listed.some((id) => ["task-0", "task-4", "task-8", "task-12"].includes(id))).toBe(false);
    expect(launcherChats(tasks, null, "")).toEqual([]);
    // Typing searches every chat the client holds, a teammate's included.
    expect(launcherChats(tasks, "me", "brief")).toHaveLength(14);
  });
});
