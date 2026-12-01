import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { AgentProvider } from "@/api/agent-session";
import { ApiError } from "@/api/client";
import { type WorkItemDetail, type WorkItemPatch, workItemsApi } from "@/api/work-items";
import { useProjectLookup } from "@/hooks/use-project-by-id";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { useAuthStore } from "@/stores/auth-store";

type Snapshot = { detail: WorkItemDetail | null; busy: boolean; conflict: boolean };
type Entry = {
  snapshot: Snapshot;
  listeners: Set<() => void>;
  pending: Promise<void> | null;
  generation: number;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup?: () => void;
};
const entries = new Map<string, Entry>();
const empty: Snapshot = { detail: null, busy: false, conflict: false };
function entryFor(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { snapshot: empty, listeners: new Set(), pending: null, generation: 0, dirty: false, timer: null };
    entries.set(key, entry);
  }
  return entry;
}
function update(entry: Entry, patch: Partial<Snapshot>) {
  entry.snapshot = { ...entry.snapshot, ...patch };
  for (const fn of entry.listeners) fn();
}
async function load(entry: Entry, chatId: string) {
  if (entry.pending) {
    entry.dirty = true;
    return entry.pending;
  }
  const ticket = ++entry.generation;
  entry.pending = (async () => {
    try {
      do {
        entry.dirty = false;
        try {
          const link = await workItemsApi.forChat(chatId);
          const detail = link ? await workItemsApi.get(link.id) : null;
          if (ticket === entry.generation) update(entry, { detail: detail?.workItem.archivedAt ? null : detail });
        } catch {
          if (ticket === entry.generation) update(entry, { detail: null });
        }
      } while (entry.dirty && ticket === entry.generation);
    } finally {
      if (ticket === entry.generation) entry.pending = null;
    }
  })();
  return entry.pending;
}
export function workItemHintMatches(detail: WorkItemDetail | null, event: Event): boolean {
  const payload = (event as CustomEvent).detail;
  const id =
    payload?.workItemId ?? payload?.work_item_id ?? payload?.payload?.workItemId ?? payload?.payload?.work_item_id;
  return !detail || !id || id === detail.workItem.id;
}
export function useTaskHeader(chatId: string) {
  const user = useAuthStore((s) => s.user);
  const accessGeneration = useAuthStore((s) => s.accessGeneration);
  const enabled = isChatV1Enabled(user);
  const key = enabled && chatId ? `${user?.id}:${accessGeneration}:${chatId}` : "";
  const entry = entryFor(key);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => {};
      entry.listeners.add(listener);
      if (entry.listeners.size === 1) {
        void load(entry, chatId);
        const changed = (event: Event) => {
          if (!workItemHintMatches(entry.snapshot.detail, event)) return;
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            entry.timer = null;
            void load(entry, chatId);
          }, 250);
        };
        window.addEventListener("studio:work-item-changed", changed);
        entry.cleanup = () => window.removeEventListener("studio:work-item-changed", changed);
      }
      return () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) {
          entry.cleanup?.();
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
          entry.generation++;
          entry.pending = null;
          entry.snapshot = empty;
        }
      };
    },
    [key, entry, chatId],
  );
  const state = useSyncExternalStore(
    subscribe,
    () => (key ? entry.snapshot : empty),
    () => empty,
  );
  const reload = useCallback(() => (key ? load(entry, chatId) : Promise.resolve()), [key, entry, chatId]);
  const { project } = useProjectLookup(state.detail?.workItem.projectId ?? null);
  const patch = async (changes: Omit<WorkItemPatch, "version">) => {
    const detail = entry.snapshot.detail;
    if (!detail || entry.snapshot.busy || entry.snapshot.conflict) return false;
    const generation = entry.generation;
    const current = () => entry.listeners.size > 0 && entry.generation === generation;
    update(entry, { busy: true });
    try {
      await workItemsApi.patch(detail.workItem.id, { version: detail.workItem.version, ...changes });
      if (!current()) return false;
      await reload();
      return entry.listeners.size > 0;
    } catch (error) {
      if (!current()) return false;
      if (error instanceof ApiError && error.status === 409) {
        await reload();
        update(entry, { conflict: true });
        toast.error("This task changed. Compare the latest values before overwriting.");
      } else toast.error("Couldn't update task. Try again.");
      return false;
    } finally {
      if (entry.listeners.size) update(entry, { busy: false });
    }
  };
  return {
    detail: state.detail,
    reload,
    patch,
    busy: state.busy,
    conflict: state.conflict,
    acknowledgeConflict: () => update(entry, { conflict: false }),
    canEdit: project?.currentUserCanEdit === true,
  };
}

/** Chat v1: the agent a task is assigned to, so its composer starts there before the first turn. */
export function useTaskAssignedAgent(chatId: string): AgentProvider | null {
  const item = useTaskHeader(chatId).detail?.workItem;
  return item?.assigneeKind === "agent" && item.agentProvider ? (item.agentProvider as AgentProvider) : null;
}
