import { create } from "zustand";
import type { BrowserSession, BrowserTab } from "../../api/browser";
import type { BrowserStartStage, BrowserUnavailableReason } from "../../lib/browser-contract";
import { registerAuthenticatedStateReset } from "../../stores/authenticated-state-registry";

/**
 * What this window knows about the person's remote browser tabs: their live
 * page facts (title, address, loading, who drives), the session state per
 * project, tabs being created, and tabs that no longer exist. Never persisted:
 * the project's computer owns this state, and a reload asks it again.
 */

type BrowserSessionView =
  | { status: "loading" }
  | { status: "starting"; stage: BrowserStartStage; startedAt: number }
  | { status: "ready" }
  | { status: "unavailable"; reason: BrowserUnavailableReason | "timed_out" };

/** A tab the person asked for whose remote tab is still being created. */
interface PendingBrowserTab {
  projectId: string;
  url: string;
}

interface CloseConfirmRequest {
  localTabId: string;
  projectId: string;
  tabId: string;
  host: string;
}

interface BrowserMetaState {
  tabs: Record<string, BrowserTab>;
  /** Remote tab ids per project, in the host's order. */
  projectTabs: Record<string, string[]>;
  /** Projects whose whole tab list the server has answered (a session read), so a tab missing from it is not this person's. */
  listed: Record<string, true>;
  sessions: Record<string, BrowserSessionView>;
  pending: Record<string, PendingBrowserTab>;
  /** Tab ids the host said are gone. */
  gone: Record<string, true>;
  closeConfirm: CloseConfirmRequest | null;
  applySession: (projectId: string, session: BrowserSession, startedAt?: number) => void;
  setSessionView: (projectId: string, view: BrowserSessionView) => void;
  upsertTab: (projectId: string, tab: BrowserTab) => void;
  patchTab: (tabId: string, patch: Partial<BrowserTab>) => void;
  markGone: (tabId: string) => void;
  forgetTab: (projectId: string, tabId: string) => void;
  setPending: (localTabId: string, pending: PendingBrowserTab | null) => void;
  setCloseConfirm: (request: CloseConfirmRequest | null) => void;
}

const INITIAL = {
  tabs: {},
  projectTabs: {},
  listed: {},
  sessions: {},
  pending: {},
  gone: {},
  closeConfirm: null,
} satisfies Partial<BrowserMetaState>;

function sessionViewOf(
  session: BrowserSession,
  startedAt: number,
  current: BrowserSessionView | undefined,
): BrowserSessionView | undefined {
  // An asleep browser is only read, never started: whatever this window shows for it stays.
  if (session.state === "asleep") return current;
  if (session.state === "ready") return { status: "ready" };
  if (session.state === "unavailable") return { status: "unavailable", reason: session.reason ?? "start_failed" };
  return { status: "starting", stage: session.stage ?? "waking_computer", startedAt };
}

function withSessionView(
  sessions: BrowserMetaState["sessions"],
  projectId: string,
  view: BrowserSessionView | undefined,
): BrowserMetaState["sessions"] {
  if (!view) return sessions;
  return sessions[projectId] === view ? sessions : { ...sessions, [projectId]: view };
}

export const useBrowserStore = create<BrowserMetaState>()((set) => ({
  ...INITIAL,
  applySession: (projectId, session, startedAt = Date.now()) =>
    set((state) => {
      const tabs = { ...state.tabs };
      const gone = { ...state.gone };
      for (const tab of session.tabs) {
        tabs[tab.tabId] = tab;
        delete gone[tab.tabId];
      }
      const ids = session.tabs.map((tab) => tab.tabId);
      // A ready browser lists every tab it has, so a tab it no longer lists is gone.
      if (session.state === "ready") {
        for (const id of state.projectTabs[projectId] ?? []) if (!ids.includes(id)) gone[id] = true;
      }
      return {
        tabs,
        gone,
        projectTabs: { ...state.projectTabs, [projectId]: ids },
        listed: state.listed[projectId] ? state.listed : { ...state.listed, [projectId]: true },
        sessions: withSessionView(
          state.sessions,
          projectId,
          sessionViewOf(session, startedAt, state.sessions[projectId]),
        ),
      };
    }),
  setSessionView: (projectId, view) => set((state) => ({ sessions: { ...state.sessions, [projectId]: view } })),
  upsertTab: (projectId, tab) =>
    set((state) => {
      const ids = state.projectTabs[projectId] ?? [];
      const gone = { ...state.gone };
      delete gone[tab.tabId];
      return {
        tabs: { ...state.tabs, [tab.tabId]: tab },
        gone,
        projectTabs: ids.includes(tab.tabId)
          ? state.projectTabs
          : { ...state.projectTabs, [projectId]: [...ids, tab.tabId] },
      };
    }),
  patchTab: (tabId, patch) =>
    set((state) => {
      const current = state.tabs[tabId];
      return current ? { tabs: { ...state.tabs, [tabId]: { ...current, ...patch } } } : state;
    }),
  markGone: (tabId) => set((state) => (state.gone[tabId] ? state : { gone: { ...state.gone, [tabId]: true } })),
  forgetTab: (projectId, tabId) =>
    set((state) => ({
      gone: { ...state.gone, [tabId]: true },
      projectTabs: {
        ...state.projectTabs,
        [projectId]: (state.projectTabs[projectId] ?? []).filter((id) => id !== tabId),
      },
    })),
  setPending: (localTabId, pending) =>
    set((state) => {
      const next = { ...state.pending };
      if (pending) next[localTabId] = pending;
      else delete next[localTabId];
      return { pending: next };
    }),
  setCloseConfirm: (closeConfirm) => set({ closeConfirm }),
}));

registerAuthenticatedStateReset("browser-store", () => useBrowserStore.setState(INITIAL));
