import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ArtifactDiscoveryResponse } from "../../api/artifact-discovery";
import type { PendingFileOpenState } from "../../hooks/use-trusted-preview-selection";
import { resolveAgentArtifactSelection } from "../../lib/agent-artifact-selection";
import type { AgentV2RouteState } from "../../lib/agent-v2-route-state";
import { shouldWritePreviewFallbackPath, usePreviewRouteProbe } from "../use-preview-route-probe";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = "session-1";
const INDEX = {
  type: "preview" as const,
  path: "index.html",
  label: "index",
  mimeType: "text/html",
  size: 100,
  previewKind: "single" as const,
};
// The chat lists only its main file; the link names another one.
const DISCOVERY: ArtifactDiscoveryResponse = {
  previews: [{ path: "index.html", kind: "single", label: "index" }],
  downloads: [],
  items: [INDEX],
  preferredPath: "index.html",
  preferredDownloadPath: null,
  preferredItem: INDEX,
  manifestPreferredPath: "index.html",
};
const NO_FILES = new Map<string, { path: string; deletedAt: string | null }>();

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
});

/** The page's route, selector and probe state around the hook, as AgentV2Page wires them. */
function mountPreviewLink(filePath: string, initialSessionId: string | null = SESSION_ID) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Node: window.Node });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);

  const calls: string[] = [];
  const route = { filePath: filePath as string | null };
  const controls: {
    setPending: (state: PendingFileOpenState) => void;
    setAllowUnlisted: (allow: boolean) => void;
    setSessionId: (id: string | null) => void;
    setDiscoveryResolved: (resolved: boolean) => void;
  } = {
    setPending: () => undefined,
    setAllowUnlisted: () => undefined,
    setSessionId: () => undefined,
    setDiscoveryResolved: () => undefined,
  };
  const handleChatFileClick = mock((path: string, options: { sourceSessionId?: string }) => {
    calls.push(`probe:${path}:${options.sourceSessionId}`);
  });

  function Page() {
    const [routeFilePath, setRouteFilePath] = useState<string | null>(filePath);
    const [selectorPath, setSelectorPath] = useState<string | null>(filePath);
    const [pendingFileOpen, setPending] = useState<PendingFileOpenState>(null);
    const [allowUnlistedSelectedPath, setAllowUnlisted] = useState(false);
    const [sessionId, setSessionId] = useState<string | null>(initialSessionId);
    const [sessionDiscoveryResolved, setDiscoveryResolved] = useState(initialSessionId !== null);
    controls.setSessionId = setSessionId;
    controls.setDiscoveryResolved = setDiscoveryResolved;
    controls.setPending = setPending;
    controls.setAllowUnlisted = setAllowUnlisted;
    const selection = resolveAgentArtifactSelection({
      discovery: DISCOVERY,
      selectedPath: selectorPath,
      files: NO_FILES,
      allowUnlistedSelectedPath,
    });
    usePreviewRouteProbe({
      mode: "preview",
      routeMode: "preview",
      routeFilePath,
      explicitSessionId: null,
      sessionId,
      sessionDiscoveryResolved,
      files: NO_FILES,
      selection,
      selectorPath,
      setSelectorPath,
      allowUnlistedSelectedPath,
      pendingFileOpen,
      handleChatFileClick,
      updateRouteState: (next: Partial<AgentV2RouteState>) => {
        calls.push(`route:${next.filePath}`);
        route.filePath = next.filePath ?? null;
        setRouteFilePath(next.filePath ?? null);
      },
    });
    return null;
  }

  return { calls, route, controls, render: () => mountedRoot?.render(<Page />) };
}

describe("usePreviewRouteProbe", () => {
  it("probes a session-less link to an unlisted file before normalizing, and keeps that file in the address", async () => {
    const page = mountPreviewLink("brief.html");
    await act(async () => page.render());

    // Without the probe the address would fall back to the chat's main file, index.html.
    expect(page.calls).toEqual([`probe:brief.html:${SESSION_ID}`]);
    expect(page.route.filePath).toBe("brief.html");

    await act(async () => page.controls.setPending({ kind: "opening", path: "brief.html" }));
    expect(page.route.filePath).toBe("brief.html");
    // The authorized probe found the file: it becomes a trusted selection.
    await act(async () => {
      page.controls.setAllowUnlisted(true);
      page.controls.setPending(null);
    });

    expect(page.route.filePath).toBe("brief.html");
    expect(page.calls).toEqual([`probe:brief.html:${SESSION_ID}`]);
  });

  it("normalizes the address once the probe gives up on a missing file", async () => {
    const page = mountPreviewLink("gone.html");
    await act(async () => page.render());
    expect(page.route.filePath).toBe("gone.html");

    await act(async () => page.controls.setPending({ kind: "exhausted", path: "gone.html" }));

    expect(page.route.filePath).toBe("index.html");
    expect(page.calls).toEqual([`probe:gone.html:${SESSION_ID}`, "route:index.html"]);
  });

  it("keeps the address's file through a reload, while the chat's session is not known yet", async () => {
    const page = mountPreviewLink("crm/outbox.md", null);
    await act(async () => page.render());

    // Before the fix the empty lists made the file look stale and the address lost it.
    expect(page.calls).toEqual([]);
    expect(page.route.filePath).toBe("crm/outbox.md");

    await act(async () => {
      page.controls.setSessionId(SESSION_ID);
      page.controls.setDiscoveryResolved(true);
    });

    expect(page.calls).toEqual([`probe:crm/outbox.md:${SESSION_ID}`]);
    expect(page.route.filePath).toBe("crm/outbox.md");
  });

  it("normalizes the address once the lookup finds the chat has no session", async () => {
    const page = mountPreviewLink("crm/outbox.md", null);
    await act(async () => page.render());
    expect(page.route.filePath).toBe("crm/outbox.md");

    await act(async () => page.controls.setDiscoveryResolved(true));

    // Nothing can vouch for the file: the address falls back instead of holding it forever.
    expect(page.calls).toEqual(["route:index.html"]);
    expect(page.route.filePath).toBe("index.html");
  });

  it("does not probe a link to a file the chat already lists", async () => {
    const page = mountPreviewLink("index.html");
    await act(async () => page.render());

    expect(page.calls).toEqual([]);
    expect(page.route.filePath).toBe("index.html");
  });
});

describe("shouldWritePreviewFallbackPath", () => {
  const onPreview = {
    mode: "preview",
    routeMode: "preview",
    routeFilePath: null,
    selectorPath: null,
    path: "a.png",
  } as const;

  it("writes the fallback file into a file-less Preview address", () => {
    expect(shouldWritePreviewFallbackPath(onPreview)).toBe(true);
  });

  it("does not write once the address has left Preview, while the page still says preview", () => {
    expect(shouldWritePreviewFallbackPath({ ...onPreview, routeMode: "chat" })).toBe(false);
  });

  it("does not write over a picked file, outside Preview, or the address's own file", () => {
    expect(shouldWritePreviewFallbackPath({ ...onPreview, selectorPath: "b.png" })).toBe(false);
    expect(shouldWritePreviewFallbackPath({ ...onPreview, mode: "chat" })).toBe(false);
    expect(shouldWritePreviewFallbackPath({ ...onPreview, routeFilePath: "a.png" })).toBe(false);
  });
});
