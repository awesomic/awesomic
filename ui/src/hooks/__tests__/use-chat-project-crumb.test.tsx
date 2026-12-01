import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatProjectCrumb } from "../../lib/chat-project-crumb";
import { useProjectStore } from "../../stores/project-store";
import { useChatProjectCrumb } from "../use-chat-project-crumb";

const originalState = useProjectStore.getState();
let root: Root | null = null;
let crumb: ChatProjectCrumb | null = null;

function Probe({ projectId }: { projectId: string | null }) {
  crumb = useChatProjectCrumb({ taskMetadataResolved: true, projectId, project: null, projectReadSettled: true });
  return null;
}

async function renderFor(projectId: string | null): Promise<ChatProjectCrumb | null> {
  if (!root) {
    const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  }
  const mounted = root;
  await act(async () => mounted.render(<Probe projectId={projectId} />));
  return crumb;
}

afterEach(async () => {
  const mounted = root;
  if (mounted) await act(async () => mounted.unmount());
  root = null;
  useProjectStore.setState(originalState, true);
});

describe("useChatProjectCrumb", () => {
  test("a failed project list fetch ends in Project unavailable, not a permanent Loading…", async () => {
    useProjectStore.setState({ projects: [], fetchProjects: () => Promise.reject(new Error("network down")) });
    expect(await renderFor("gone")).toEqual({ kind: "unavailable" });
  });

  test("a new lookup waits for its own fetch, not the previous project's answer", async () => {
    useProjectStore.setState({ projects: [], fetchProjects: () => Promise.resolve() });
    expect(await renderFor("p1")).toEqual({ kind: "unavailable" });

    // The probe subscribes to fetchProjects, so swapping it re-renders: keep that inside act.
    await act(async () => useProjectStore.setState({ fetchProjects: () => new Promise<void>(() => {}) }));
    expect(await renderFor("p2")).toEqual({ kind: "loading" });
    await renderFor(null);
    expect(await renderFor("p1")).toEqual({ kind: "loading" });
  });
});
