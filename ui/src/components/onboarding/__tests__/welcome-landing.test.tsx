import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { AuthUser } from "@/api/auth";
import { HOME_PATH } from "@/lib/new-task-draft";
import { type OnboardingState, WELCOME_REPLAY_PATH } from "@/lib/onboarding/onboarding-state";
import { useAuthStore } from "@/stores/auth-store";
import { resetLiveAuthenticatedState } from "@/stores/authenticated-state-registry";

let saveFails = false;
// When set, the save waits on it, so a test can change the signed-in user mid-save.
let saveGate: Promise<void> | null = null;
mock.module("@/api/onboarding", () => ({
  updateWelcomeApi: async (status: string) => {
    if (saveGate) await saveGate;
    if (saveFails) throw new Error("offline");
    return { onboarding: { welcome: { status, at: "2026-10-08T00:00:00.000Z" } } };
  },
}));

const { useNewTaskWelcome } = await import("../use-new-task-welcome");
const { WelcomeLanding } = await import("../welcome-landing");

const noop = () => {};

function NewPage() {
  const welcome = useNewTaskWelcome({ onExplore: noop, onImportMemory: noop });
  const navigate = useNavigate();
  const { search } = useLocation();
  return (
    <div>
      <p id="page">new:{welcome.open ? "welcome-open" : "welcome-closed"}</p>
      <p id="search">{search}</p>
      <button type="button" id="skip" onClick={() => welcome.finish("skip")} />
      <button type="button" id="explore" onClick={() => welcome.finish("explore")} />
      <button type="button" id="recents" onClick={() => navigate("/recents")} />
      <button type="button" id="replay" onClick={() => navigate(WELCOME_REPLAY_PATH)} />
    </div>
  );
}

function setupDom(): { root: Root; document: Document } {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: parsed.document,
    window: parsed.window,
    navigator: parsed.window.navigator,
    HTMLElement: parsed.window.HTMLElement,
    Element: parsed.window.Element,
    Node: parsed.window.Node,
    Event: parsed.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), document: parsed.document as unknown as Document };
}

let root: Root | null = null;

