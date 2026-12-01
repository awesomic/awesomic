/**
 * The Files list must not move under the pointer when a row is ticked, and the
 * row that keeps it still has to earn its space.
 *
 * The selection actions used to render only while something was selected, so
 * ticking the first checkbox inserted a whole row above the list and pushed
 * every file down by its height — the next click landed on the wrong file. The
 * same missing row left the panel's absolutely-positioned "Edit files in chat"
 * badge with nothing to sit on, so it overlapped the first file instead.
 *
 * The row is now the list's column header, inside the table so its cells share
 * the row columns, and it swaps to the bulk actions when a selection exists.
 * A DOM with no layout engine cannot measure a shift and this list virtualizes
 * its rows, so what these pin is the structure the shift followed from: one
 * header row in both states, carrying the same fixed-height class, with
 * select-all over the column the row checkboxes live in. The rendered layout is
 * proved by the screenshots on the PR.
 */
import { describe, expect, it, mock } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { setupLinkedomDocument } from "../../../__tests__/linkedom-dom";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";

// Radix determines whether portals can mount when the module loads.
setupLinkedomDocument();
const { useProjectWorkspace } = await import("../../../hooks/useProjectWorkspace");
const { useFoldersStore } = await import("../../../stores/folders-store");
const { ProjectListView } = await import("../ProjectListView");

function setupDom() {
  const { window, container } = setupLinkedomDocument();
  Object.assign(globalThis, {
    MutationObserver: window.MutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1 },
    CustomEvent: window.CustomEvent,
  });
  // The list virtualizes: without a row height to divide by and a viewport to
  // fill, it mounts no rows at all and every assertion below reads an empty table.
  Object.defineProperties(window.HTMLElement.prototype, {
    offsetHeight: { configurable: true, get: () => 340 },
    offsetWidth: { configurable: true, get: () => 800 },
    scrollHeight: { configurable: true, get: () => 340 },
    clientHeight: { configurable: true, get: () => 340 },
    focus: { configurable: true, value() {} },
    scrollTo: { configurable: true, value() {} },
  });
  return { root: createRoot(container), container };
}

const FILE = {
  id: "file-1",
  projectId: "project-1",
  name: "brief.md",
  kind: "file",
  parentFolderId: null,
  sizeBytes: 870,
  labels: [],
  metadata: {},
  uploadStatus: "active",
  createdAt: "2026-05-21T18:28:00.000Z",
} as unknown as ProjectFile;

async function renderList(
  root: ReturnType<typeof setupDom>["root"],
  files: ProjectFile[] = [FILE],
  onDeleteFile: (id: string) => Promise<boolean> = async () => true,
) {
  await act(async () => {
    root.render(
      <ProjectListView
        projectId="project-1"
        files={files}
        folders={[]}
        pendingGenerations={[]}
        selectedFile={null}
        selectedFileGeneration={null}
        canEdit
        onAddFile={() => {}}
        onAddFolder={() => {}}
        onOpenFile={() => {}}
        onOpenTask={() => {}}
        onMoveFile={() => {}}
        onRenameFile={() => {}}
        onDeleteFile={onDeleteFile}
        onClosePreview={() => {}}
        onRenameFolder={() => {}}
        onDuplicateFolder={() => {}}
        onMoveFolder={() => {}}
        onDeleteFolder={() => {}}
      />,
    );
  });
}

function headerRow(container: Element): HTMLElement {
  const row = container.querySelector("thead tr") as HTMLElement | null;
  if (!row) throw new Error("header row is not in the tree");
  return row;
}

