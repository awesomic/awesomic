import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../api/files";
import { useFilesNavStore } from "../../stores/files-nav-store";
import { type FilesViewMode, useFilesViewStore } from "../../stores/files-view-store";
import { useFocusedFileRequest } from "../use-focused-file-request";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = "project-1";
const FILE = { id: "file-1", projectId: PROJECT_ID } as ProjectFile;
let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useFilesNavStore.getState().reset();
});

function View({ view, open }: { view: FilesViewMode; open: (file: ProjectFile) => void }) {
  useFocusedFileRequest(PROJECT_ID, view, [FILE], true, open);
  return null;
}

describe("useFocusedFileRequest", () => {
  // Files keeps a visited view mounted behind `hidden`, and the grid renders
  // first, so without the view check the hidden grid took the request.
  it("lets only the view the user is looking at take the request when both are mounted", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);
    const openInGrid = mock((_file: ProjectFile) => undefined);
    const openInList = mock((_file: ProjectFile) => undefined);
    useFilesViewStore.getState().setView("list");
    useFilesNavStore.getState().bindProject(PROJECT_ID);
    useFilesNavStore.getState().focusFile(PROJECT_ID, FILE.id);

    await act(async () => {
      mountedRoot?.render(
        <>
          <View view="grid" open={openInGrid} />
          <View view="list" open={openInList} />
        </>,
      );
    });

    expect(openInGrid).not.toHaveBeenCalled();
    expect(openInList).toHaveBeenCalledWith(FILE);
    expect(useFilesNavStore.getState().focusedFile).toBeNull();
  });
});
