import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../api/files";
import type { ProjectPathTarget } from "../../lib/project-path-resolver";
import { useFilesNavStore } from "../../stores/files-nav-store";
import { useFoldersStore } from "../../stores/folders-store";

const resolveProjectPath = mock(
  async (_projectId: string, _path: string): Promise<ProjectPathTarget> => ({
    kind: "missing",
  }),
);
const peekProjectPath = mock((_projectId: string, _path: string): ProjectPathTarget | undefined => undefined);
const toastError = mock((_message: string) => undefined);

const realResolver = { ...(await import("../../lib/project-path-resolver")) };
const realSonner = { ...(await import("sonner")) };
let mocksActive = false;
beforeAll(() => {
  mocksActive = true;
});
afterAll(() => {
  mocksActive = false;
});
mock.module(new URL("../../lib/project-path-resolver.ts", import.meta.url).pathname, () => ({
  ...realResolver,
  resolveProjectPath: (...args: Parameters<typeof realResolver.resolveProjectPath>) =>
    mocksActive ? resolveProjectPath(...args) : realResolver.resolveProjectPath(...args),
  peekProjectPath: (...args: Parameters<typeof realResolver.peekProjectPath>) =>
    mocksActive ? peekProjectPath(...args) : realResolver.peekProjectPath(...args),
}));
mock.module("sonner", () => ({
  ...realSonner,
  toast: {
    ...realSonner.toast,
    error: (...args: Parameters<typeof realSonner.toast.error>) =>
      mocksActive ? toastError(String(args[0])) : realSonner.toast.error(...args),
  },
}));

import { buildChatFolderNavigationIntentKey, useChatFolderNavigation } from "../use-chat-folder-navigation";

