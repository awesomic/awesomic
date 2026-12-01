import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { readAgentV2RouteState } from "../../lib/agent-v2-route-state";
import { setVideoStudioEnabledForTests } from "../../lib/video-studio-availability";
import { useVideoStudioStore } from "../../stores/video-studio-store";
import { useAgentVideoContext } from "../use-agent-video-context";

beforeAll(() => setVideoStudioEnabledForTests(true));
afterAll(() => setVideoStudioEnabledForTests(null));

const originalState = useVideoStudioStore.getState();
const oldHandoff = "view=video&video=project-1&shot=shot-1&node_type=video_generation&asset=take-1&handoff=agent";

async function contextFor(canonicalProjectId: string | null, query = oldHandoff) {
  let result!: ReturnType<typeof useAgentVideoContext>;
  function PromptContext() {
    result = useAgentVideoContext(canonicalProjectId, readAgentV2RouteState(new URLSearchParams(query)));
    return null;
  }
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<PromptContext />));
  await act(async () => root.unmount());
  return result;
}

afterEach(() => useVideoStudioStore.setState(originalState, true));

describe("task video prompt context", () => {
  test("a canonical task with an old handoff URL has no legacy preview or prepared context", async () => {
    const flush = mock(async () => {});
    useVideoStudioStore.setState({ projectId: "project-1", graphRevision: 7, flush });
    const context = await contextFor("project-1");
    expect(context.promptVideoContext).toBeNull();
    expect(await context.prepareVideoContext()).toBeNull();
    expect(flush).not.toHaveBeenCalled();
  });

  test("a canonical task never adopts another legacy project from its URL", async () => {
    const flush = mock(async () => {});
    useVideoStudioStore.setState({ projectId: "project-1", flush });
    const context = await contextFor("canonical-project-2");
    expect(context.promptVideoContext).toBeNull();
    expect(await context.prepareVideoContext()).toBeNull();
    expect(flush).not.toHaveBeenCalled();
  });

  test("a project-less task previews its selected shot and take, then waits for the flushed revision", async () => {
    let release!: () => void;
    const flush = mock(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      useVideoStudioStore.setState({ graphRevision: 8 });
    });
    useVideoStudioStore.setState({ projectId: "project-1", graphRevision: 7, flush });
    const context = await contextFor(null);
    const expected = {
      videoProjectId: "project-1",
      graphRevision: 7,
      nodeId: "shot-1",
      nodeType: "video_generation",
      assetId: "take-1",
    };
    expect(context.promptVideoContext).toEqual(expected);
    let settled = false;
    const prepared = context.prepareVideoContext().then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    release();
    expect(await prepared).toEqual({ ...expected, graphRevision: 8 });
    const next = await contextFor(null, oldHandoff.replace("shot-1", "shot-2").replace("take-1", "take-2"));
    expect(next.promptVideoContext).toEqual({ ...expected, graphRevision: 8, nodeId: "shot-2", assetId: "take-2" });
  });

  test("a project-less task blocks sending when its canvas cannot save", async () => {
    useVideoStudioStore.setState({
      projectId: "project-1",
      flush: async () => {
        throw new Error("conflict");
      },
    });
    await expect((await contextFor(null)).prepareVideoContext()).rejects.toThrow(
      "Couldn't save the Video Studio canvas. Resolve the conflict before sending this edit.",
    );
  });

  test("a different open canvas contributes neither flush nor graph revision", async () => {
    const flush = mock(async () => {});
    useVideoStudioStore.setState({ projectId: "another-project", graphRevision: 99, flush });
    const context = await contextFor(null);
    expect(context.promptVideoContext).not.toHaveProperty("graphRevision");
    expect(await context.prepareVideoContext()).toEqual(context.promptVideoContext);
    expect(flush).not.toHaveBeenCalled();
  });

  test("plain canonical Video and non-video routes supply no legacy selection", async () => {
    for (const [projectId, query] of [
      ["project-1", "view=video"],
      [null, "view=chat&video=project-1"],
    ] as const) {
      const context = await contextFor(projectId, query);
      expect(context.promptVideoContext).toBeNull();
      expect(await context.prepareVideoContext()).toBeNull();
    }
  });
});
