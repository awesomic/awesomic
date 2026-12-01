import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import * as realLucideReact from "lucide-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as realSonner from "sonner";
import type { VideoComment } from "../../../../api/video-comments";
import { useAuthStore } from "../../../../stores/auth-store";
import { useVideoStudioStore } from "../../../../stores/video-studio-store";
import * as realTooltip from "../../../ui/tooltip";
import * as realVideoPlayerUtils from "../../video-player-utils";
import * as realVideoCommentPopover from "../VideoCommentPopover";

type TestStoreState = ReturnType<typeof useVideoStudioStore.getState>;
const pristineStoreState = useVideoStudioStore.getState();

function testStoreDefaults(): Partial<TestStoreState> {
  return {
    comments: [],
    selectedCommentId: null,
    createComment: () => Promise.reject(new Error("not used")),
    updateComment: () => Promise.reject(new Error("not used")),
    deleteComment: () => Promise.resolve(),
    reviseScene: () => Promise.reject(new Error("not used")),
    acceptRevision: () => Promise.resolve(),
    dismissRevision: () => {},
    revisionReadyByComment: {},
  };
}

// Mock specifiers are relative (matching the component's relative imports) so
// bun resolves them to the same absolute modules — the @/ alias flakes (§4 #7).
mock.module("sonner", () => ({ toast: { error: () => {}, success: () => {} } }));
mock.module("lucide-react", () => ({ Plus: () => null }));
mock.module("../../video-player-utils", () => ({
  formatTimecode: (s: number) => `${s}s`,
}));
mock.module("../../../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
mock.module("../VideoCommentPopover", () => ({
  VideoCommentPopover: (props: {
    mode: "new" | "existing";
    onSubmit?: (text: string) => void;
    onSubmitRevision?: (text: string) => void;
    onUpdate?: (text: string) => void;
    onDelete?: () => void;
    revisionPrompt?: string;
  }) => {
    if (props.mode === "new") {
      return (
        <button type="button" data-testid="submit-new-comment" onClick={() => props.onSubmit?.("Needs work")}>
          Add
        </button>
      );
    }
    return (
      <span
        data-testid="existing-popover"
        data-can-edit={props.onUpdate ? "yes" : "no"}
        data-can-delete={props.onDelete ? "yes" : "no"}
      >
        {props.onSubmitRevision ? (
          <button
            type="button"
            data-testid="submit-revision"
            data-prefill={props.revisionPrompt}
            onClick={() => props.onSubmitRevision?.("Make the hook punchier")}
          >
            Revise
          </button>
        ) : null}
      </span>
    );
  },
}));

const { VideoCommentLayer, framePercent } = await import("../VideoCommentLayer");

function makeComment(overrides: Partial<VideoComment> = {}): VideoComment {
  return {
    id: "c1",
    videoProjectId: "p1",
    videoAssetId: "asset-a",
    frameX: 0.25,
    frameY: 0.75,
    timecodeSeconds: 15,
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

describe("framePercent", () => {
  it("maps a normalized coordinate to a percentage", () => {
    expect(framePercent(0.25)).toBe(25);
    expect(framePercent(0.5)).toBe(50);
    expect(framePercent(1)).toBe(100);
  });

  it("clamps to 0..100 and is NaN-safe", () => {
    expect(framePercent(1.5)).toBe(100);
    expect(framePercent(-0.2)).toBe(0);
    expect(framePercent(Number.NaN)).toBe(0);
  });
});

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

function clickEvent(init: { clientX?: number; clientY?: number } = {}): Event {
  const event = new Event("click", { bubbles: true });
  Object.defineProperty(event, "clientX", { value: init.clientX ?? 0 });
  Object.defineProperty(event, "clientY", { value: init.clientY ?? 0 });
  return event;
}

describe("VideoCommentLayer", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    useVideoStudioStore.setState(pristineStoreState, true);
    root = null;
  });

  afterAll(() => {
    mock.module("sonner", () => realSonner);
    mock.module("lucide-react", () => realLucideReact);
    mock.module("../../../ui/tooltip", () => realTooltip);
    mock.module("../../video-player-utils", () => realVideoPlayerUtils);
    mock.module("../VideoCommentPopover", () => realVideoCommentPopover);
  });

  function render(
    props: {
      currentTimecode?: number;
      comments?: VideoComment[];
      commentMode?: boolean;
      onSeek?: (seconds: number) => void;
      storePatch?: Partial<TestStoreState>;
    } = {},
  ) {
    useVideoStudioStore.setState({
      ...testStoreDefaults(),
      ...props.storePatch,
      comments: props.comments ?? props.storePatch?.comments ?? [],
    });
    const dom = setupDom();
    root = dom.root;
    act(() => {
      dom.root.render(
        <VideoCommentLayer
          assetId="asset-a"
          currentTimecode={props.currentTimecode ?? 0}
          commentMode={props.commentMode ?? false}
          onSeek={props.onSeek ?? (() => {})}
        />,
      );
    });
    return dom.container;
  }

  it("positions a pin at the comment's frame_x/frame_y (not the timeline)", () => {
    const el = render({ currentTimecode: 15, comments: [makeComment({ frameX: 0.25, frameY: 0.75 })] });
    const pin = el.querySelector('[aria-label^="Comment at"]') as HTMLElement | null;
    expect(pin).not.toBeNull();
    const style = pin?.getAttribute("style")?.replace(/\s/g, "") ?? "";
    expect(style).toContain("left:25%");
    expect(style).toContain("top:75%");
  });

  it("renders only comments whose videoAssetId matches assetId", () => {
    const el = render({
      currentTimecode: 30,
      comments: [
        makeComment({ id: "match", videoAssetId: "asset-a", timecodeSeconds: 30 }),
        makeComment({ id: "other", videoAssetId: "asset-b", timecodeSeconds: 30 }),
      ],
    });
    expect(el.querySelectorAll('[aria-label^="Comment at"]').length).toBe(1);
  });

  it("only shows pins for comments near the current timecode", () => {
    const el = render({
      currentTimecode: 30,
      comments: [
        makeComment({ id: "here", timecodeSeconds: 30 }),
        makeComment({ id: "elsewhere", timecodeSeconds: 5 }),
      ],
    });
    // The comment at t=5 is far from the playhead (t=30) → its pin is hidden.
    expect(el.querySelectorAll('[aria-label^="Comment at"]').length).toBe(1);
  });

  it("marks a pin whose comment has a ready revision (Req 11.4 indicator)", () => {
    const el = render({
      currentTimecode: 15,
      comments: [makeComment({ id: "c1", timecodeSeconds: 15 })],
      storePatch: {
        revisionReadyByComment: {
          c1: { nodeId: "node-1", oldAssetId: "clip-old", newAssetId: "clip-new", status: "ready" },
        },
      },
    });
    const pin = el.querySelector('[aria-label^="Comment at"]') as HTMLElement | null;
    expect(pin?.getAttribute("aria-label")).toContain("revised clip ready");
    expect(pin?.getAttribute("class")).toContain("ring-success");
  });

  it("persists the clicked frame pixel and current timestamp when adding a comment", async () => {
    let created: Record<string, unknown> | null = null;
    const el = render({
      currentTimecode: 12.25,
      commentMode: true,
      comments: [],
      storePatch: {
        createComment: (input) => {
          created = input;
          return Promise.resolve(makeComment({ id: "new-comment", ...input }));
        },
      },
    });
    const layer = el.firstElementChild as HTMLElement;
    layer.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 200, height: 100, right: 210, bottom: 120, x: 10, y: 20 }) as DOMRect;

    await act(async () => {
      layer.dispatchEvent(clickEvent({ clientX: 60, clientY: 70 }));
    });
    const submit = el.querySelector('[data-testid="submit-new-comment"]') as HTMLElement | null;
    expect(submit).not.toBeNull();
    await act(async () => {
      submit?.dispatchEvent(clickEvent());
    });

    expect(created).toEqual({
      videoAssetId: "asset-a",
      frameX: 0.25,
      frameY: 0.5,
      timecodeSeconds: 12.25,
      text: "Needs work",
    });
  });

  it("clicking a pin seeks to its timestamp, selects it, and selected rerender highlights it", async () => {
    const onSeek = mock((_seconds: number) => {});
    const el = render({ currentTimecode: 15, comments: [makeComment({ id: "c1", timecodeSeconds: 15 })], onSeek });
    const pin = el.querySelector('[aria-label^="Comment at"]') as HTMLElement;

    await act(async () => {
      pin.dispatchEvent(clickEvent());
    });

    expect(onSeek).toHaveBeenCalledWith(15);
    expect(useVideoStudioStore.getState().selectedCommentId).toBe("c1");

    act(() => {
      root?.render(<VideoCommentLayer assetId="asset-a" currentTimecode={15} commentMode={false} onSeek={onSeek} />);
    });

    const selectedPin = el.querySelector('[aria-label^="Comment at"]') as HTMLElement | null;
    expect(selectedPin?.getAttribute("class")).toContain("ring-ring/50");
  });

  // The comment may be someone else's: the edited wording goes to the revision,
  // and the comment itself is never rewritten.
  it("prefills targeted scene revision from the comment text and sends edits as the revision prompt", async () => {
    const updates: Array<{ commentId: string; patch: Record<string, unknown> }> = [];
    const revisions: Array<{ commentId: string; prompt: string }> = [];
    const el = render({
      currentTimecode: 15,
      comments: [makeComment({ id: "c1", text: "Original note" })],
      storePatch: {
        selectedCommentId: "c1",
        updateComment: (commentId, patch) => {
          updates.push({ commentId, patch });
          return Promise.resolve(makeComment({ id: commentId, ...patch }));
        },
        reviseScene: (commentId, prompt) => {
          revisions.push({ commentId, prompt });
          return Promise.resolve({ nodeId: "video-1" });
        },
      },
    });
    const revise = el.querySelector('[data-testid="submit-revision"]') as HTMLElement | null;

    expect(revise?.getAttribute("data-prefill")).toBe("Original note");
    await act(async () => {
      revise?.dispatchEvent(clickEvent());
    });

    expect(updates).toEqual([]);
    expect(revisions).toEqual([{ commentId: "c1", prompt: "Make the hook punchier" }]);
  });

  // The worker refuses a non-author's edit or delete, so the popover does not
  // offer them; resolving and revising stay available to everyone.
  it("offers Edit and Delete only to the comment's author or an admin", () => {
    const pristineAuth = useAuthStore.getState();
    const popoverFor = (user: { id: string; role: string }) => {
      useAuthStore.setState({ user: { ...pristineAuth.user, ...user } as never });
      const el = render({
        currentTimecode: 15,
        comments: [makeComment({ id: "c1", authorId: "author-1" })],
        storePatch: { selectedCommentId: "c1" },
      });
      const popover = el.querySelector('[data-testid="existing-popover"]');
      const result = [popover?.getAttribute("data-can-edit"), popover?.getAttribute("data-can-delete")];
      act(() => root?.unmount());
      root = null;
      return result;
    };
    try {
      expect(popoverFor({ id: "teammate-1", role: "user" })).toEqual(["no", "no"]);
      expect(popoverFor({ id: "author-1", role: "user" })).toEqual(["yes", "yes"]);
      expect(popoverFor({ id: "admin-1", role: "admin" })).toEqual(["yes", "yes"]);
    } finally {
      useAuthStore.setState(pristineAuth, true);
    }
  });
});