const PROJECT_ID = "project-1";
let mountedRoot: Root | null = null;
const GLOBAL_KEYS = ["document", "window", "HTMLElement", "Element", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const;
const originalGlobals = new Map(
  GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
);

function restoreGlobals(): void {
  for (const key of GLOBAL_KEYS) {
    const descriptor = originalGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
}

const projectFile = (id: string, name: string, parentFolderId: string | null): ProjectFile => ({
  id,
  projectId: PROJECT_ID,
  parentFolderId,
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
});

function mountProbe(knownFilePaths: ReadonlySet<string> = new Set()) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  const setMode = mock((_mode: string) => undefined);

  function Probe() {
    const navigation = useChatFolderNavigation({
      taskId: "task-1",
      projectId: PROJECT_ID,
      navigationIntentKey: buildChatFolderNavigationIntentKey("chat", null),
      files: [],
      filesSettledProjectId: null,
      knownFilePaths,
      canLeaveVideoMode: async () => true,
      setMode: setMode as never,
      setSelectorPath: mock(() => undefined) as never,
      updatePanelRouteState: mock(() => undefined),
    });
    return (
      <div>
        <span
          data-kind={navigation.workspaceTargetKind("chat/output.txt")}
          data-parent-kind={navigation.workspaceTargetKind("chat")}
          data-resolving={navigation.resolvingPath ?? ""}
        />
        <button type="button" onClick={() => navigation.handleChatFilesTargetClick("docs/specs/a.md")}>
          real
        </button>
        <button type="button" onClick={() => navigation.handleChatFilesTargetClick("site/pages/index.html")}>
          virtual
        </button>
        <button type="button" onClick={() => navigation.handleChatFilesTargetClick("missing.txt")}>
          missing
        </button>
      </div>
    );
  }
  act(() => mountedRoot?.render(<Probe />));
  return { container, setMode };
}

beforeEach(() => {
  resolveProjectPath.mockReset();
  peekProjectPath.mockReset();
  toastError.mockClear();
  peekProjectPath.mockReturnValue(undefined);
  useFilesNavStore.getState().reset();
  useFoldersStore.setState({ byProject: {}, loadingByProject: {}, errorByProject: {} });
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  restoreGlobals();
});

describe("useChatFolderNavigation", () => {
  const folderTarget = {
    kind: "folder" as const,
    location: { projectId: PROJECT_ID, realFolderId: null, virtualPath: ["docs"] },
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
      resolve = resolvePromise;
    });
    return { promise, resolve };
  }

  function mountNavigationProbe({
    navigationIntentKey,
    canLeaveVideoMode = async () => true,
    updatePanelRouteState = mock(() => undefined),
  }: {
    navigationIntentKey: string;
    canLeaveVideoMode?: () => Promise<boolean>;
    updatePanelRouteState?: ReturnType<typeof mock>;
  }) {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);
    const setMode = mock((_mode: string) => undefined);
    const setSelectorPath = mock((_path: string | null) => undefined);

    function Probe({ intentKey }: { intentKey: string }) {
      const navigation = useChatFolderNavigation({
        taskId: "task-1",
        projectId: PROJECT_ID,
        navigationIntentKey: intentKey,
        files: [],
        filesSettledProjectId: null,
        canLeaveVideoMode,
        setMode: setMode as never,
        setSelectorPath: setSelectorPath as never,
        updatePanelRouteState,
      });
      return (
        <button type="button" onClick={() => navigation.handleChatFilesTargetClick("docs")}>
          Open
        </button>
      );
    }

    const render = (intentKey = navigationIntentKey) => act(() => mountedRoot?.render(<Probe intentKey={intentKey} />));
    render();
    return { container, setMode, setSelectorPath, updatePanelRouteState, render };
  }

  test("does not let a queued folder open override a newer same-mode Preview file selection", async () => {
    const pending = deferred<ProjectPathTarget>();
    resolveProjectPath.mockReturnValue(pending.promise);
    const updateRouteState = mock(() => undefined);
    const { container, setMode, render } = mountNavigationProbe({
      navigationIntentKey: buildChatFolderNavigationIntentKey("preview", "old.html"),
      updatePanelRouteState: updateRouteState,
    });
    await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
    await act(async () => {
      render(buildChatFolderNavigationIntentKey("preview", "newer.html"));
      await Promise.resolve();
    });
    await act(async () => {
      pending.resolve(folderTarget);
      await Promise.resolve();
    });
    expect(setMode).not.toHaveBeenCalled();
    expect(updateRouteState).not.toHaveBeenCalled();
  });

  test("does not let a queued folder open override newer Files navigation", async () => {
    const pending = deferred<ProjectPathTarget>();
    resolveProjectPath.mockReturnValue(pending.promise);
    const updateRouteState = mock(() => undefined);
    const { container, setMode } = mountNavigationProbe({
      navigationIntentKey: buildChatFolderNavigationIntentKey("files", null),
      updatePanelRouteState: updateRouteState,
    });
    await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
    await act(async () => {
      useFilesNavStore.getState().navigateToVirtualPath(PROJECT_ID, null, ["newer"]);
    });
    pending.resolve(folderTarget);
    await act(async () => {
      await Promise.resolve();
    });
    expect(setMode).not.toHaveBeenCalled();
    expect(updateRouteState).not.toHaveBeenCalled();
  });

  test("opens the folder through the panel route writer", async () => {
    resolveProjectPath.mockResolvedValue(folderTarget);
    const updateRouteState = mock(() => undefined);
    const { container, setMode, setSelectorPath } = mountNavigationProbe({
      navigationIntentKey: buildChatFolderNavigationIntentKey("chat", null),
      updatePanelRouteState: updateRouteState,
    });
    await act(async () => {
      (container.querySelector("button") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(updateRouteState).toHaveBeenCalledWith({ mode: "files", filePath: null });
    expect(setMode).toHaveBeenCalledWith("files");
    expect(setSelectorPath).toHaveBeenCalledWith(null);
  });

  test("does not navigate when leaving video mode is denied", async () => {
    const pending = deferred<ProjectPathTarget>();
    resolveProjectPath.mockReturnValue(pending.promise);
    const updateRouteState = mock(() => undefined);
    const canLeaveVideoMode = mock(async () => false);
    const { container, setMode, setSelectorPath } = mountNavigationProbe({
      navigationIntentKey: buildChatFolderNavigationIntentKey("chat", null),
      canLeaveVideoMode,
      updatePanelRouteState: updateRouteState,
    });
    await act(async () => {
      (container.querySelector("button") as HTMLButtonElement).click();
    });
    await act(async () => {
      pending.resolve(folderTarget);
      await Promise.resolve();
    });
    expect(canLeaveVideoMode).toHaveBeenCalled();
    expect(setMode).not.toHaveBeenCalled();
    expect(setSelectorPath).not.toHaveBeenCalled();
    expect(updateRouteState).not.toHaveBeenCalled();
  });

  test("keeps chat-written files pending while recognizing their parent folders", () => {
    const { container } = mountProbe(new Set(["chat/output.txt"]));
    expect(container.querySelector("span")?.getAttribute("data-kind")).toBe("pending");
    expect(container.querySelector("span")?.getAttribute("data-parent-kind")).toBe("folder");
    expect(resolveProjectPath).toHaveBeenCalledTimes(0);
  });

  test("opens files inside real and virtual folders from tap-time resolution", async () => {
    const real = projectFile("real-file", "a.md", "specs");
    const virtual = projectFile("virtual-file", "pages/index.html", "site");
    resolveProjectPath.mockImplementation(async (_projectId, path) =>
      path.startsWith("docs")
        ? { kind: "file", file: real, location: { projectId: PROJECT_ID, realFolderId: "specs", virtualPath: [] } }
        : {
            kind: "file",
            file: virtual,
            location: { projectId: PROJECT_ID, realFolderId: "site", virtualPath: ["pages"] },
          },
    );
    const { container, setMode } = mountProbe();
    const buttons = container.querySelectorAll("button");
    await act(async () => {
      (buttons[0] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(useFilesNavStore.getState().location).toEqual({
      projectId: PROJECT_ID,
      realFolderId: "specs",
      virtualPath: [],
    });
    expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: PROJECT_ID, fileId: "real-file" });
    await act(async () => {
      (buttons[1] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(useFilesNavStore.getState().location).toEqual({
      projectId: PROJECT_ID,
      realFolderId: "site",
      virtualPath: ["pages"],
    });
    expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: PROJECT_ID, fileId: "virtual-file" });
    expect(setMode).toHaveBeenCalledTimes(2);
  });

  test("reports a missing path and always clears its busy state", async () => {
    resolveProjectPath.mockResolvedValue({ kind: "missing" });
    const { container, setMode } = mountProbe();
    await act(async () => {
      (container.querySelectorAll("button")[2] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(toastError).toHaveBeenCalledWith("File not found");
    expect(container.querySelector("span")?.getAttribute("data-resolving")).toBe("");
    expect(setMode).not.toHaveBeenCalled();
  });

  describe("the open folder lives in the address", () => {
    const LINKED = "Awesomic Supernova - Final/exports";
    const OTHER = "Awesomic Supernova - Taglines";
    const linkedLocation = {
      projectId: PROJECT_ID,
      realFolderId: null,
      virtualPath: ["Awesomic Supernova - Final", "exports"],
    };
    // Files is open, so its catalog is loaded and names both folders.
    const files = [
      projectFile("song", `${LINKED}/04-rising-forest.mp3`, null),
      projectFile("taglines", `${OTHER}/index.html`, null),
    ];

    function FolderProbe(props: { routeFolderPath: string | null; replace: (path: string | null) => void }) {
      useChatFolderNavigation({
        taskId: "task-1",
        projectId: PROJECT_ID,
        navigationIntentKey: buildChatFolderNavigationIntentKey("files", null),
        files,
        filesSettledProjectId: PROJECT_ID,
        canLeaveVideoMode: async () => true,
        setMode: mock(() => undefined) as never,
        setSelectorPath: mock(() => undefined) as never,
        updatePanelRouteState: mock(() => undefined),
        filesViewOpen: true,
        routeFolderPath: props.routeFolderPath,
        replaceRouteFolderPath: props.replace,
      });
      return null;
    }

    function mountFolderProbe(props: { routeFolderPath: string | null; replace: (path: string | null) => void }) {
      const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
      Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
      const container = document.getElementById("root");
      if (!container) throw new Error("missing root");
      mountedRoot = createRoot(container);
      return act(async () => {
        mountedRoot?.render(<FolderProbe {...props} />);
        await Promise.resolve();
      });
    }

    beforeEach(() => {
      useFoldersStore.setState({ byProject: { [PROJECT_ID]: [] }, loadingByProject: {}, errorByProject: {} });
    });

    test("opens the folder a Files link names", async () => {
      resolveProjectPath.mockResolvedValue({ kind: "folder", location: linkedLocation });
      await mountFolderProbe({ routeFolderPath: LINKED, replace: mock(() => undefined) });

      expect(resolveProjectPath).toHaveBeenCalledWith(PROJECT_ID, LINKED, expect.anything());
      expect(useFilesNavStore.getState().location).toEqual(linkedLocation);
    });

    test("writes the folder the person opens into the address", async () => {
      const replace = mock((_path: string | null) => undefined);
      await mountFolderProbe({ routeFolderPath: null, replace });
      await act(async () => {
        useFilesNavStore.getState().navigateToVirtualPath(PROJECT_ID, null, linkedLocation.virtualPath);
      });

      expect(replace).toHaveBeenLastCalledWith(LINKED);
    });

    test("does not replace a link's folder with the remembered one while the link's folder opens", async () => {
      useFilesNavStore.getState().bindProject(PROJECT_ID);
      useFilesNavStore.getState().navigateToVirtualPath(PROJECT_ID, null, [OTHER]);
      resolveProjectPath.mockResolvedValue({ kind: "folder", location: linkedLocation });
      const replace = mock((_path: string | null) => undefined);
      await mountFolderProbe({ routeFolderPath: LINKED, replace });
      await act(async () => {
        await Promise.resolve();
      });

      expect(replace.mock.calls.map(([path]) => path)).not.toContain(OTHER);
      expect(useFilesNavStore.getState().location?.virtualPath).toEqual(linkedLocation.virtualPath);
    });

    test("follows the person's own Files navigation when they move before a link's folder opens", async () => {
      let finish: (target: ProjectPathTarget) => void = () => undefined;
      resolveProjectPath.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      const replace = mock((_path: string | null) => undefined);
      await mountFolderProbe({ routeFolderPath: LINKED, replace });
      await act(async () => {
        useFilesNavStore.getState().navigateToVirtualPath(PROJECT_ID, null, [OTHER]);
      });
      await act(async () => {
        finish({ kind: "folder", location: linkedLocation });
        await Promise.resolve();
      });

      expect(useFilesNavStore.getState().location?.virtualPath).toEqual([OTHER]);
      expect(replace).toHaveBeenLastCalledWith(OTHER);
    });
  });
});
