import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import type React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as realDialogModule from "../../ui/dialog";

type PreviewInput = {
  title: string;
  objective: string;
  shots: Array<{ prompt: string }>;
};

const previewCalls: Array<{ projectId: string; input: PreviewInput }> = [];
const applyCalls: Array<{ projectId: string; input: PreviewInput }> = [];
const draftCalls: Array<{ projectId: string; input: PreviewInput }> = [];

// Spread the real module so untouched exports (DialogFooter, …) survive —
// Bun's mock.module() is process-global, and a partial mock breaks any later
// test file importing them (see video-studio-store.test.ts for the pattern).
const realDialog = { ...realDialogModule };
mock.module("../../ui/dialog", () => ({
  ...realDialog,
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

afterAll(() => {
  mock.module("../../ui/dialog", () => realDialog);
});

mock.module("../../../api/video-studio", () => ({
  draftVideoStoryboard: async (projectId: string, input: PreviewInput) => {
    draftCalls.push({ projectId, input });
    return {
      model: "openai/gpt-4o-mini",
      shots: [
        {
          title: "AI Hook",
          prompt: "AI drafted empty lot transformation hook.",
          firstKeyframePrompt: "AI empty lot first frame.",
          lastKeyframePrompt: "AI finished home last frame.",
          referencePrompt: "AI modern construction reference.",
          model: "bytedance/seedance-2.0-fast",
          seconds: 3,
        },
      ],
      note: "AI draft only. No video generation started.",
    };
  },
  previewVideoStoryboard: async (projectId: string, input: PreviewInput) => {
    previewCalls.push({ projectId, input });
    return {
      composition: { nodes: [], edges: [] },
      summary: {
        shotCount: input.shots.length,
        nodeCount: 10,
        edgeCount: 9,
        keyframeCount: 6,
        referenceCount: 3,
        compatibilityNotes: ["Seedance 2.0 supports first and last keyframes for all shots."],
      },
      generationNodeIds: ["video-1", "video-2", "video-3"],
      note: "Preview only. This does not save the graph, start generation, or spend video credits.",
    };
  },
  applyVideoStoryboard: async (projectId: string, input: PreviewInput) => {
    applyCalls.push({ projectId, input });
    return {
      videoProjectId: projectId,
      summary: {
        shotCount: input.shots.length,
        nodeCount: 10,
        edgeCount: 9,
        keyframeCount: 6,
        referenceCount: 3,
        compatibilityNotes: [],
      },
      nodeCount: 10,
      edgeCount: 9,
      generationNodeIds: ["video-1", "video-2", "video-3"],
      sequenceNodeId: "sequence-1",
      note: "Graph saved only. This does not start generation or spend video credits.",
    };
  },
}));

const { VideoStudioAgentStoryboard } = await import("../VideoStudioAgentStoryboard");

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    InputEvent: window.InputEvent,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const rootElement = document.getElementById("root");
  if (!rootElement) throw new Error("missing root");
  return { root: createRoot(rootElement), container: document.body };
}

function changeControl(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  act(() => {
    const proto =
      control instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : control instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(control, value);
    else control.value = value;
    control.dispatchEvent(new Event("input", { bubbles: true }));
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function click(control: HTMLButtonElement) {
  await act(async () => {
    control.dispatchEvent(new Event("click", { bubbles: true }));
    await Promise.resolve();
  });
}

describe("VideoStudioAgentStoryboard", () => {
  let root: Root | null = null;

  beforeEach(() => {
    previewCalls.length = 0;
    applyCalls.length = 0;
    draftCalls.length = 0;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  function render(
    props: {
      projectTitle?: string;
      objective?: string;
      onApplied?: (result: unknown) => void | Promise<void>;
      onClose?: () => void;
    } = {},
  ) {
    const dom = setupDom();
    root = dom.root;
    act(() => {
      dom.root.render(
        <VideoStudioAgentStoryboard
          open
          onClose={props.onClose ?? (() => {})}
          onApplied={props.onApplied}
          projectId="project-1"
          projectTitle={props.projectTitle ?? "Launch teaser"}
          objective={props.objective ?? "Introduce the product"}
          platform="tiktok"
          durationSeconds={15}
        />,
      );
    });
    return dom.container;
  }

  it("sends edited shot prompt text when previewing", async () => {
    const container = render();
    const prompt = container.querySelector('textarea[aria-label="Shot 1 prompt"]');
    if (!(prompt instanceof HTMLTextAreaElement)) throw new Error("missing prompt");

    changeControl(prompt, "Open on a close-up of the product snapping into frame.");
    const preview = container.querySelector('button[data-testid="storyboard-preview"]');
    if (!(preview instanceof HTMLButtonElement)) throw new Error("missing preview button");
    await click(preview);

    expect(previewCalls).toHaveLength(1);
    expect(previewCalls[0].projectId).toBe("project-1");
    expect(previewCalls[0].input.shots[0].prompt).toBe("Open on a close-up of the product snapping into frame.");
  });

  it("keeps preview disabled until the objective is filled", () => {
    const container = render({ objective: "" });
    const preview = container.querySelector('button[data-testid="storyboard-preview"]');
    const objective = container.querySelector('textarea[aria-label="Storyboard objective"]');
    if (!(preview instanceof HTMLButtonElement)) throw new Error("missing preview button");
    if (!(objective instanceof HTMLTextAreaElement)) throw new Error("missing objective");

    expect(preview.disabled).toBe(true);
    changeControl(objective, "Drive signups from a concise launch story.");
    expect(preview.disabled).toBe(false);
  });

  it("renders graph summary and compatibility notes from preview", async () => {
    const container = render();
    const preview = container.querySelector('button[data-testid="storyboard-preview"]');
    if (!(preview instanceof HTMLButtonElement)) throw new Error("missing preview button");

    await click(preview);

    expect(container.textContent).toContain("10 nodes");
    expect(container.textContent).toContain("9 edges");
    expect(container.textContent).toContain("Seedance 2.0 supports first and last keyframes");
  });

  it("uses AI draft results to replace editable shot prompts", async () => {
    const container = render();
    const draft = container.querySelector('button[data-testid="storyboard-draft"]');
    if (!(draft instanceof HTMLButtonElement)) throw new Error("missing draft button");

    await click(draft);

    const prompt = container.querySelector('textarea[aria-label="Shot 1 prompt"]');
    if (!(prompt instanceof HTMLTextAreaElement)) throw new Error("missing prompt");
    expect(draftCalls).toHaveLength(1);
    expect(draftCalls[0].projectId).toBe("project-1");
    expect(prompt.value).toBe("AI drafted empty lot transformation hook.");
    expect(container.textContent).toContain("No video generation started");
  });

  it("keeps the shot editor scrollable inside a bounded dialog", () => {
    const container = render();
    const dialogContent = container.querySelector('[role="dialog"] > div');
    const body = container.querySelector('[data-testid="storyboard-builder-body"]');
    const shotEditor = container.querySelector('[data-testid="storyboard-shot-editor"]');
    const previewPane = container.querySelector("aside");

    expect(dialogContent?.getAttribute("class")).toContain("max-h-screen");
    // Mobile: the stacked body scrolls as one column; desktop (lg) pins the
    // body and lets each column scroll independently.
    expect(body?.getAttribute("class")).toContain("overflow-y-auto");
    expect(body?.getAttribute("class")).toContain("lg:overflow-hidden");
    expect(shotEditor?.getAttribute("class")).toContain("lg:overflow-y-auto");
    expect(previewPane?.getAttribute("class")).toContain("lg:overflow-y-auto");
    // The header row must wrap so the title + spend-guard badge don't overflow
    // the narrow mobile dialog (the mocked DialogHeader renders as <header>).
    const headerRow = container.querySelector("header > div");
    expect(headerRow?.getAttribute("class")).toContain("flex-wrap");
  });

  it("accepts typed shot count values and resizes shot inputs", () => {
    const container = render();
    const shotCount = container.querySelector('input[aria-label="Shot count"]');
    if (!(shotCount instanceof HTMLInputElement)) throw new Error("missing shot count");

    changeControl(shotCount, "6");

    expect(shotCount.value).toBe("6");
    expect(container.querySelectorAll("article")).toHaveLength(6);
  });

  it("labels apply as graph-only and points generation back to the canvas", async () => {
    const container = render();
    const preview = container.querySelector('button[data-testid="storyboard-preview"]');
    if (!(preview instanceof HTMLButtonElement)) throw new Error("missing preview button");

    await click(preview);

    const apply = container.querySelector('button[data-testid="storyboard-apply"]');
    const spendGuard = container.querySelector('[data-testid="storyboard-spend-guard"]');
    const run = container.querySelector('button[data-testid="storyboard-run-clips"]');
    expect(apply?.textContent).toContain("Apply to Canvas");
    expect(spendGuard?.textContent).toContain("No video credits spent");
    expect(container.textContent).toContain("Run video nodes from the canvas when ready.");
    expect(run).toBeNull();
  });

  it("refreshes the project and closes after applying the graph", async () => {
    const onApplied = mock(async (_result: unknown) => {});
    const onClose = mock(() => {});
    const container = render({ onApplied, onClose });
    const preview = container.querySelector('button[data-testid="storyboard-preview"]');
    if (!(preview instanceof HTMLButtonElement)) throw new Error("missing preview button");

    await click(preview);

    const apply = container.querySelector('button[data-testid="storyboard-apply"]');
    if (!(apply instanceof HTMLButtonElement)) throw new Error("missing apply button");
    await click(apply);

    expect(applyCalls).toHaveLength(1);
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
