import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectPathTarget } from "../../lib/project-path-resolver";

const lookups = new Map<string, Promise<ProjectPathTarget>>();
const realResolver = await import("../../lib/project-path-resolver");
mock.module("../../lib/project-path-resolver", () => ({
  ...realResolver,
  resolveProjectPath: (_projectId: string, path: string) => lookups.get(path) ?? Promise.resolve({ kind: "missing" }),
}));
const { previewLinkRoute, usePreviewLinkRouter } = await import("../use-preview-link-router");

const { window } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const FOLDER_LOCATION = { projectId: "p", realFolderId: null, virtualPath: ["leads"] };

describe("previewLinkRoute", () => {
  it("opens Files for a link written as a folder or naming a known folder", () => {
    expect(previewLinkRoute({ path: "leads", folder: true }, "file", true)).toBe("folder");
    expect(previewLinkRoute({ path: "leads", folder: false }, "folder", true)).toBe("folder");
  });

  it("asks the project about a path nothing has looked up yet, when there is a project", () => {
    expect(previewLinkRoute({ path: "leads", folder: false }, "pending", true)).toBe("resolve");
    expect(previewLinkRoute({ path: "leads", folder: false }, "pending", false)).toBe("file");
  });

  it("opens every other path in Preview", () => {
    for (const kind of ["file", "missing", "unknown"] as const) {
      expect(previewLinkRoute({ path: "pipeline.md", folder: false }, kind, true)).toBe("file");
    }
  });
});

describe("usePreviewLinkRouter", () => {
  async function mountRouter(kind: (path: string) => "pending" | "folder" | "file") {
    const calls: string[] = [];
    let open: ((target: { path: string; folder: boolean }) => void) | null = null;
    function Harness({ navigationKey }: { navigationKey: string }) {
      open = usePreviewLinkRouter({
        navigationKey,
        projectId: "p",
        workspaceTargetKind: kind,
        openFile: (path) => calls.push(`file:${path}`),
        openFolder: (path) => calls.push(`folder:${path}`),
        leaveFullscreen: () => calls.push("leave-fullscreen"),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Harness navigationKey="preview:README.md" />));
    return {
      calls,
      open: (target: { path: string; folder: boolean }) => open?.(target),
      navigate: (navigationKey: string) => act(async () => root.render(<Harness navigationKey={navigationKey} />)),
      root,
    };
  }

  it("leaves full screen before showing a folder, and opens a file in Preview", async () => {
    const { calls, open, root } = await mountRouter((path) => (path === "leads" ? "folder" : "file"));
    open({ path: "leads", folder: false });
    open({ path: "pipeline.md", folder: false });
    expect(calls).toEqual(["leave-fullscreen", "folder:leads", "file:pipeline.md"]);
    await act(async () => root.unmount());
  });

  it("opens a folder written without a slash once the project says it is one", async () => {
    lookups.set("leads", Promise.resolve({ kind: "folder", location: FOLDER_LOCATION }));
    const { calls, open, root } = await mountRouter(() => "pending");
    await act(async () => open({ path: "leads", folder: false }));
    expect(calls).toEqual(["leave-fullscreen", "folder:leads"]);
    await act(async () => root.unmount());
  });

  it("drops a lookup a later click overtook", async () => {
    let answerSlow: (target: ProjectPathTarget) => void = () => {};
    lookups.set("slow", new Promise((resolve) => (answerSlow = resolve)));
    lookups.set("fast.md", Promise.resolve({ kind: "missing" }));
    const { calls, open, root } = await mountRouter(() => "pending");
    await act(async () => {
      open({ path: "slow", folder: false });
      open({ path: "fast.md", folder: false });
    });
    await act(async () => answerSlow({ kind: "folder", location: FOLDER_LOCATION }));
    expect(calls).toEqual(["file:fast.md"]);
    await act(async () => root.unmount());
  });

  it("opens nothing when the person navigated away before the project answered", async () => {
    let answer: (target: ProjectPathTarget) => void = () => {};
    lookups.set("late", new Promise((resolve) => (answer = resolve)));
    const { calls, open, navigate, root } = await mountRouter(() => "pending");
    await act(async () => open({ path: "late", folder: false }));
    await navigate("chat:");
    await act(async () => answer({ kind: "folder", location: FOLDER_LOCATION }));
    expect(calls).toEqual([]);
    await act(async () => root.unmount());
  });
});
