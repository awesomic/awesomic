import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createContext, type ReactNode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { VideoGraphNode, VideoProjectFull } from "../../../api/video-studio";
import { useVideoStudioStore } from "../../../stores/video-studio-store";

mock.module("../../../api/video-studio", () => ({
  listVideoProjects: async () => [],
  videoAssetUrl: (projectId: string, assetId: string) => `/video/${projectId}/${assetId}`,
}));

mock.module("../../../pages/VideoStudioPage", () => ({
  VideoStudioEmbeddedWorkspace: ({
    projectId,
    selectedShotId,
    selectedAssetId,
    active,
    onViewerTargetChange,
  }: {
    projectId: string;
    selectedShotId?: string | null;
    selectedAssetId?: string | null;
    active?: boolean;
    onViewerTargetChange?: (target: {
      selectedShotId: string | null;
      selectedNodeType: "video_generation";
      selectedAssetId: string | null;
    }) => void;
  }) => (
    <div>
      <div
        data-testid="embedded-video-studio"
        data-shot-id={selectedShotId}
        data-asset-id={selectedAssetId}
        data-active={active ? "true" : "false"}
      >
        Embedded {projectId}
      </div>
      <button
        type="button"
        data-testid="select-older-take"
        onClick={() =>
          onViewerTargetChange?.({
            selectedShotId: "shot-1",
            selectedNodeType: "video_generation",
            selectedAssetId: "take-old",
          })
        }
      >
        Select older take
      </button>
    </div>
  ),
}));

