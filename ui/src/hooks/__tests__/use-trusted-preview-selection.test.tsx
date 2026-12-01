import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ArtifactDiscoveryResponse } from "../../api/artifact-discovery";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

const toastErrorMock = mock(() => undefined);
mock.module("sonner", () => ({ toast: { error: toastErrorMock } }));

installStoragePolyfills();
const { useTrustedPreviewSelection } = await import("../use-trusted-preview-selection");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_DISCOVERY = {
  previews: [],
  items: [],
} as unknown as ArtifactDiscoveryResponse;
const EMPTY_FILES = new Map();
let mountedRoot: Root | null = null;
// A file-list read (the project search after a chat-link miss) gets a real,
// empty list by default. An empty 206 body fails to parse, and the API client
// retries that read 300ms, 900ms and 2700ms later, inside a later test's fetch
// count.
const defaultFetch = async (input: unknown) =>
  FILE_LIST_PATH.test(new URL(String(input), "http://localhost").pathname)
    ? fileListResponse([])
    : new Response("", { status: 206 });
const fetchMock = mock(defaultFetch);
(globalThis as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  fetchMock.mockReset();
  toastErrorMock.mockReset();
  fetchMock.mockImplementation(defaultFetch);
});

test("opens the unique active exact-case image basename match before the bare name", async () => {
  const files = new Map([
    ["write-1", { path: "images/Hero.PNG", size: 10, mimeType: "image/png", deletedAt: null, seq: 1 }],
  ]);
  const { render, result, openedPaths } = setup(undefined, { files });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("Hero.PNG");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(requestedFilePaths()).toEqual(["images/Hero.PNG"]);
  expect(openedPaths).toEqual(["images/Hero.PNG"]);
});

test("opens the bounded images fallback when no active path matches", async () => {
  fetchMock
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => new Response("", { status: 206 }));
  const { render, result, openedPaths } = setup(undefined, { selectedPath: "images/hero.png" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("hero.png");
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["hero.png", "images/hero.png"]);
  expect(listedSessionIds()).toEqual([]);
  expect(openedPaths).toEqual(["images/hero.png"]);
});

test("opens the same-named file in the folder the reply named", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 206 }));
  const { render, result, openedPaths } = setup(undefined, {
    selectedPath: "videos/deep-scripts/01-intro/SCRIPT.md",
  });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("01-intro/SCRIPT.md", { replyFolders: ["videos/deep-scripts"] });
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["videos/deep-scripts/01-intro/SCRIPT.md"]);
  expect(listedSessionIds()).toEqual([]);
  expect(openedPaths).toEqual(["videos/deep-scripts/01-intro/SCRIPT.md"]);
});

test("a reply's bare link opens its folder's file even when another chat wrote one at the root", async () => {
  // Every probe finds a file (the default fetch), so both index.html files exist:
  // the reply's folder answers first and the root file is never probed.
  const { render, result, openedPaths } = setup(undefined, { selectedPath: "reports/user-journeys/index.html" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("index.html", { replyFolders: ["reports/user-journeys"] });
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["reports/user-journeys/index.html"]);
  expect(openedPaths).toEqual(["reports/user-journeys/index.html"]);
});

test("a bare link opens the file this chat wrote, not a same-named root file", async () => {
  const files = new Map([
    ["one", { path: "reports/user-journeys/index.html", size: 1, mimeType: "text/html", deletedAt: null, seq: 1 }],
  ]);
  const { render, result, openedPaths } = setup(undefined, { files });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("index.html");
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["reports/user-journeys/index.html"]);
  expect(openedPaths).toEqual(["reports/user-journeys/index.html"]);
});

test("another chat's root file in discovery does not hide the file this chat wrote", async () => {
  const files = new Map([
    ["one", { path: "reports/user-journeys/index.html", size: 1, mimeType: "text/html", deletedAt: null, seq: 1 }],
  ]);
  const discovery = {
    ...EMPTY_DISCOVERY,
    previews: [{ path: "index.html", kind: "single" as const }],
  } as ArtifactDiscoveryResponse;
  const { render, result, openedPaths } = setup(undefined, { files, discovery });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("index.html");
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["reports/user-journeys/index.html"]);
  expect(openedPaths).toEqual(["reports/user-journeys/index.html"]);
});

test("a post-write open (a Preview address) opens the exact path it names first", async () => {
  const files = new Map([
    ["one", { path: "reports/x/index.html", size: 1, mimeType: "text/html", deletedAt: null, seq: 1 }],
  ]);
  const { render, result, openedPaths } = setup(undefined, { files, selectedPath: "index.html" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("index.html", { waitForReady: true, replyFolders: ["reports/x"] });
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["index.html"]);
  expect(openedPaths).toEqual(["index.html"]);
});

test("a picked image path probes only that path, never a same-named image elsewhere", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
  const files = new Map([
    ["one", { path: "images/hero.png", size: 1, mimeType: "image/png", deletedAt: null, seq: 1 }],
  ]);
  const { render, result, openedPaths } = setup(undefined, { files });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("hero.png", { exactPath: true });
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["hero.png"]);
  expect(listedSessionIds()).toEqual([]);
  expect(openedPaths).toEqual([]);
});

