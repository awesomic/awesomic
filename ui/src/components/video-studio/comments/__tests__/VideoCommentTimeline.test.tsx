import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { VideoComment } from "../../../../api/video-comments";
import { useVideoStudioStore } from "../../../../stores/video-studio-store";
import * as realTooltip from "../../../ui/tooltip";
import * as realVideoPlayerUtils from "../../video-player-utils";

type TestStoreState = ReturnType<typeof useVideoStudioStore.getState>;
const pristineStoreState = useVideoStudioStore.getState();

mock.module("../../video-player-utils", () => ({
  formatTimecode: (s: number) => `${s}s`,
}));
mock.module("../../../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));

const { VideoCommentTimeline } = await import("../VideoCommentTimeline");

function makeComment(overrides: Partial<VideoComment> = {}): VideoComment {
  return {
    id: "c1",
    videoProjectId: "p1",
    videoAssetId: "asset-a",
    frameX: 0.5,
    frameY: 0.5,
    timecodeSeconds: 5,
    text: "Looks good",
    status: "open",
    authorId: null,
    authorName: null,
    createdAt: "2026-05-21T00:00:00Z",
    resolvedAt: null,
    updatedAt: "2026-05-21T00:00:00Z",
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement; window: typeof globalThis.window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as typeof globalThis.window };
}

describe("VideoCommentTimeline", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    useVideoStudioStore.setState(pristineStoreState, true);
    root = null;
  });

  afterAll(() => {
    mock.module("../../../ui/tooltip", () => realTooltip);
    mock.module("../../video-player-utils", () => realVideoPlayerUtils);
  });

  function render(props: { duration: number; comments: VideoComment[]; selectComment?: (id: string | null) => void }) {
    useVideoStudioStore.setState({
      comments: props.comments,
      selectComment: props.selectComment ?? pristineStoreState.selectComment,
    } satisfies Partial<TestStoreState>);
    const dom = setupDom();
    root = dom.root;
    const onSeek = mock((_s: number) => {});
    act(() => {
      dom.root.render(<VideoCommentTimeline assetId="asset-a" duration={props.duration} onSeek={onSeek} />);
    });
    return { container: dom.container, window: dom.window, onSeek };
  }

  it("renders one dot per matching comment, positioned at timecode / duration", () => {
    const { container } = render({
      duration: 20,
      comments: [makeComment({ id: "a", timecodeSeconds: 5 }), makeComment({ id: "b", timecodeSeconds: 15 })],
    });
    const dots = container.querySelectorAll('[aria-label^="Comment at"]');
    expect(dots.length).toBe(2);
    const lefts = Array.from(dots).map((d) => (d.getAttribute("style") ?? "").replace(/\s/g, ""));
    expect(lefts.some((s) => s.includes("left:25%"))).toBe(true);
    expect(lefts.some((s) => s.includes("left:75%"))).toBe(true);
  });

  it("renders only comments for the matching asset and within the duration", () => {
    const { container } = render({
      duration: 10,
      comments: [
        makeComment({ id: "match", videoAssetId: "asset-a", timecodeSeconds: 4 }),
        makeComment({ id: "wrong-asset", videoAssetId: "asset-b", timecodeSeconds: 4 }),
        makeComment({ id: "past-end", videoAssetId: "asset-a", timecodeSeconds: 25 }),
      ],
    });
    expect(container.querySelectorAll('[aria-label^="Comment at"]').length).toBe(1);
  });

  it("renders nothing until the media duration is known", () => {
    const { container } = render({ duration: 0, comments: [makeComment()] });
    expect(container.querySelectorAll('[aria-label^="Comment at"]').length).toBe(0);
  });

  it("clicking a dot jumps the playhead AND opens the comment (jump + open)", () => {
    const selectComment = mock((_id: string | null) => {});
    const { container, window, onSeek } = render({
      duration: 20,
      comments: [makeComment({ id: "c9", timecodeSeconds: 5 })],
      selectComment,
    });
    const dot = container.querySelector('[aria-label^="Comment at"]') as HTMLElement;
    act(() => {
      dot.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    expect(onSeek).toHaveBeenCalledWith(5);
    expect(selectComment).toHaveBeenCalledWith("c9");
  });
});
