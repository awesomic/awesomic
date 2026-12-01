import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";
import * as filesApi from "../../../api/files";
import type { ProjectPathTarget } from "../../../lib/project-path-resolver";

const listAllFiles = spyOn(filesApi, "listAllFiles").mockResolvedValue([]);
const listFiles = spyOn(filesApi, "listFiles").mockResolvedValue({ files: [], total: 0 });

const listFileVersions = mock(async (_fileId: string) => [
  { versionNumber: 2, createdAt: "2026-10-22T12:00:00.000Z", sizeBytes: 2, checksumSha256: null, changeNote: null },
  { versionNumber: 1, createdAt: "2026-10-21T12:00:00.000Z", sizeBytes: 1, checksumSha256: null, changeNote: null },
]);
const realFileVersions = { ...(await import("../../../api/file-versions")) };

const resolveProjectPath = mock(
  async (_projectId: string, _path: string): Promise<ProjectPathTarget> => ({ kind: "missing" }),
);
const realResolver = { ...(await import("../../../lib/project-path-resolver")) };

function Wrapper({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}
const realUi = { ...(await import("../../ui")) };
let mocksActive = false;
beforeAll(() => {
  mocksActive = true;
});
mock.module(new URL("../../../api/file-versions.ts", import.meta.url).pathname, () => ({
  ...realFileVersions,
  listFileVersions: (...args: Parameters<typeof realFileVersions.listFileVersions>) =>
    mocksActive ? listFileVersions(...args) : realFileVersions.listFileVersions(...args),
}));
mock.module(new URL("../../../lib/project-path-resolver.ts", import.meta.url).pathname, () => ({
  ...realResolver,
  resolveProjectPath: (...args: Parameters<typeof realResolver.resolveProjectPath>) =>
    mocksActive ? resolveProjectPath(...args) : realResolver.resolveProjectPath(...args),
}));
mock.module(new URL("../../ui/index.ts", import.meta.url).pathname, () => ({
  ...realUi,
  DropdownMenu: (props: React.ComponentProps<typeof realUi.DropdownMenu>) =>
    createElement(mocksActive ? Wrapper : realUi.DropdownMenu, props),
  DropdownMenuContent: (props: React.ComponentProps<typeof realUi.DropdownMenuContent>) =>
    createElement(mocksActive ? Wrapper : realUi.DropdownMenuContent, props),
  DropdownMenuItem: (props: React.ComponentProps<typeof realUi.DropdownMenuItem>) =>
    createElement(mocksActive ? Wrapper : realUi.DropdownMenuItem, props),
  DropdownMenuTrigger: (props: React.ComponentProps<typeof realUi.DropdownMenuTrigger>) =>
    mocksActive
      ? createElement("button", { ...props, type: "button" })
      : createElement(realUi.DropdownMenuTrigger, props),
}));

const { SessionVersionPicker } = await import("../SessionVersionPicker");

function file(): ProjectFile {
  return {
    id: "file-42",
    projectId: "project-1",
    parentFolderId: "folder-1",
    kind: "generated_artifact",
    name: "index.html",
    mimeType: "text/html",
    sizeBytes: 2,
    storagePath: null,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-2",
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-10-21T12:00:00.000Z",
    updatedAt: "2026-10-22T12:00:00.000Z",
    deletedAt: null,
  };
}

let root: Root;
let host: HTMLElement;
const GLOBAL_KEYS = ["document", "window", "HTMLElement", "SVGElement", "Event", "IS_REACT_ACT_ENVIRONMENT"] as const;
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

beforeEach(() => {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: parsed.document,
    window: parsed.window,
    HTMLElement: parsed.window.HTMLElement,
    SVGElement: parsed.window.SVGElement,
    Event: parsed.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  host = parsed.document.getElementById("root") as HTMLElement;
  root = createRoot(host);
  listAllFiles.mockClear();
  listFiles.mockClear();
  listFileVersions.mockClear();
  resolveProjectPath.mockReset();
  resolveProjectPath.mockResolvedValue({ kind: "missing" });
});

afterEach(async () => {
  await act(async () => root.unmount());
  restoreGlobals();
});

afterAll(() => {
  mocksActive = false;
  listAllFiles.mockRestore();
  listFiles.mockRestore();
});

async function renderPicker(): Promise<void> {
  await act(async () => {
    root.render(
      <SessionVersionPicker
        projectId="project-1"
        filePath="pages/index.html"
        activeVersion={null}
        onSelectVersion={() => undefined}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("SessionVersionPicker", () => {
  test("resolves one file path without loading the catalog, then renders its versions", async () => {
    resolveProjectPath.mockResolvedValue({
      kind: "file",
      file: file(),
      location: { projectId: "project-1", realFolderId: "folder-1", virtualPath: [] },
    });

    await renderPicker();

    expect(resolveProjectPath).toHaveBeenCalledTimes(1);
    expect(resolveProjectPath).toHaveBeenCalledWith("project-1", "pages/index.html");
    expect(listFileVersions).toHaveBeenCalledTimes(1);
    expect(listFileVersions).toHaveBeenCalledWith("file-42");
    expect(listAllFiles).toHaveBeenCalledTimes(0);
    expect(listFiles).toHaveBeenCalledTimes(0);
    expect(host.textContent).toContain("v2");
  });

  test("renders nothing when the path is missing", async () => {
    await renderPicker();

    expect(resolveProjectPath).toHaveBeenCalledTimes(1);
    expect(listFileVersions).toHaveBeenCalledTimes(0);
    expect(host.textContent).toBe("");
  });
});