test("a link whose path as written is the only match still opens it", async () => {
  fetchMock
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => new Response("", { status: 206 }));
  const { render, result, openedPaths } = setup(undefined, { selectedPath: "index.html" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("index.html", { replyFolders: ["reports/user-journeys"] });
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["reports/user-journeys/index.html", "index.html"]);
  expect(openedPaths).toEqual(["index.html"]);
});

test("opens the one project file a bare name names from another folder", async () => {
  fetchMock
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => fileListResponse(["brief.md", "flyers/hero.png"]))
    .mockImplementationOnce(async () => new Response("", { status: 206 }));
  const { render, result, openedPaths } = setup(undefined, { selectedPath: "flyers/hero.png" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("hero.png");
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["hero.png", "images/hero.png", "flyers/hero.png"]);
  expect(listedSessionIds()).toEqual(["session-a"]);
  expect(openedPaths).toEqual(["flyers/hero.png"]);
  expect(result.current).toMatchObject({
    allowUnlistedSelectedPath: true,
    previewSessionId: "session-a",
  });
});

test("does not choose between duplicate active basename matches", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
  const files = new Map([
    ["one", { path: "images/hero.png", size: 1, mimeType: "image/png", deletedAt: null, seq: 1 }],
    ["two", { path: "assets/hero.png", size: 1, mimeType: "image/png", deletedAt: null, seq: 2 }],
  ]);
  const { render, result, openedPaths } = setup(undefined, { files });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("hero.png");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(requestedFilePaths()).toEqual(["hero.png"]);
  expect(openedPaths).toEqual([]);
});

test("does not probe a resolved path that the active file projection marks deleted", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
  const files = new Map([
    [
      "deleted",
      {
        path: "images/hero.png",
        size: 1,
        mimeType: "image/png",
        deletedAt: "2026-08-04T00:00:00.000Z",
        seq: 2,
      },
    ],
  ]);
  const discovery = {
    ...EMPTY_DISCOVERY,
    previews: [{ path: "images/hero.png", kind: "single" as const }],
  } as ArtifactDiscoveryResponse;
  const { render, result } = setup(undefined, { files, discovery });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("hero.png");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(requestedFilePaths()).toEqual(["hero.png"]);
});

test("reports the actual final fallback path when the image is truly missing", async () => {
  fetchMock
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => fileListResponse(["images/other.png"]));
  const { render, result } = setup();
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("missing.png");
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["missing.png", "images/missing.png"]);
  expect(listedSessionIds()).toEqual(["session-a"]);
  expect(toastErrorMock).toHaveBeenCalledWith("Couldn't open images/missing.png: file not found.");
});

test("a picked path opens only as named and never searches the project", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
  const { render, result, openedPaths } = setup();
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.openPreviewPath("site/index.html");
    await settle();
  });

  expect(requestedFilePaths()).toEqual(["site/index.html"]);
  expect(listedSessionIds()).toEqual([]);
  expect(openedPaths).toEqual([]);
  expect(toastErrorMock).toHaveBeenCalledWith("Couldn't open site/index.html: file not found.");
});

test("searches and probes an archived source session's own files", async () => {
  fetchMock
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => new Response("", { status: 404 }))
    .mockImplementationOnce(async () => fileListResponse(["exports/archive.png"]))
    .mockImplementationOnce(async () => new Response("", { status: 206 }));
  const { render, result, openedPaths } = setup(undefined, { selectedPath: "exports/archive.png" });
  await render({ sessionId: "session-current", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("archive.png", "session-archived");
    await settle();
  });

  expect(requestedSessionIds()).toEqual(["session-archived", "session-archived", "session-archived"]);
  expect(listedSessionIds()).toEqual(["session-archived"]);
  expect(openedPaths).toEqual(["exports/archive.png"]);
  expect(result.current?.previewSessionId).toBe("session-archived");
});

