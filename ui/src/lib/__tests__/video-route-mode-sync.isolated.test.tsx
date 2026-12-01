import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { VideoStudioHandoffCard } from "../../components/chat/VideoStudioHandoffCard";
import { type AgentV2RouteMode, buildAgentV2RouteSearchParams, readAgentV2RouteState } from "../agent-v2-route-state";
import { setVideoStudioEnabledForTests } from "../video-studio-availability";
import { useVideoRouteModeSync } from "../video-studio-navigation";

beforeAll(() => setVideoStudioEnabledForTests(true));
afterAll(() => setVideoStudioEnabledForTests(null));

let root: Root | null = null;
let pending = false;
let editorMounts = 0;
let refusals = 0;
const videoPath = "/tasks/task?view=video";
const previewPath = "/tasks/task?view=preview&file=video%2Frenders%2Ffinal.mp4";

function Editor() {
  useEffect(() => {
    editorMounts++;
  }, []);
  return <span>My edited timeline</span>;
}

function Task() {
  const [searchParams, setSearchParams] = useSearchParams();
  const routeMode = readAgentV2RouteState(searchParams).mode;
  const [mode, setMode] = useState<AgentV2RouteMode>(routeMode);
  const canLeaveCanonicalRef = useRef<(() => boolean) | null>(() => !pending);
  useVideoRouteModeSync({
    routeMode,
    currentMode: mode,
    canLeaveCanonicalRef,
    setMode,
    restoreVideoRoute: () => {
      refusals++;
      setSearchParams((current) => buildAgentV2RouteSearchParams(current, { mode: "video", filePath: null }), {
        replace: true,
      });
    },
  });
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <>
      <output>{`${location.pathname}${location.search}`}</output>
      <VideoStudioHandoffCard
        handoff={{
          kind: "generate",
          projectId: "project",
          shotId: "shot",
          filePath: "video/renders/final.mp4",
          fileId: "file",
          jobId: "job",
        }}
      />
      <Link to={videoPath}>Open video</Link>
      <button type="button" onClick={() => navigate(-1)}>
        Back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        Forward
      </button>
      <button type="button" onClick={() => setMode("files")}>
        Local transition
      </button>
      <span data-mode={mode}>{mode}</span>
      {mode === "video" ? <Editor /> : <span>Other panel</span>}
    </>
  );
}

async function renderAt(path = videoPath) {
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  editorMounts = 0;
  refusals = 0;
  root = createRoot(container as unknown as HTMLElement);
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/tasks/:taskId" element={<Task />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return container as unknown as HTMLElement;
}

async function click(container: HTMLElement, name: string) {
  const element = Array.from(container.querySelectorAll("a,button")).find((item) => item.textContent === name);
  if (!(element instanceof HTMLElement)) throw new Error(`missing ${name}`);
  await act(async () => element.click());
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("same-task video route synchronization", () => {
  test("a same-task video link opens the canonical task route without legacy identities", async () => {
    pending = false;
    const container = await renderAt(previewPath);
    await click(container, "Open video");
    expect(container.querySelector("output")?.textContent).toBe(videoPath);
    expect(container.querySelector('[data-mode="video"]')).not.toBeNull();
  });

  test("Watch video retains a pending editor and replaces the refused history destination", async () => {
    pending = true;
    const container = await renderAt();
    await click(container, "Watch video");
    expect(container.querySelector("output")?.textContent).toBe(videoPath);
    expect(container.textContent).toContain("My edited timeline");
    expect(editorMounts).toBe(1);
    expect(refusals).toBe(1);
    await click(container, "Back");
    await click(container, "Forward");
    expect(container.querySelector("output")?.textContent).toBe(videoPath);
    expect(editorMounts).toBe(1);
    expect(refusals).toBe(1);
    pending = false;
    await click(container, "Watch video");
    expect(container.querySelector("output")?.textContent).toBe(previewPath);
    expect(container.querySelector("[data-mode]")?.textContent).toBe("preview");
    expect(container.textContent).not.toContain("My edited timeline");
  });

  test("allows a saved timeline to open Watch video", async () => {
    pending = false;
    const container = await renderAt();
    await click(container, "Watch video");
    expect(container.querySelector("[data-mode]")?.textContent).toBe("preview");
    expect(refusals).toBe(0);
  });

  test("does not replay an unchanged URL over a local mode transition", async () => {
    pending = false;
    const container = await renderAt();
    await click(container, "Local transition");
    expect(container.querySelector("[data-mode]")?.textContent).toBe("files");
    expect(refusals).toBe(0);
  });

  test("keeps an initial preview deep link", async () => {
    pending = true;
    const container = await renderAt(previewPath);
    expect(container.querySelector("[data-mode]")?.textContent).toBe("preview");
    expect(refusals).toBe(0);
    expect(editorMounts).toBe(0);
  });
});
