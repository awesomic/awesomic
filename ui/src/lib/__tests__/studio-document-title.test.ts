import { describe, expect, it } from "bun:test";
import { buildStudioDocumentTitle, formatStudioDocumentTitle, getStudioTitleRouteIds } from "../studio-document-title";

const TASK_ID = "700f505e-cf86-4d39-8c3e-b06e1fef36f4";
const PROJECT_ID = "11111111-2222-3333-4444-555555555555";

describe("buildStudioDocumentTitle", () => {
  it("labels static studio pages", () => {
    expect(buildStudioDocumentTitle({ pathname: "/recents", tasks: [], projects: [] })).toBe("Recents · Awesomic");
  });

  it("names the signup page apart from sign-in", () => {
    expect(buildStudioDocumentTitle({ pathname: "/signup", tasks: [], projects: [] })).toBe(
      "Create account · Awesomic",
    );
    expect(buildStudioDocumentTitle({ pathname: "/login", tasks: [], projects: [] })).toBe("Sign in · Awesomic");
  });

  it("uses the project name for project workspaces", () => {
    expect(
      buildStudioDocumentTitle({
        pathname: `/projects/${PROJECT_ID}`,
        tasks: [],
        projects: [{ id: PROJECT_ID, name: "Acme Launch" }],
      }),
    ).toBe("Acme Launch · Awesomic");
  });

  it("uses the readable task title for task chats", () => {
    expect(
      buildStudioDocumentTitle({
        pathname: `/tasks/${TASK_ID}`,
        projects: [],
        tasks: [
          {
            id: TASK_ID,
            title: "```html\n<!DOCTYPE html><html><head><title>Syazi App Landing</title></head></html>",
            brief: "Build a landing page",
          },
        ],
      }),
    ).toBe("Syazi App Landing · Awesomic");
  });

  it("keeps direct task links distinguishable before task data loads", () => {
    expect(buildStudioDocumentTitle({ pathname: `/tasks/${TASK_ID}`, projects: [], tasks: [] })).toBe(
      "Task 700f505e · Awesomic",
    );
  });

  it("uses the task title for a chat opened in the inbox split view", () => {
    expect(
      buildStudioDocumentTitle({
        pathname: `/inbox/${TASK_ID}`,
        projects: [],
        tasks: [{ id: TASK_ID, title: "Pricing page refresh", brief: "Refresh pricing" }],
      }),
    ).toBe("Pricing page refresh · Awesomic");
  });

  it("keeps the bare inbox list labeled as Inbox", () => {
    expect(buildStudioDocumentTitle({ pathname: "/inbox", tasks: [], projects: [] })).toBe("Inbox · Awesomic");
    expect(buildStudioDocumentTitle({ pathname: "/board", tasks: [], projects: [] })).toBe("My tasks · Awesomic");
  });

  it("labels the apps catalog and details", () => {
    expect(buildStudioDocumentTitle({ pathname: "/apps", tasks: [], projects: [] })).toBe("Apps · Awesomic");
    expect(buildStudioDocumentTitle({ pathname: "/apps/slack", tasks: [], projects: [] })).toBe(
      "App: Slack · Awesomic",
    );
  });
  it("names each settings section, and the hub index on its own", () => {
    const title = (pathname: string) => buildStudioDocumentTitle({ pathname, tasks: [], projects: [] });
    expect(title("/settings")).toBe("Settings · Awesomic");
    expect(title("/settings/agent")).toBe("Agent settings · Awesomic");
    expect(title("/settings/account")).toBe("Account settings · Awesomic");
    expect(title("/settings/company")).toBe("Company profile · Awesomic");
  });
});

describe("getStudioTitleRouteIds", () => {
  it("extracts task and project ids from dynamic studio paths", () => {
    expect(getStudioTitleRouteIds(`/tasks/${TASK_ID}`)).toEqual({ taskId: TASK_ID, projectId: null });
    expect(getStudioTitleRouteIds(`/agent-v2/${TASK_ID}`)).toEqual({ taskId: TASK_ID, projectId: null });
    expect(getStudioTitleRouteIds(`/t/${TASK_ID}`)).toEqual({ taskId: TASK_ID, projectId: null });
    expect(getStudioTitleRouteIds(`/inbox/${TASK_ID}`)).toEqual({ taskId: TASK_ID, projectId: null });
    expect(getStudioTitleRouteIds(`/projects/${PROJECT_ID}`)).toEqual({ taskId: null, projectId: PROJECT_ID });
  });
});

describe("installed PWA branding", () => {
  it("uses Awesomic for both full and compact installed app labels", async () => {
    const manifest = await Bun.file(new URL("../../../public/manifest.json", import.meta.url)).json();
    expect(manifest.name).toBe("Awesomic");
    expect(manifest.short_name).toBe("Awesomic");
  });
});

describe("formatStudioDocumentTitle", () => {
  it("formats a page-supplied name like a route title", () => {
    expect(formatStudioDocumentTitle("App: QA Weather")).toBe("App: QA Weather · Awesomic");
    expect(formatStudioDocumentTitle(null)).toBe("Awesomic");
  });
});
