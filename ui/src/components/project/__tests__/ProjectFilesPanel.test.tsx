import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";
import type { UseProjectWorkspaceResult } from "../../../hooks/useProjectWorkspace";

mock.module("../ProjectListView", () => ({
  ProjectListView: ({
    files,
    selectedFile,
    onOpenFile,
    canEdit,
    catalogReady,
    catalogError,
  }: {
    files: ProjectFile[];
    selectedFile: ProjectFile | null;
    onOpenFile: (file: ProjectFile) => void;
    canEdit: boolean;
    catalogReady: boolean;
    catalogError: string | null;
  }) => (
    <div>
      <button type="button" onClick={() => files[0] && onOpenFile(files[0])}>
        Open first file
      </button>
      <span data-testid="selection">{selectedFile?.id ?? "none"}</span>
      <span data-testid="can-edit">{String(canEdit)}</span>
      <span data-testid="catalog-ready">{String(catalogReady)}</span>
      <span data-testid="catalog-error">{catalogError ?? "none"}</span>
    </div>
  ),
}));

mock.module("react-router-dom", () => ({
  useNavigate: () => () => undefined,
}));

const { ProjectFilesPanel } = await import("../ProjectFilesPanel");
const { useFilesNavStore } = await import("../../../stores/files-nav-store");
const { useFilesViewStore } = await import("../../../stores/files-view-store");

const FILE: ProjectFile = {
  id: "file-1",
  projectId: "project-1",
  parentFolderId: null,
  kind: "file",
  name: "design.md",
  mimeType: "text/markdown",
  sizeBytes: 12,
  storagePath: "projects/project-1/design.md",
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
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
  deletedAt: null,
};

function workspace(overrides: Partial<UseProjectWorkspaceResult> = {}): UseProjectWorkspaceResult {
  return {
    files: [FILE],
    folders: [],
    filesLoading: false,
    filesSettledProjectId: "project-1",
    filesError: null,
    foldersLoading: false,
    foldersSettled: true,
    foldersError: null,
    catalogReady: true,
    activity: [],
    teamMembers: [],
    canEdit: true,
    shareUrl: "",
    collaborationBusy: false,
    collaborators: [],
    refreshFiles: async () => undefined,
    refreshCatalog: async () => undefined,
    refreshDetails: async () => undefined,
    fileUploadManager: {} as UseProjectWorkspaceResult["fileUploadManager"],
    fileInputRef: { current: null },
    handleAddFile: () => undefined,
    handleFilesSelected: async () => undefined,
    handleUploadFiles: async () => undefined,
    handleRenameFile: async () => undefined,
    handleDeleteFile: async () => undefined,
    handleReparentFile: async () => undefined,
    handleCopyFile: async () => undefined,
    pendingEditFolderId: null,
    consumePendingEditFolder: () => undefined,
    handleAddFolder: async () => undefined,
    handleRenameFolder: async () => undefined,
    handleDuplicateFolder: async () => undefined,
    handleMoveFolder: async () => undefined,
    handleDeleteFolder: async () => undefined,
    designMdBusy: false,
    handleCreateDesignMdFromScratch: async () => undefined,
    handleCopyShareLink: () => undefined,
    handleChangeVisibility: () => undefined,
    handleChangeDefaultAccess: () => undefined,
    handleAddCollaborator: () => undefined,
    handleUpdateCollaborator: () => undefined,
    handleDeleteCollaborator: () => undefined,
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

async function openFirstFile(root: Root, container: HTMLElement, value: UseProjectWorkspaceResult): Promise<void> {
  await act(async () => {
    root.render(<ProjectFilesPanel projectId="project-1" workspace={value} canEdit />);
  });
  await act(async () => {
    (container.querySelector("button") as HTMLButtonElement).click();
  });
  expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("file-1");
}

describe("ProjectFilesPanel preview reconciliation", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("closes an open preview after a successful refetch confirms the file is absent", async () => {
    const { root, container } = setupDom();
    await openFirstFile(root, container, workspace());

    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace({ files: [] })} canEdit />);
    });

    expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("none");
    await act(async () => root.unmount());
  });

  it("keeps an open preview when the refetch failed", async () => {
    const { root, container } = setupDom();
    await openFirstFile(root, container, workspace());

    await act(async () => {
      root.render(
        <ProjectFilesPanel projectId="project-1" workspace={workspace({ files: [], filesError: "offline" })} canEdit />,
      );
    });

    expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("file-1");
    await act(async () => root.unmount());
  });

  it("keeps an open preview while the refetch is still loading", async () => {
    const { root, container } = setupDom();
    await openFirstFile(root, container, workspace());

    await act(async () => {
      root.render(
        <ProjectFilesPanel projectId="project-1" workspace={workspace({ files: [], filesLoading: true })} canEdit />,
      );
    });

    expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("file-1");
    await act(async () => root.unmount());
  });
});