const TabsContext = createContext<{ value: string; onValueChange: (value: string) => void }>({
  value: "",
  onValueChange: () => {},
});
mock.module(new URL("../../ui/tabs.tsx", import.meta.url).pathname, () => ({
  Tabs: ({
    value,
    onValueChange,
    children,
    ...props
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <TabsContext.Provider value={{ value, onValueChange }}>
      <div {...props}>{children}</div>
    </TabsContext.Provider>
  ),
  TabsList: ({ children, ...props }: { children: ReactNode }) => (
    <div role="tablist" {...props}>
      {children}
    </div>
  ),
  TabsTrigger: ({ value, children, ...props }: { value: string; children: ReactNode }) => {
    const tabs = useContext(TabsContext);
    return (
      <button
        type="button"
        role="tab"
        aria-selected={tabs.value === value}
        onClick={() => tabs.onValueChange(value)}
        {...props}
      >
        {children}
      </button>
    );
  },
  TabsContent: ({
    value,
    children,
    forceMount: _forceMount,
    ...props
  }: {
    value: string;
    children: ReactNode;
    forceMount?: boolean;
  }) => {
    const tabs = useContext(TabsContext);
    return (
      <div role="tabpanel" hidden={tabs.value !== value} {...props}>
        {children}
      </div>
    );
  },
}));

const { VideoStudioPanel, resolveFocusedViewerTarget } = await import("../VideoStudioPanel");

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLAnchorElement: window.HTMLAnchorElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

function makeNode(id: string, nodeType: VideoGraphNode["nodeType"] = "text_input"): VideoGraphNode {
  return {
    id,
    nodeType,
    position: { x: 0, y: 0 },
    config: {},
    createdAt: "2026-07-16T00:00:00Z",
    updatedAt: "2026-07-16T00:00:00Z",
  };
}

function hydrateProject(nodes: VideoGraphNode[]): void {
  useVideoStudioStore.getState().hydrate({
    videoProject: {
      id: "video-project-1",
      teamId: "team-1",
      createdBy: "user-1",
      title: "Task-side Video Studio",
      platform: "universal",
      aspectRatio: "9:16",
      durationTargetSeconds: 15,
      objective: null,
      brandNotes: null,
      finalExportAssetId: null,
      exportStale: false,
      status: "draft",
      schemaVersion: 1,
      graphRevision: 0,
      createdAt: "2026-07-16T00:00:00Z",
      updatedAt: "2026-07-16T00:00:00Z",
    },
    nodes,
    edges: [],
    assets: [],
    activeJobs: [],
    comments: [],
  } satisfies VideoProjectFull);
}

describe("VideoStudioPanel", () => {
  let root: Root | null = null;
  const originalFlush = useVideoStudioStore.getState().flush;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    act(() => {
      useVideoStudioStore.getState().reset();
      useVideoStudioStore.setState({ flush: originalFlush });
    });
  });

  it("does not clear a task-side shot route before the embedded studio applies it", () => {
    const changes: Array<{
      videoProjectId: string | null;
      selectedShotId: string | null;
      selectedNodeType: string | null;
      selectedAssetId: string | null;
    }> = [];
    hydrateProject([makeNode("shot-1"), makeNode("shot-2")]);
    const dom = setupDom();
    root = dom.root;

    act(() => {
      dom.root.render(
        <VideoStudioPanel
          taskId="task-1"
          projectId="project-1"
          videoProjectId="video-project-1"
          selectedShotId="shot-1"
          selectedAssetId={null}
          onRouteTargetChange={(target) => changes.push(target)}
        />,
      );
    });

    expect(dom.container.textContent).toContain("Embedded video-project-1");
    expect(changes).toEqual([]);

    act(() => {
      useVideoStudioStore.getState().selectNode("shot-1");
    });
    expect(changes).toEqual([]);

    act(() => {
      useVideoStudioStore.getState().selectNode("shot-2");
    });
    expect(changes).toEqual([
      {
        videoProjectId: "video-project-1",
        selectedShotId: "shot-2",
        selectedNodeType: "text_input",
        selectedAssetId: null,
      },
    ]);
  });

  it("does not overwrite a route change from selected shot A to shot B while B is being applied", () => {
    const changes: Array<{ selectedShotId: string | null }> = [];
    hydrateProject([makeNode("shot-a"), makeNode("shot-b")]);
    useVideoStudioStore.getState().selectNode("shot-a");
    const dom = setupDom();
    root = dom.root;
    const render = (selectedShotId: string) => (
      <VideoStudioPanel
        taskId="task-1"
        projectId="project-1"
        videoProjectId="video-project-1"
        selectedShotId={selectedShotId}
        selectedAssetId={null}
        onRouteTargetChange={(target) => changes.push({ selectedShotId: target.selectedShotId })}
      />
    );

    act(() => dom.root.render(render("shot-a")));
    expect(changes).toEqual([]);

    act(() => dom.root.render(render("shot-b")));
    expect(changes).toEqual([]);

    act(() => useVideoStudioStore.getState().selectNode("shot-b"));
    expect(changes).toEqual([]);
  });

  it("waits for the canvas flush before switching projects", async () => {
    hydrateProject([makeNode("shot-1")]);
    let releaseFlush: () => void = () => {};
    const flush = mock(
      () =>
        new Promise<void>((resolve) => {
          releaseFlush = resolve;
        }),
    );
    useVideoStudioStore.setState({ flush });
    const changes: Array<{ videoProjectId: string | null }> = [];
    const dom = setupDom();
    root = dom.root;

    act(() => {
      dom.root.render(
        <VideoStudioPanel
          taskId="task-1"
          projectId="project-1"
          videoProjectId="video-project-1"
          selectedShotId={null}
          selectedAssetId={null}
          onRouteTargetChange={(target) => changes.push({ videoProjectId: target.videoProjectId })}
        />,
      );
    });
    const switchButton = Array.from(dom.container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === "Change video project",
    );
    if (!switchButton) throw new Error("missing Change video project button");

    await act(async () => {
      switchButton.click();
      await Promise.resolve();
    });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([]);

    await act(async () => {
      releaseFlush();
      await Promise.resolve();
    });
    expect(changes).toEqual([{ videoProjectId: null }]);
  });

  it("publishes the actual older take selected in the embedded viewer", () => {
    hydrateProject([makeNode("shot-1", "video_generation")]);
    useVideoStudioStore.getState().selectNode("shot-1");
    useVideoStudioStore.getState().setNodeGeneration("shot-1", {
      status: "completed",
      resultAssetId: "take-latest",
      costUsd: 0.42,
    });
    const changes: Array<{ selectedShotId: string | null; selectedAssetId: string | null }> = [];
    const dom = setupDom();
    root = dom.root;

    act(() => {
      dom.root.render(
        <VideoStudioPanel
          taskId="task-1"
          projectId="project-1"
          videoProjectId="video-project-1"
          selectedShotId="shot-1"
          selectedAssetId="take-latest"
          onRouteTargetChange={(target) =>
            changes.push({ selectedShotId: target.selectedShotId, selectedAssetId: target.selectedAssetId })
          }
        />,
      );
    });
    expect(changes).toEqual([]);

    act(() => {
      dom.container.querySelector<HTMLButtonElement>('[data-testid="select-older-take"]')?.click();
    });
    expect(changes).toEqual([{ selectedShotId: "shot-1", selectedAssetId: "take-old" }]);
  });

  it("switches between a focused take viewer and the complete mounted Studio workspace", () => {
    hydrateProject([makeNode("shot-1", "video_generation")]);
    useVideoStudioStore.getState().selectNode("shot-1");
    useVideoStudioStore.getState().setNodeGeneration("shot-1", {
      status: "completed",
      resultAssetId: "take-latest",
      costUsd: 0.42,
    });
    const routeChanges: unknown[] = [];
    const dom = setupDom();
    root = dom.root;

    act(() => {
      dom.root.render(
        <VideoStudioPanel
          taskId="task-1"
          projectId="project-1"
          videoProjectId="video-project-1"
          selectedShotId="shot-1"
          selectedAssetId="take-1"
          onRouteTargetChange={(target) => routeChanges.push(target)}
        />,
      );
    });

    const studioTab = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
      tab.textContent?.includes("Build"),
    );
    const viewerTab = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
      tab.textContent?.includes("Review"),
    );
    expect(viewerTab?.getAttribute("aria-selected")).toBe("true");
    expect(dom.container.textContent).toContain("Agent Canvas");
    expect(dom.container.querySelector('[data-testid="video-player"] video')?.getAttribute("src")).toContain("take-1");
    expect(routeChanges).toEqual([]);
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')?.getAttribute("data-shot-id")).toBe(
      "shot-1",
    );
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')?.getAttribute("data-asset-id")).toBe(
      "take-1",
    );
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')?.getAttribute("data-active")).toBe(
      "false",
    );
    expect(dom.container.textContent).toContain("Agent context");
    expect(dom.container.textContent).toContain("$0.42");

    act(() => {
      studioTab?.click();
    });
    expect(studioTab?.getAttribute("aria-selected")).toBe("true");
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')?.textContent).toContain(
      "video-project-1",
    );
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')?.getAttribute("data-active")).toBe(
      "true",
    );

    act(() => {
      viewerTab?.click();
    });
    expect(viewerTab?.getAttribute("aria-selected")).toBe("true");
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="embedded-video-studio"]')?.getAttribute("data-active")).toBe(
      "false",
    );
  });

  it("keeps Studio active when an export-completed SSE publishes the final asset", () => {
    hydrateProject([makeNode("shot-1", "video_generation")]);
    const dom = setupDom();
    root = dom.root;

    act(() => {
      dom.root.render(
        <VideoStudioPanel
          taskId="task-1"
          projectId="project-1"
          videoProjectId="video-project-1"
          selectedShotId={null}
          selectedAssetId={null}
          onRouteTargetChange={() => {}}
        />,
      );
    });
    const tabs = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const studioTab = tabs.find((tab) => tab.textContent?.includes("Build"));
    const viewerTab = tabs.find((tab) => tab.textContent?.includes("Review"));
    expect(studioTab?.getAttribute("aria-selected")).toBe("true");

    act(() => useVideoStudioStore.getState().setFinalExport("final-asset"));

    expect(studioTab?.getAttribute("aria-selected")).toBe("true");
    expect(viewerTab?.getAttribute("aria-selected")).toBe("false");
    expect(dom.container.textContent).toContain("Cost unavailable");
  });
});

