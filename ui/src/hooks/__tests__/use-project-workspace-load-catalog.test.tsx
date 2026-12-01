import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../api/files";

const listAllFiles = mock(async () => []);
const listFolders = mock(async () => []);
const getProject = mock(async () => ({
  project: { collaborators: [] },
  activity: [],
}));
const getTeamMembers = mock(async () => ({ members: [] }));
const updateFile = mock(async (_fileId: string, _patch: unknown): Promise<ProjectFile> => projectFile("renamed.txt"));
const clearProjectPathCache = mock((_projectId: string) => undefined);

// `mock.module` is process-global with no undo: spread the real modules and
// answer from the mocks only while this file runs, so later files in the same
// process keep the real API wrappers.
// Snapshot: bun rebinds the live namespace once the module is mocked.
const realFiles = { ...(await import("@/api/files")) };
const realFolders = { ...(await import("@/api/folders")) };
const realProjects = { ...(await import("@/api/projects")) };
const realTeams = { ...(await import("@/api/teams")) };
const realResolver = { ...(await import("@/lib/project-path-resolver")) };
let mocksActive = false;
beforeAll(() => {
  mocksActive = true;
});
afterAll(() => {
  mocksActive = false;
});
mock.module("@/api/files", () => ({
  ...realFiles,
  listAllFiles: (...args: Parameters<typeof realFiles.listAllFiles>) =>
    mocksActive ? listAllFiles() : realFiles.listAllFiles(...args),
  updateFile: (...args: Parameters<typeof realFiles.updateFile>) =>
    mocksActive ? updateFile(args[0], args[1]) : realFiles.updateFile(...args),
}));
mock.module("@/api/folders", () => ({
  ...realFolders,
  listFolders: (...args: Parameters<typeof realFolders.listFolders>) =>
    mocksActive ? listFolders() : realFolders.listFolders(...args),
}));
mock.module("@/api/projects", () => ({
  ...realProjects,
  getProject: (...args: Parameters<typeof realProjects.getProject>) =>
    mocksActive ? getProject() : realProjects.getProject(...args),
}));
mock.module("@/api/teams", () => ({
  ...realTeams,
  getTeamMembers: (...args: Parameters<typeof realTeams.getTeamMembers>) =>
    mocksActive ? getTeamMembers() : realTeams.getTeamMembers(...args),
}));
mock.module("@/lib/project-path-resolver", () => ({
  ...realResolver,
  clearProjectPathCache: (...args: Parameters<typeof realResolver.clearProjectPathCache>) =>
    mocksActive ? clearProjectPathCache(...args) : realResolver.clearProjectPathCache(...args),
}));

import { useFoldersStore } from "../../stores/folders-store";
import { type UseProjectWorkspaceResult, useProjectWorkspace } from "../useProjectWorkspace";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
let mountedRoot: Root | null = null;
let latestWorkspace: UseProjectWorkspaceResult | null = null;

function projectFile(name: string): ProjectFile {
  return {
    id: "file-1",
    projectId: PROJECT_ID,
    parentFolderId: null,
    kind: "file",
    name,
    mimeType: "text/plain",
    sizeBytes: 1,
    storagePath: null,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "now",
    updatedAt: "now",
    deletedAt: null,
  };
}

function View({ loadCatalog, loadDetails }: { loadCatalog: boolean; loadDetails: boolean }) {
  latestWorkspace = useProjectWorkspace(PROJECT_ID, true, { loadCatalog, loadDetails });
  return null;
}

beforeEach(() => {
  listAllFiles.mockClear();
  listFolders.mockClear();
  getProject.mockClear();
  getTeamMembers.mockClear();
  updateFile.mockClear();
  clearProjectPathCache.mockClear();
  latestWorkspace = null;
  useFoldersStore.setState({ byProject: {}, loadingByProject: {}, errorByProject: {} });
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("useProjectWorkspace deferred loading", () => {
  it("loads each requested workspace section once when its gate opens", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.defineProperty(window, "location", {
      value: { origin: "http://localhost" },
      configurable: true,
      writable: true,
    });
    Object.assign(globalThis, { document, window });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);

    await act(async () => mountedRoot?.render(<View loadCatalog={false} loadDetails={false} />));
    expect(listAllFiles).toHaveBeenCalledTimes(0);
    expect(listFolders).toHaveBeenCalledTimes(0);
    expect(getProject).toHaveBeenCalledTimes(0);
    expect(getTeamMembers).toHaveBeenCalledTimes(0);

    await act(async () => mountedRoot?.render(<View loadCatalog loadDetails={false} />));
    expect(listAllFiles).toHaveBeenCalledTimes(1);
    expect(listFolders).toHaveBeenCalledTimes(1);

    await act(async () => mountedRoot?.render(<View loadCatalog loadDetails />));
    expect(getProject).toHaveBeenCalledTimes(1);
    expect(getTeamMembers).toHaveBeenCalledTimes(1);
  });

  it("clears tap-resolved paths after a successful file rename", async () => {
    listAllFiles.mockResolvedValueOnce([projectFile("before.txt")]);
    updateFile.mockResolvedValueOnce(projectFile("after.txt"));
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.defineProperty(window, "location", {
      value: { origin: "http://localhost" },
      configurable: true,
      writable: true,
    });
    Object.assign(globalThis, { document, window });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot?.render(<View loadCatalog loadDetails={false} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    if (!latestWorkspace) throw new Error("workspace did not mount");
    await act(async () => latestWorkspace?.handleRenameFile("file-1", "after.txt"));

    expect(updateFile).toHaveBeenCalledWith("file-1", { name: "after.txt" });
    expect(clearProjectPathCache).toHaveBeenCalledWith(PROJECT_ID);
  });
});
