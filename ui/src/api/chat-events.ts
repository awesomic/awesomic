import { snakeToCamel } from "./case";
import { API_BASE } from "./client";
export type UserChatEvent = { type: string; payload: Record<string, unknown> };
type Listener = (event: UserChatEvent) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;
let identity: string | null = null;
let connected = false;
let opened = false;
let readyFallbackTimer: ReturnType<typeof setTimeout> | undefined;
const LEGACY_READY_FALLBACK_MS = 1000;
/** Wire value of the worker's readiness frame (`USER_EVENTS_READY_TYPE` in user-events-sse.ts). */
export const READY_TYPE = "connected";
/**
 * One authenticated user stream, shared by every mounted chat surface.
 * `connected`: the stream is up (first open, or a late subscriber joining it); nothing was missed.
 * `reconnected`: it dropped and came back, so consumers refetch what hints may have missed.
 */
export function subscribeUserChatEvents(token: string, listener: Listener): () => void {
  if (identity !== token) {
    source?.close();
    clearTimeout(readyFallbackTimer);
    readyFallbackTimer = undefined;
    source = null;
    connected = false;
    opened = false;
    listeners.clear();
    identity = token;
  }
  listeners.add(listener);
  // A late subscriber already made its own initial fetch, so it learns the stream is up, not that it came back.
  if (connected) listener({ type: "connected", payload: {} });
  else if (opened) listener({ type: "disconnected", payload: {} });
  if (!source) {
    source = new EventSource(`${API_BASE}/me/events?access_token=${encodeURIComponent(token)}`);
    source.onmessage = ({ data }) => {
      try {
        const raw: unknown = JSON.parse(data);
        if (!raw || typeof raw !== "object" || !("type" in raw) || !("payload" in raw)) return;
        const { type, payload } = raw;
        if (typeof type !== "string" || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
        const parsed = snakeToCamel(payload) as Record<string, unknown>;
        if (type === READY_TYPE) {
          clearTimeout(readyFallbackTimer);
          readyFallbackTimer = undefined;
          connected = true;
          const readinessType = opened ? "reconnected" : "connected";
          opened = true;
          for (const notify of listeners) notify({ type: readinessType, payload: parsed });
          return;
        }
        if (type === "work_item_changed" && typeof parsed.workItemId === "string")
          window.dispatchEvent(new CustomEvent("studio:work-item-changed", { detail: parsed }));
        for (const notify of listeners) notify({ type, payload: parsed });
      } catch {
        /* malformed hints cannot affect authorized REST data */
      }
    };
    source.onerror = () => {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = undefined;
      connected = false;
      // A stream that failed before it ever opened has no earlier open to compare with, but hints may be lost all the same.
      opened = true;
      for (const notify of listeners) notify({ type: "disconnected", payload: {} });
    };
    // Older workers do not emit the explicit readiness envelope. Keep rollout
    // compatibility without using transport `open` as immediate readiness.
    source.onopen = () => {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = setTimeout(() => {
        if (connected || !source) return;
        connected = true;
        const type = opened ? "reconnected" : "connected";
        opened = true;
        for (const notify of listeners) notify({ type, payload: {} });
      }, LEGACY_READY_FALLBACK_MS);
    };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      source?.close();
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = undefined;
      source = null;
      identity = null;
      connected = false;
      opened = false;
    }
  };
}