for (const status of [401, 403, 500]) {
  test(`does not try an image fallback after a ${status} response`, async () => {
    fetchMock.mockImplementationOnce(async () => new Response("", { status }));
    const { render, result } = setup();
    await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
    await act(async () => {
      result.current?.handleChatFileClick("hero.png");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requestedFilePaths()).toEqual(["hero.png"]);
  });
}

test("retains archived trust across provider rotation in the same access scope and clears it on access loss", async () => {
  const { render, result } = setup();
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
  await act(async () => {
    result.current?.handleChatFileClick("artifacts/archive.html", "session-archived");
    await Promise.resolve();
  });
  expect(result.current).toMatchObject({
    allowUnlistedSelectedPath: true,
    previewSessionId: "session-archived",
  });

  await render({ sessionId: "session-b", accessScopeKey: "task-a:user-a:1" });
  expect(result.current?.previewSessionId).toBe("session-archived");

  await render({ sessionId: "session-b", accessScopeKey: null });
  expect(result.current).toMatchObject({
    allowUnlistedSelectedPath: false,
    previewSessionId: null,
  });

  await render({ sessionId: "session-b", accessScopeKey: "task-a:user-a:1" });
  expect(result.current).toMatchObject({
    allowUnlistedSelectedPath: false,
    previewSessionId: "session-b",
  });
});

test("does not grant archived trust when a probe resolves after the principal scope changes", async () => {
  let resolveProbe: (exists: boolean) => void = () => {};
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveProbe = (exists) => resolve(new Response("", { status: exists ? 206 : 404 }));
      }),
  );
  const { render, result, openedPaths } = setup();
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
  act(() => result.current?.handleChatFileClick("artifacts/archive.html", "session-archived"));

  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-b:2" });
  await act(async () => {
    resolveProbe(true);
    await Promise.resolve();
  });

  expect(result.current?.allowUnlistedSelectedPath).toBe(false);
  expect(openedPaths).toEqual([]);
});

test("a Preview link's probe survives the chat's own session answering after it started", async () => {
  // A cold load of `?file=README.md&session=session-a`: the probe starts before the chat's
  // session lookup lands, and that lookup names the same session.
  let resolveProbe: (exists: boolean) => void = () => {};
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveProbe = (exists) => resolve(new Response("", { status: exists ? 206 : 404 }));
      }),
  );
  const { render, result, openedPaths } = setup();
  await render({ sessionId: null, accessScopeKey: "task-a:user-a:1" });
  act(() => result.current?.handleChatFileClick("README.md", { sourceSessionId: "session-a", waitForReady: true }));

  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
  await act(async () => {
    resolveProbe(true);
    await settle();
  });

  expect(openedPaths).toEqual(["README.md"]);
});

test("a Preview link naming an older session keeps its probe when the chat's latest session answers", async () => {
  let resolveProbe: (exists: boolean) => void = () => {};
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveProbe = (exists) => resolve(new Response("", { status: exists ? 206 : 404 }));
      }),
  );
  const { render, result, openedPaths } = setup();
  await render({ sessionId: null, accessScopeKey: "task-a:user-a:1" });
  act(() => result.current?.handleChatFileClick("README.md", { sourceSessionId: "session-old", waitForReady: true }));

  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
  await act(async () => {
    resolveProbe(true);
    await settle();
  });

  expect(openedPaths).toEqual(["README.md"]);
});

test("a probe for one session is dropped when the chat moves to another session", async () => {
  let resolveProbe: (exists: boolean) => void = () => {};
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveProbe = (exists) => resolve(new Response("", { status: exists ? 206 : 404 }));
      }),
  );
  const { render, result, openedPaths } = setup();
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
  act(() => result.current?.handleChatFileClick("README.md", { sourceSessionId: "session-a", waitForReady: true }));

  await render({ sessionId: "session-b", accessScopeKey: "task-a:user-a:1" });
  await act(async () => {
    resolveProbe(true);
    await settle();
  });

  expect(openedPaths).toEqual([]);
});

test("keeps an ordinary missing file local without denying task access", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
  const onAccessLoss = mock((_error: unknown) => true);
  const { render, result } = setup(onAccessLoss);
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("artifacts/private.html", "session-a");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onAccessLoss).not.toHaveBeenCalled();
  expect(requestedFilePaths()).toEqual(["artifacts/private.html"]);
});

test("keeps a not-yet-materialized post-write file in the bounded retry state", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
  const onAccessLoss = mock((_error: unknown) => true);
  const { render, result } = setup(onAccessLoss);
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("artifacts/pending.html", {
      sourceSessionId: "session-a",
      waitForReady: true,
    });
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onAccessLoss).not.toHaveBeenCalled();
  expect(result.current?.pendingFileOpen).toEqual({ kind: "opening", path: "artifacts/pending.html" });
});

test("reports a current-scope probe authorization failure to the task access owner", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 403 }));
  const onAccessLoss = mock((_error: unknown) => true);
  const { render, result } = setup(onAccessLoss);
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("artifacts/private.html", "session-a");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onAccessLoss).toHaveBeenCalledTimes(1);
  expect(onAccessLoss.mock.calls[0]?.[0]).toMatchObject({ status: 403 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("ignores a delayed probe authorization failure from an obsolete principal scope", async () => {
  let resolveProbe: () => void = () => {};
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveProbe = () => resolve(new Response("", { status: 403 }));
      }),
  );
  const onAccessLoss = mock((_error: unknown) => true);
  const { render, result } = setup(onAccessLoss);
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });
  act(() => result.current?.handleChatFileClick("artifacts/private.html", "session-a"));

  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-b:2" });
  await act(async () => {
    resolveProbe();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onAccessLoss).not.toHaveBeenCalled();
});