describe("ProjectFilesPanel workspace-native badge", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders accessible plain copy for a workspace-native project", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace()} canEdit workspaceModelEnabled />);
    });

    expect(container.textContent).toContain("Workspace-native");
    expect(container.textContent).toContain("Edit files in chat");
    expect(container.querySelector("[data-testid='can-edit']")?.textContent).toBe("false");
    await act(async () => root.unmount());
  });

  it("does not render the badge for a legacy project", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace()} canEdit />);
    });

    expect(container.textContent).not.toContain("Workspace-native");
    expect(container.querySelector("[data-testid='can-edit']")?.textContent).toBe("true");
    await act(async () => root.unmount());
  });
});

describe("ProjectFilesPanel progressive loading safety", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps row mutations disabled until the complete catalog settles successfully", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(
        <ProjectFilesPanel
          projectId="project-1"
          workspace={workspace({ filesLoading: true, filesSettledProjectId: null, catalogReady: false })}
          canEdit
        />,
      );
    });
    expect(container.querySelector("[data-testid='can-edit']")?.textContent).toBe("false");
    expect(container.querySelector("[data-testid='catalog-ready']")?.textContent).toBe("false");

    await act(async () => {
      root.render(
        <ProjectFilesPanel
          projectId="project-1"
          workspace={workspace({ filesError: "page two failed", filesSettledProjectId: null, catalogReady: false })}
          canEdit
        />,
      );
    });
    expect(container.querySelector("[data-testid='can-edit']")?.textContent).toBe("false");
    expect(container.querySelector("[data-testid='catalog-error']")?.textContent).toBe("page two failed");

    await act(async () => {
      root.render(
        <ProjectFilesPanel
          projectId="project-1"
          workspace={workspace({ foldersLoading: true, foldersSettled: false, catalogReady: false })}
          canEdit
        />,
      );
    });
    expect(container.querySelector("[data-testid='can-edit']")?.textContent).toBe("false");

    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace()} canEdit />);
    });
    expect(container.querySelector("[data-testid='can-edit']")?.textContent).toBe("true");
    expect(container.querySelector("[data-testid='catalog-ready']")?.textContent).toBe("true");
    await act(async () => root.unmount());
  });
});

describe("ProjectFilesPanel opens a file a chat link asked for", () => {
  afterEach(() => {
    useFilesNavStore.getState().reset();
    document.body.innerHTML = "";
  });

  function requestFile(projectId: string, fileId: string): void {
    useFilesViewStore.getState().setView("list");
    useFilesNavStore.getState().bindProject(projectId);
    useFilesNavStore.getState().focusFile(projectId, fileId);
  }

  it("selects the requested file of its own project, once", async () => {
    const { root, container } = setupDom();
    requestFile("project-1", "file-1");

    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace()} canEdit />);
    });

    expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("file-1");
    expect(useFilesNavStore.getState().focusedFile).toBeNull();
    await act(async () => root.unmount());
  });

  it("waits for the catalog, and drops a request the settled catalog cannot satisfy", async () => {
    const { root, container } = setupDom();
    requestFile("project-1", "gone");

    await act(async () => {
      root.render(
        <ProjectFilesPanel projectId="project-1" workspace={workspace({ filesSettledProjectId: null })} canEdit />,
      );
    });
    expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: "project-1", fileId: "gone" });

    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace()} canEdit />);
    });
    expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("none");
    expect(useFilesNavStore.getState().focusedFile).toBeNull();
    await act(async () => root.unmount());
  });

  it("leaves another project's request for that project's panel", async () => {
    const { root, container } = setupDom();
    requestFile("project-2", "file-9");

    await act(async () => {
      root.render(<ProjectFilesPanel projectId="project-1" workspace={workspace()} canEdit />);
    });

    expect(container.querySelector("[data-testid='selection']")?.textContent).toBe("none");
    expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: "project-2", fileId: "file-9" });
    await act(async () => root.unmount());
  });
});
