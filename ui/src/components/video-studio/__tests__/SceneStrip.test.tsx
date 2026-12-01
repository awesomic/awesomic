import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { VideoAsset } from "../../../api/video-studio";
import type { SceneTakes } from "../scene-versions";

mock.module("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

const { SceneStrip } = await import("../SceneStrip");

function makeClip(id: string, nodeId = "scene-1", createdAt = "2026-05-28T00:00:00Z"): VideoAsset {
  return {
    id,
    nodeId,
    kind: "generated_clip",
    variantGroupId: null,
    storagePath: `${id}.mp4`,
    mimeType: "video/mp4",
    sizeBytes: 100,
    width: 1080,
    height: 1920,
    durationSeconds: 5,
    metadata: {},
    createdAt,
  };
}

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

describe("SceneStrip", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  function render(props: {
    scenes: SceneTakes[];
    selectedClipId?: string | null;
    isFinal?: boolean;
    finalVideoUrl?: string | null;
    exportStale?: boolean;
  }) {
    const dom = setupDom();
    root = dom.root;
    act(() => {
      dom.root.render(
        <SceneStrip
          scenes={props.scenes}
          projectId="project-1"
          selectedClipId={props.selectedClipId ?? null}
          isFinal={props.isFinal ?? false}
          finalVideoUrl={props.finalVideoUrl ?? null}
          exportStale={props.exportStale ?? false}
        />,
      );
    });
    return dom.container;
  }

  it("shows selected scene and take labels with visible selected copy", () => {
    const scenes: SceneTakes[] = [
      {
        sceneNodeId: "scene-1",
        selectedAssetId: "clip-a",
        takes: [makeClip("clip-a"), makeClip("clip-b", "scene-1", "2026-05-27T00:00:00Z")],
      },
    ];

    const container = render({ scenes, selectedClipId: "clip-a" });

    expect(container.textContent).toContain("Assembly");
    expect(container.textContent).toContain("Scene 1");
    expect(container.textContent).toContain("Take 2");
    expect(container.textContent).toContain("Take 1");
    expect(container.textContent).toContain("Selected");
    expect(container.querySelector('button[aria-current="true"]')?.getAttribute("aria-label")).toBe("Scene 1");
    expect(container.querySelector('button[aria-label="Scene 1"]')?.textContent).toContain("Take 2");
    expect(container.querySelector('button[aria-label="Take 1 of scene 1"]')).not.toBeNull();
  });

  it("labels stale exported output as the previous final", () => {
    const container = render({
      scenes: [],
      isFinal: false,
      finalVideoUrl: "/api/video-projects/project-1/assets/final-1",
      exportStale: true,
    });

    const finalButton = container.querySelector('button[aria-label="Previous final video"]');
    expect(finalButton).not.toBeNull();
    expect(container.textContent).toContain("Previous final");
    expect(container.textContent).not.toContain("Stale final");
  });
});