test("keeps a current-scope probe 500 local", async () => {
  fetchMock.mockImplementationOnce(async () => new Response("", { status: 500 }));
  const onAccessLoss = mock((_error: unknown) => true);
  const { render, result } = setup(onAccessLoss);
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.handleChatFileClick("artifacts/private.html", "session-a");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(onAccessLoss).not.toHaveBeenCalled();
});

test("opens a project file this chat never wrote through the authorized probe, then keeps it selected", async () => {
  // A page from Files or a link that this session's files and discovery do not list
  // (written by another chat, uploaded): opening it directly would leave it untrusted,
  // and the preview would fall back to the session's preferred file.
  const { render, result, openedPaths } = setup(undefined, { selectedPath: "site/about.html" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.openPreviewPath("site/about.html");
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(requestedFilePaths()).toEqual(["site/about.html"]);
  expect(requestedSessionIds()).toEqual(["session-a"]);
  expect(openedPaths).toEqual(["site/about.html"]);
  expect(result.current?.allowUnlistedSelectedPath).toBe(true);
});

test("opens a file the session already lists without probing", async () => {
  const files = new Map([
    ["write-1", { path: "site/index.html", size: 10, mimeType: "text/html", deletedAt: null, seq: 1 }],
  ]);
  const { render, result, openedPaths } = setup(undefined, { files, selectedPath: "site/index.html" });
  await render({ sessionId: "session-a", accessScopeKey: "task-a:user-a:1" });

  await act(async () => {
    result.current?.openPreviewPath("site/index.html");
    await Promise.resolve();
  });

  expect(requestedFilePaths()).toEqual([]);
  expect(openedPaths).toEqual(["site/index.html"]);
});

function setup(
  onAccessLoss?: (error: unknown) => boolean,
  workspace: {
    files?: ReadonlyMap<string, import("../../stores/chat-session-store").FileWriteEntry>;
    discovery?: ArtifactDiscoveryResponse;
    selectedPath?: string;
  } = {},
): {
  render: (props: { sessionId: string | null; accessScopeKey: string | null }) => Promise<void>;
  result: {
    current: ReturnType<typeof useTrustedPreviewSelection> | null;
  };
  openedPaths: string[];
} {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  const result: { current: ReturnType<typeof useTrustedPreviewSelection> | null } = { current: null };
  const openedPaths: string[] = [];

  function Probe(props: { sessionId: string | null; accessScopeKey: string | null }) {
    result.current = useTrustedPreviewSelection({
      ...props,
      selectedPath: workspace.selectedPath ?? "artifacts/archive.html",
      files: workspace.files ?? EMPTY_FILES,
      discovery: workspace.discovery ?? EMPTY_DISCOVERY,
      onOpenPath: (path) => openedPaths.push(path),
      ...(onAccessLoss ? { onAccessLoss } : {}),
    });
    return null;
  }

  return {
    result,
    openedPaths,
    render: async (props) => {
      await act(async () => {
        mountedRoot?.render(<Probe {...props} />);
        await Promise.resolve();
      });
    },
  };
}

/** The session file list the miss search reads (`GET /agent/sessions/:id/files`); not a file probe. */
const FILE_LIST_PATH = /\/agent\/sessions\/[^/]+\/files$/;

function fetchedUrls(): URL[] {
  return fetchMock.mock.calls.map((call) => new URL(String(call[0]), "http://localhost"));
}

function requestedUrls(): URL[] {
  return fetchedUrls().filter((url) => !FILE_LIST_PATH.test(url.pathname));
}

function listedSessionIds(): string[] {
  return fetchedUrls()
    .filter((url) => FILE_LIST_PATH.test(url.pathname))
    .map((url) => decodeURIComponent(url.pathname.split("/agent/sessions/")[1]?.split("/")[0] ?? ""));
}

function fileListResponse(paths: readonly string[]): Response {
  return new Response(
    JSON.stringify({ tree: paths.map((path) => ({ path, size: 1, mime_type: "image/png", mtime_ms: 0 })) }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

/** A miss, the file-list search and the found path's probe resolve over several microtasks. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function requestedFilePaths(): string[] {
  return requestedUrls().map((url) => decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
}

function requestedSessionIds(): string[] {
  return requestedUrls().map((url) =>
    decodeURIComponent(url.pathname.split("/agent/sessions/")[1]?.split("/")[0] ?? ""),
  );
}