describe("resolveFocusedViewerTarget", () => {
  const shotTake = {
    id: "shot-take",
    nodeId: "shot-1",
    kind: "generated_clip" as const,
    variantGroupId: null,
    storagePath: "video/shot-take.mp4",
    mimeType: "video/mp4",
    sizeBytes: 100,
    width: 1080,
    height: 1920,
    durationSeconds: 5,
    metadata: {},
    createdAt: "2026-07-16T00:00:00Z",
  };
  const scenes = [{ sceneNodeId: "shot-1", selectedAssetId: shotTake.id, takes: [shotTake] }];

  it("keeps shot intent ahead of an available final export", () => {
    expect(
      resolveFocusedViewerTarget({
        selectedShotId: "shot-1",
        selectedAssetId: null,
        selectedNodeId: "shot-1",
        selectedNodeResultAssetId: shotTake.id,
        finalExportAssetId: "final-asset",
        scenes,
      }),
    ).toEqual({ kind: "shot", shotId: "shot-1", assetId: "shot-take" });
  });

  it("uses final intent only when no shot or take is focused", () => {
    expect(
      resolveFocusedViewerTarget({
        selectedShotId: null,
        selectedAssetId: null,
        selectedNodeId: null,
        selectedNodeResultAssetId: null,
        finalExportAssetId: "final-asset",
        scenes,
      }),
    ).toEqual({ kind: "final", shotId: null, assetId: "final-asset" });
  });
});