describe("ProjectListView column header", () => {
  it("keeps failed deletes selected through optimistic removal and blocks duplicate submission", async () => {
    const { root, container } = setupDom();
    let finish!: (deleted: boolean) => void;
    let calls = 0;
    const onDeleteFile = async () => {
      calls += 1;
      return new Promise<boolean>((resolve) => {
        finish = resolve;
      });
    };
    await renderList(root, [FILE], onDeleteFile);
    await act(async () => (container.querySelector("[aria-label='Select all items']") as HTMLElement).click());
    const deleteButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Delete");
    expect(deleteButton).toBeDefined();
    await act(async () => deleteButton?.click());
    const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "Delete selected");
    expect(confirm).toBeDefined();
    await act(async () => confirm?.click());
    await renderList(root, [], onDeleteFile);
    expect(headerRow(container).textContent).toContain("1 item selected");
    const busyButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Deleting…");
    expect(busyButton?.disabled).toBe(true);
    await act(async () => busyButton?.click());
    expect(calls).toBe(1);
    await renderList(root, [FILE], onDeleteFile);
    await act(async () => finish(false));
    expect(headerRow(container).textContent).toContain("1 item selected");
    expect(headerRow(container).textContent).toContain("Delete");
    await act(async () => root.unmount());
  });

  it("deletes both selected folders through useProjectWorkspace when refreshFiles settles after a render", async () => {
    const { root, container } = setupDom();
    const originalFetch = globalThis.fetch;
    const folders: ProjectFolder[] = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        parentFolderId: null,
        name: "Folder A",
        description: null,
        sortOrder: 0,
        shareToken: null,
        createdBy: null,
        createdAt: "2026-05-21T18:28:00.000Z",
        updatedAt: "2026-05-21T18:28:00.000Z",
        deletedAt: null,
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        projectId: "22222222-2222-4222-8222-222222222222",
        parentFolderId: null,
        name: "Folder B",
        description: null,
        sortOrder: 1,
        shareToken: null,
        createdBy: null,
        createdAt: "2026-05-21T18:28:00.000Z",
        updatedAt: "2026-05-21T18:28:00.000Z",
        deletedAt: null,
      },
    ];
    const deletedFolderUrls: string[] = [];
    const pendingRefreshFiles: Array<() => void> = [];
    let fileListCalls = 0;

    globalThis.fetch = mock((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "DELETE" && url.includes("/api/folders/")) {
        deletedFolderUrls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (method === "GET" && url.includes("/files")) {
        fileListCalls += 1;
        if (fileListCalls === 1) {
          return Promise.resolve(Response.json({ files: [], next_cursor: null }));
        }
        return new Promise<Response>((resolve) => {
          pendingRefreshFiles.push(() => resolve(Response.json({ files: [], next_cursor: null })));
        });
      }
      if (method === "GET" && url.includes("/folders")) {
        return Promise.resolve(Response.json({ folders }));
      }
      if (method === "GET" && url.includes("/teams/members")) {
        return Promise.resolve(Response.json({ members: [] }));
      }
      if (method === "GET" && url.includes("/api/projects/")) {
        return Promise.resolve(
          Response.json({
            project: {
              id: "22222222-2222-4222-8222-222222222222",
              collaborators: [],
            },
            activity: [],
          }),
        );
      }
      return Promise.resolve(Response.json({}));
    }) as unknown as typeof fetch;

    function Harness() {
      const ws = useProjectWorkspace("22222222-2222-4222-8222-222222222222", true);
      return (
        <ProjectListView
          projectId="22222222-2222-4222-8222-222222222222"
          files={ws.files}
          folders={ws.folders}
          pendingGenerations={[]}
          selectedFile={null}
          selectedFileGeneration={null}
          canEdit={ws.canEdit && ws.catalogReady}
          canDelete={ws.canEdit && ws.catalogReady}
          catalogReady={ws.catalogReady}
          onAddFile={ws.handleAddFile}
          onAddFolder={ws.handleAddFolder}
          onOpenFile={() => {}}
          onOpenTask={() => {}}
          onMoveFile={ws.handleReparentFile}
          onRenameFile={ws.handleRenameFile}
          onDeleteFile={ws.handleDeleteFile}
          onClosePreview={() => {}}
          onRenameFolder={ws.handleRenameFolder}
          onDuplicateFolder={ws.handleDuplicateFolder}
          onMoveFolder={ws.handleMoveFolder}
          onDeleteFolder={ws.handleDeleteFolder}
        />
      );
    }

    try {
      const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;
      Object.assign(globalThis, { localStorage: storage });
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { origin: "http://localhost" },
      });
      useFoldersStore.setState({ byProject: {}, loadingByProject: {}, errorByProject: {} });
      await act(async () => {
        root.render(<Harness />);
      });

      await act(async () => (container.querySelector("[aria-label='Select all items']") as HTMLElement).click());
      expect(headerRow(container).textContent).toContain("2 items selected");

      const deleteButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Delete");
      await act(async () => deleteButton?.click());
      const confirm = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "Delete selected",
      );
      // Confirm starts Folder A deletion -> DELETE /folders/A resolves -> refreshFiles() starts and sets filesLoading=true.
      await act(async () => confirm?.click());
      expect(deletedFolderUrls).toEqual(["/api/folders/11111111-1111-4111-8111-111111111111"]);
      expect(pendingRefreshFiles).toHaveLength(1);

      // Folder A's refreshFiles() settles after the render; Folder B's DELETE + refreshFiles() must then start.
      await act(async () => {
        pendingRefreshFiles.shift()?.();
      });
      expect(deletedFolderUrls).toEqual([
        "/api/folders/11111111-1111-4111-8111-111111111111",
        "/api/folders/33333333-3333-4333-8333-333333333333",
      ]);
      expect(pendingRefreshFiles).toHaveLength(1);

      // Folder B's refreshFiles() settles so both folder deletions finish end-to-end.
      await act(async () => {
        pendingRefreshFiles.shift()?.();
      });
      expect(fileListCalls).toBe(3);
      expect(useFoldersStore.getState().byProject["22222222-2222-4222-8222-222222222222"]).toEqual([]);
      expect(container.textContent).toContain("No files yet.");
    } finally {
      globalThis.fetch = originalFetch;
      await act(async () => root.unmount());
    }
  });

  it("keeps a failed folder delete selected when the folder deletion handler catches and rolls back", async () => {
    const { root, container } = setupDom();
    const folder: ProjectFolder = {
      id: "11111111-1111-4111-8111-111111111111",
      projectId: "project-1",
      parentFolderId: null,
      name: "Folder A",
      description: null,
      sortOrder: 0,
      shareToken: null,
      createdBy: null,
      createdAt: "2026-05-21T18:28:00.000Z",
      updatedAt: "2026-05-21T18:28:00.000Z",
      deletedAt: null,
    };
    let finishFolderDelete!: (deleted: boolean) => void;
    const onDeleteFolder = () =>
      new Promise<boolean>((resolve) => {
        finishFolderDelete = resolve;
      });

    await act(async () => {
      root.render(
        <ProjectListView
          projectId="project-1"
          files={[]}
          folders={[folder]}
          pendingGenerations={[]}
          selectedFile={null}
          selectedFileGeneration={null}
          canEdit
          onAddFile={() => {}}
          onAddFolder={() => {}}
          onOpenFile={() => {}}
          onOpenTask={() => {}}
          onMoveFile={() => {}}
          onRenameFile={() => {}}
          onDeleteFile={async () => true}
          onClosePreview={() => {}}
          onRenameFolder={() => {}}
          onDuplicateFolder={() => {}}
          onMoveFolder={() => {}}
          onDeleteFolder={onDeleteFolder}
        />,
      );
    });

    await act(async () => (container.querySelector("[aria-label='Select all items']") as HTMLElement).click());
    expect(headerRow(container).textContent).toContain("1 item selected");

    const deleteButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "Delete");
    await act(async () => deleteButton?.click());
    const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "Delete selected");
    await act(async () => confirm?.click());

    // Simulate useProjectWorkspace.handleDeleteFolder catching the failed DELETE
    // and returning false while useFoldersStore rolls the folder back into `folders`.
    await act(async () => finishFolderDelete(false));

    expect(headerRow(container).textContent).toContain("1 item selected");
    expect(headerRow(container).textContent).toContain("Delete");
    await act(async () => root.unmount());
  });

  it("is a column header with nothing selected, not a blank strip", async () => {
    const { root, container } = setupDom();
    await renderList(root);
    const row = headerRow(container);

    expect(row.textContent).toContain("Name");
    expect(row.textContent).toContain("Modified");
    expect(container.querySelector("[aria-label='Select all items']")).not.toBeNull();

    // Select-all sits in the same column as the row checkboxes, so it is above
    // the boxes it controls rather than floating at the other end of the row.
    // Select-all has to sit in the same column as the row checkboxes — the
    // column index, not a fixed position, is the invariant: it has moved once
    // already and the two must travel together.
    const headerCells = [...row.children];
    const bodyCells = [...(container.querySelector("tbody tr")?.children ?? [])];
    const headerIndex = headerCells.findIndex((cell) => cell.querySelector("[aria-label='Select all items']"));
    const bodyIndex = bodyCells.findIndex((cell) => cell.querySelector("[aria-label='Select file brief.md']"));
    expect(headerIndex).toBeGreaterThanOrEqual(0);
    expect(bodyIndex).toBe(headerIndex);
    // `th` and `td` differ in their base class; the width class has to match or
    // the two columns drift apart.
    const width = (node: Element | undefined) =>
      (node?.className ?? "")
        .split(/\s+/)
        .filter((token) => token !== "cn-table-head" && token !== "cn-table-cell")
        .join(" ");
    expect(width(headerCells[headerIndex])).toBe(width(bodyCells[bodyIndex]));

    await act(async () => root.unmount());
  });

  it("swaps the same fixed-height row to the bulk actions once a row is ticked", async () => {
    const { root, container } = setupDom();
    await renderList(root);
    const idleHeight = headerRow(container).className;

    const selectAll = container.querySelector("[aria-label='Select all items']") as HTMLElement | null;
    if (!selectAll) throw new Error("select-all is not in the tree");
    await act(async () => {
      selectAll.click();
    });

    const row = headerRow(container);
    expect(row.textContent).toContain("1 item selected");
    expect(row.textContent).toContain("Move");
    expect(row.textContent).toContain("Delete");
    expect(row.textContent).toContain("Clear");
    // Same height class in both states: swapping in the actions cannot move the
    // list, which is the failure this row exists to prevent.
    expect(row.className).toBe(idleHeight);
    expect(container.querySelector("[aria-label='Clear selection']")).not.toBeNull();

    await act(async () => root.unmount());
  });
});
