import { describe, expect, test } from "bun:test";
import { keepLoadedAppTabTitle, tabTargetForRoute } from "../use-tab-route-sync";

describe("tabTargetForRoute", () => {
  test("names an Admin tab after its section", () => {
    expect(tabTargetForRoute("/admin/usage-logs", "", null).title).toBe("Admin · Usage logs");
  });

  test("describes Home, chat, preview, files and ordinary Awesomic routes truthfully", () => {
    expect(tabTargetForRoute("/board", "", null)).toEqual({
      kind: "preview",
      path: "/board",
      title: "My tasks",
    });
    expect(tabTargetForRoute("/tasks/task-1", "", "Launch page")).toEqual({
      kind: "chat",
      path: "/tasks/task-1",
      title: "Launch page",
    });
    expect(tabTargetForRoute("/tasks/task-1", "?view=preview&file=pages%2Fhome.html", "Launch page")).toEqual({
      kind: "preview",
      path: "/tasks/task-1?view=preview&file=pages%2Fhome.html",
      title: "home.html",
    });
    expect(tabTargetForRoute("/projects/project-1/files", "", null, "Brand refresh")).toEqual({
      kind: "file",
      path: "/projects/project-1/files",
      title: "Brand refresh Files",
    });
    expect(tabTargetForRoute("/projects/project-1/skills", "", null, "Brand refresh")).toEqual({
      kind: "preview",
      path: "/projects/project-1/skills",
      title: "Brand refresh",
    });
    expect(tabTargetForRoute("/settings/team", "", null)).toEqual({
      kind: "preview",
      path: "/settings/team",
      title: "Team settings",
    });
    expect(tabTargetForRoute("/inbox/task-1", "", "Inbox chat")).toEqual({
      kind: "chat",
      path: "/inbox/task-1",
      title: "Inbox chat",
    });
    expect(tabTargetForRoute("/tasks/task-1", "?view=files", "Launch page")).toEqual({
      kind: "file",
      path: "/tasks/task-1?view=files",
      title: "Files",
    });
  });

  test("describes an expanded panel as its own preview or file tab", () => {
    expect(
      tabTargetForRoute("/tasks/task-1", "?view=preview&file=pages%2Fhome.html&layout=full", "Launch page"),
    ).toEqual({
      kind: "preview",
      path: "/tasks/task-1?view=preview&file=pages%2Fhome.html&layout=full",
      title: "home.html · Launch page",
    });
    expect(tabTargetForRoute("/tasks/task-1", "?view=files&layout=full", "Launch page")).toEqual({
      kind: "file",
      path: "/tasks/task-1?view=files&layout=full",
      title: "Files · Launch page",
    });
    expect(tabTargetForRoute("/tasks/task-1", "?view=skills&layout=full", "Launch page")).toEqual({
      kind: "preview",
      path: "/tasks/task-1?view=skills&layout=full",
      title: "Skills · Launch page",
    });
  });

  test("names the Trend project, submission cabinet and submit tabs instead of echoing their address", () => {
    expect(tabTargetForRoute("/trends/0bdff7de-041d-4f54-a10c-3193c74757d5", "", null).title).toBe("Trends");
    expect(tabTargetForRoute("/submissions", "", null).title).toBe("My submissions");
    expect(tabTargetForRoute("/submissions/new", "", null).title).toBe("Submit a project");
  });

  test("names Explore and its detail popups Explore instead of echoing their address", () => {
    expect(tabTargetForRoute("/explore", "", null).title).toBe("Explore");
    expect(tabTargetForRoute("/explore", "?type=apps", null).title).toBe("Apps");
    expect(tabTargetForRoute("/explore", "?project=p1&type=apps", null, "Brand refresh").title).toBe(
      "Brand refresh Apps",
    );
    expect(tabTargetForRoute("/explore/skill/brand-guidelines", "", null).title).toBe("Explore");
  });

  test("only assigns link kind to an admitted external URL", () => {
    expect(tabTargetForRoute("/link", "?url=https%3A%2F%2Fexample.com%2Fdocs", null, null, true)).toEqual({
      kind: "link",
      path: "/link?url=https%3A%2F%2Fexample.com%2Fdocs",
      title: "example.com",
    });
    expect(tabTargetForRoute("/link", "?url=javascript%3Aalert(1)", null)).toEqual({
      kind: "preview",
      path: "/link?url=javascript%3Aalert(1)",
      title: "Link unavailable",
    });
    expect(tabTargetForRoute("/link", "?url=https%3A%2F%2Fexample.com%2Fdocs", null)).toEqual({
      kind: "preview",
      path: "/link?url=https%3A%2F%2Fexample.com%2Fdocs",
      title: "Link unavailable",
    });
  });

  test("does not throw on malformed escaped route segments", () => {
    expect(tabTargetForRoute("/skills/%E0%A4%A", "", null).title).toBe("%E0%A4%A");
  });
});

describe("keepLoadedAppTabTitle", () => {
  const appTab = { id: "preview-1", kind: "preview" as const, path: "/apps/qa-weather", title: "QA Weather" };

  test("keeps the app's display name over the slug for the same app route", () => {
    expect(keepLoadedAppTabTitle(tabTargetForRoute("/apps/qa-weather", "", null), appTab).title).toBe("QA Weather");
  });

  test("uses the route title after navigating to another app or page", () => {
    expect(keepLoadedAppTabTitle(tabTargetForRoute("/apps/notes", "", null), appTab).title).toBe("notes");
    const skillsTab = { ...appTab, path: "/skills/x", title: "Renamed" };
    expect(keepLoadedAppTabTitle(tabTargetForRoute("/skills/x", "", null), skillsTab).title).toBe("x");
  });

  test("keeps a group or DM name the chat page resolved over its id", () => {
    const chatTab = { id: "preview-2", kind: "preview" as const, path: "/chats/abc", title: "# Launch crew" };
    expect(keepLoadedAppTabTitle(tabTargetForRoute("/chats/abc", "", null), chatTab).title).toBe("# Launch crew");
    const threadTab = { ...chatTab, path: "/chats/abc?thread=t1", title: "Thread · Launch crew" };
    expect(keepLoadedAppTabTitle(tabTargetForRoute("/chats/abc", "?thread=t1", null), threadTab).title).toBe(
      "Thread · Launch crew",
    );
  });
});
