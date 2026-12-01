import { getBrowserSession } from "../../api/browser";
import { useBrowserStore } from "./browser-store";
import { START_POLL_MS, START_TIMEOUT_MS } from "./browser-view-state";

/**
 * One start loop per project, shared by every tab of that project in this
 * window: ask the server to start the person's browser, then keep asking while
 * it answers `starting`, up to five minutes.
 */

const running = new Map<string, Promise<void>>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function startBrowserSession(projectId: string): Promise<void> {
  const existing = running.get(projectId);
  if (existing) return existing;
  const loop = runStart(projectId).finally(() => running.delete(projectId));
  running.set(projectId, loop);
  return loop;
}

async function runStart(projectId: string): Promise<void> {
  const store = useBrowserStore.getState();
  const startedAt = Date.now();
  const previous = store.sessions[projectId];
  if (!previous || previous.status !== "ready") store.setSessionView(projectId, { status: "loading" });
  try {
    let session = await getBrowserSession(projectId, true);
    useBrowserStore.getState().applySession(projectId, session, startedAt);
    // `asleep` here means the start was not seen (another worker answered): ask to start again.
    while (session.state === "starting" || session.state === "asleep") {
      if (Date.now() - startedAt >= START_TIMEOUT_MS) {
        useBrowserStore.getState().setSessionView(projectId, { status: "unavailable", reason: "timed_out" });
        return;
      }
      await sleep(START_POLL_MS);
      session = await getBrowserSession(projectId, session.state === "asleep");
      useBrowserStore.getState().applySession(projectId, session, startedAt);
    }
  } catch (error) {
    console.warn("[browser] session start failed", error);
    useBrowserStore.getState().setSessionView(projectId, { status: "unavailable", reason: "start_failed" });
  }
}

/** Reads the tab list without waking anything; used when another device or the agent changed it. */
export async function refreshBrowserSession(projectId: string): Promise<void> {
  try {
    const session = await getBrowserSession(projectId, false);
    const current = useBrowserStore.getState().sessions[projectId];
    // A start in progress keeps its own clock.
    const startedAt = current?.status === "starting" ? current.startedAt : Date.now();
    useBrowserStore.getState().applySession(projectId, session, startedAt);
  } catch (error) {
    console.warn("[browser] session refresh failed", error);
  }
}
