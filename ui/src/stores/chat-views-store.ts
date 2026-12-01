import { create } from "zustand";
import type { AgentViewPanelItem, AgentViewPanelMode } from "../components/task/agent-view-items";
import type { AgentV2RouteMode } from "../lib/agent-v2-route-state";

/**
 * What a chat on screen offers the tab strip's "+" launcher: its views, which
 * one sits beside it, and how to open one. Only the chat page knows the file a
 * Preview should show or the Video Studio project to return to, so it opens
 * the view itself; the launcher, outside every pane, asks it through here.
 */
export interface ChatViewsEntry {
  title: string;
  projectId: string | null;
  views: AgentViewPanelItem[];
  /** The view beside the chat right now. */
  activeMode: AgentV2RouteMode | null;
  /** Opens (or focuses) a view beside the chat; `background` adds its tab without switching. */
  open: (mode: AgentViewPanelMode, options?: { background?: boolean }) => void;
}

/** Asks a view whether it may close; it explains a refusal itself (a toast). */
export type ViewLeaveCheck = () => Promise<boolean>;

interface ChatViewsState {
  /** Keyed by the chat's tab id. */
  byTabId: Record<string, ChatViewsEntry>;
  register: (tabId: string, entry: ChatViewsEntry) => void;
  /** Drops the entry only if it is still the one this chat registered. */
  unregister: (tabId: string, entry: ChatViewsEntry) => void;
  /**
   * Keyed by a view tab's id: what closing it from outside its page — the chat
   * header beside it — must ask first, e.g. Video Studio's unsaved timeline.
   */
  leaveChecks: Record<string, ViewLeaveCheck>;
  registerLeaveCheck: (tabId: string, check: ViewLeaveCheck) => void;
  /** Drops the check only if it is still the one this view registered. */
  unregisterLeaveCheck: (tabId: string, check: ViewLeaveCheck) => void;
}

function without<T>(record: Record<string, T>, key: string, value: T): Record<string, T> | null {
  if (record[key] !== value) return null;
  const next = { ...record };
  delete next[key];
  return next;
}

export const useChatViewsStore = create<ChatViewsState>()((set) => ({
  byTabId: {},
  register: (tabId, entry) => set((state) => ({ byTabId: { ...state.byTabId, [tabId]: entry } })),
  unregister: (tabId, entry) =>
    set((state) => {
      const byTabId = without(state.byTabId, tabId, entry);
      return byTabId ? { byTabId } : state;
    }),
  leaveChecks: {},
  registerLeaveCheck: (tabId, check) => set((state) => ({ leaveChecks: { ...state.leaveChecks, [tabId]: check } })),
  unregisterLeaveCheck: (tabId, check) =>
    set((state) => {
      const leaveChecks = without(state.leaveChecks, tabId, check);
      return leaveChecks ? { leaveChecks } : state;
    }),
}));

/** Whether the view tab may close now; a tab with no page asking anything may. */
export function canCloseViewTab(tabId: string): Promise<boolean> {
  const check = useChatViewsStore.getState().leaveChecks[tabId];
  return check ? check() : Promise.resolve(true);
}
