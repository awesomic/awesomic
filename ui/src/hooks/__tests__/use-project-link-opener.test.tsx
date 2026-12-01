import { expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectFile } from "../../api/files";
import type { ProjectPathTarget } from "../../lib/project-path-resolver";

const toasts: string[] = [];
const realSonner = await import("sonner");
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign(() => {}, { error: (message: string) => toasts.push(message) }),
}));
const lookups = new Map<string, Promise<ProjectPathTarget>>();
const realResolver = await import("../../lib/project-path-resolver");
mock.module("../../lib/project-path-resolver", () => ({
  ...realResolver,
  resolveProjectPath: (_projectId: string, path: string) => lookups.get(path) ?? Promise.resolve({ kind: "missing" }),
}));
const { useProjectLinkOpener } = await import("../use-project-link-opener");
const { useFilesNavStore } = await import("../../stores/files-nav-store");

const { window } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

/** A file Files lists at `docs/next.md` only through its `sourcePath` stamp, which the folder walk does not follow. */
const stampedNext = {
  id: "file-next",
  projectId: "p",
  parentFolderId: null,
  kind: "generated_artifact",
  name: "next.md",
  storagePath: "teams/t/projects/p/files/next.md",
  metadata: { sourcePath: "docs/next.md" },
  deletedAt: null,
} as unknown as ProjectFile;

async function mountOpener(projectId: string, onFolderOpened: () => void) {
  let open: ((target: { path: string; folder: boolean }) => void) | null = null;
  function Harness({ project }: { project: string }) {
    open = useProjectLinkOpener(project, [stampedNext], onFolderOpened);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness project={projectId} />));
  return {
    open: (target: { path: string; folder: boolean }) => open?.(target),
    close: () => act(async () => root.render(<Harness project="" />)),
    unmount: () => act(async () => root.unmount()),
  };
}

test("a linked file opens in the preview, a folder opens in Files and steps the preview aside, a miss says so", async () => {
  lookups.set(
    "crm/pipeline.md",
    Promise.resolve({
      kind: "file",
      file: { id: "file-pipeline" } as ProjectFile,
      location: { projectId: "p", realFolderId: "folder-crm", virtualPath: [] },
    }),
  );
  lookups.set(
    "crm/leads",
    Promise.resolve({ kind: "folder", location: { projectId: "p", realFolderId: "folder-leads", virtualPath: [] } }),
  );
  useFilesNavStore.getState().bindProject("p");
  let folderOpened = 0;
  const opener = await mountOpener("p", () => {
    folderOpened += 1;
  });

  await act(async () => opener.open({ path: "docs/next.md", folder: false }));
  expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: "p", fileId: "file-next" });

  await act(async () => opener.open({ path: "crm/pipeline.md", folder: false }));
  expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: "p", fileId: "file-pipeline" });
  expect(useFilesNavStore.getState().location?.realFolderId).toBe("folder-crm");
  expect(folderOpened).toBe(0);

  await act(async () => opener.open({ path: "crm/leads", folder: true }));
  expect(useFilesNavStore.getState().location?.realFolderId).toBe("folder-leads");
  expect(folderOpened).toBe(1);

  await act(async () => opener.open({ path: "crm/gone.md", folder: false }));
  expect(toasts).toEqual(["Couldn't find crm/gone.md in this project"]);
  await opener.unmount();
});

test("a lookup still answering when the preview closes opens nothing", async () => {
  let answer: (target: ProjectPathTarget) => void = () => {};
  lookups.set("late.md", new Promise((resolve) => (answer = resolve)));
  useFilesNavStore.getState().bindProject("p");
  useFilesNavStore.getState().clearFocusedFile();
  const opener = await mountOpener("p", () => {});
  await act(async () => opener.open({ path: "late.md", folder: false }));
  await opener.close();
  await act(async () =>
    answer({
      kind: "file",
      file: { id: "file-late" } as ProjectFile,
      location: { projectId: "p", realFolderId: null, virtualPath: [] },
    }),
  );
  expect(useFilesNavStore.getState().focusedFile).toBeNull();
  await opener.unmount();
});