async function renderAt(path: string, userId: string, onboarding: OnboardingState | undefined): Promise<Document> {
  useAuthStore.setState({ user: { id: userId, email: `${userId}@example.com`, onboarding } as AuthUser });
  const dom = setupDom();
  root = dom.root;
  await act(async () => {
    dom.root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/recents"
            element={
              <WelcomeLanding>
                <p id="page">recents</p>
              </WelcomeLanding>
            }
          />
          <Route
            path={HOME_PATH}
            element={
              <WelcomeLanding>
                <p id="page">board</p>
              </WelcomeLanding>
            }
          />
          <Route path="/tasks" element={<Navigate to={HOME_PATH} replace />} />
          <Route path="/tasks/:taskId" element={<p id="page">task</p>} />
          <Route path="/explore" element={<NewPage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return dom.document;
}

function page(document: Document): string | null | undefined {
  return document.getElementById("page")?.textContent;
}

async function click(document: Document, id: string): Promise<void> {
  await act(async () => {
    document.getElementById(id)?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("WelcomeLanding", () => {
  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    saveFails = false;
    saveGate = null;
    useAuthStore.setState({ isImpersonating: false });
  });

  it("sends an account that still owes the welcome from the default landing to /new", async () => {
    const document = await renderAt("/recents", "fresh", {});
    expect(page(document)).toBe("new:welcome-open");
  });

  it("leaves answered accounts and not-yet-loaded state on /recents", async () => {
    const at = "2026-10-01T00:00:00.000Z";
    expect(page(await renderAt("/recents", "done", { welcome: { status: "done", at } }))).toBe("recents");
    act(() => root?.unmount());
    expect(page(await renderAt("/recents", "skipped", { welcome: { status: "skipped", at } }))).toBe("recents");
    act(() => root?.unmount());
    expect(page(await renderAt("/recents", "unknown", undefined))).toBe("recents");
  });

  it("leaves support on /recents while impersonating an account that still owes the welcome", async () => {
    useAuthStore.setState({ isImpersonating: true });
    const document = await renderAt("/recents", "impersonated", {});
    expect(page(document)).toBe("recents");
  });

  it("keeps a carried prompt on /recents", async () => {
    const document = await renderAt("/recents?prompt=hello", "with-prompt", {});
    expect(page(document)).toBe("recents");
  });

  it("sends a pending account from My Tasks, including the Marketplace /tasks link, to /new", async () => {
    let document = await renderAt(HOME_PATH, "board-fresh", {});
    expect(page(document)).toBe("new:welcome-open");
    act(() => root?.unmount());
    document = await renderAt("/tasks", "tasks-fresh", {});
    expect(page(document)).toBe("new:welcome-open");
    expect(document.getElementById("search")?.textContent).toBe("");
  });

  it("leaves direct links to a task alone", async () => {
    const document = await renderAt("/tasks/abc", "deep-link", {});
    expect(page(document)).toBe("task");
  });

  it("leaves answered accounts on My Tasks", async () => {
    const at = "2026-10-01T00:00:00.000Z";
    expect(page(await renderAt(HOME_PATH, "board-done", { welcome: { status: "done", at } }))).toBe("board");
    act(() => root?.unmount());
    expect(page(await renderAt("/tasks", "tasks-skipped", { welcome: { status: "skipped", at } }))).toBe("board");
  });

  it("keeps Skip on /new, saved as skipped, even when the visit was headed for My Tasks", async () => {
    const document = await renderAt("/tasks", "skips", {});
    await click(document, "skip");
    expect(page(document)).toBe("new:welcome-closed");
    expect(useAuthStore.getState().user?.onboarding?.welcome?.status).toBe("skipped");
  });

  it("keeps the welcome's own actions on /new", async () => {
    const document = await renderAt(HOME_PATH, "writes", {});
    await click(document, "explore");
    expect(page(document)).toBe("new:welcome-closed");
    expect(useAuthStore.getState().user?.onboarding?.welcome?.status).toBe("done");
  });

  it("does not bounce back to the welcome once it is answered", async () => {
    const document = await renderAt("/recents", "answers", {});
    await click(document, "skip");
    expect(page(document)).toBe("new:welcome-closed");
    expect(useAuthStore.getState().user?.onboarding?.welcome?.status).toBe("skipped");
    await click(document, "recents");
    expect(page(document)).toBe("recents");
  });

  it("does not reopen in the same tab when the save fails and rolls back", async () => {
    saveFails = true;
    const document = await renderAt("/recents", "offline", {});
    await click(document, "skip");
    expect(useAuthStore.getState().user?.onboarding).toEqual({});
    await click(document, "recents");
    expect(page(document)).toBe("recents");
  });

  it("shows the welcome again after a failed save, sign-out and sign-in to the same account", async () => {
    saveFails = true;
    const answered = await renderAt("/recents", "relogin", {});
    await click(answered, "skip");
    expect(useAuthStore.getState().user?.onboarding).toEqual({});
    act(() => root?.unmount());
    // Sign-out and every principal change retire user-scoped state through this registry.
    resetLiveAuthenticatedState();
    const signedBackIn = await renderAt("/recents", "relogin", {});
    expect(page(signedBackIn)).toBe("new:welcome-open");
  });

  it("replays the welcome from the account menu for an account that already answered it", async () => {
    const at = "2026-10-01T00:00:00.000Z";
    const document = await renderAt(WELCOME_REPLAY_PATH, "replays", { welcome: { status: "skipped", at } });
    expect(page(document)).toBe("new:welcome-open");
    await click(document, "explore");
    expect(page(document)).toBe("new:welcome-closed");
    // The replay request leaves the address, so a reload keeps the stories closed.
    expect(document.getElementById("search")?.textContent).toBe("");
    expect(useAuthStore.getState().user?.onboarding?.welcome?.status).toBe("done");
  });

  it("replays the welcome again after it was already answered in this tab", async () => {
    const document = await renderAt("/explore", "replays-twice", {});
    await click(document, "skip");
    expect(page(document)).toBe("new:welcome-closed");
    await click(document, "replay");
    expect(page(document)).toBe("new:welcome-open");
    await click(document, "skip");
    expect(page(document)).toBe("new:welcome-closed");
  });

  for (const fails of [false, true]) {
    it(`keeps a ${fails ? "failed" : "confirmed"} save from landing on the next account to sign in`, async () => {
      saveFails = fails;
      let release = noop;
      saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const document = await renderAt("/explore", "first-user", {});
      await click(document, "skip");
      resetLiveAuthenticatedState();
      const nextFlags: OnboardingState = { welcome: { status: "done", at: "2026-09-01T00:00:00.000Z" } };
      useAuthStore.setState({
        user: { id: "next-user", email: "next-user@example.com", onboarding: nextFlags } as AuthUser,
      });
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(useAuthStore.getState().user?.id).toBe("next-user");
      expect(useAuthStore.getState().user?.onboarding).toEqual(nextFlags);
    });
  }
});
