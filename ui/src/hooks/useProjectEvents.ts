import { useEffect, useRef } from "react";
import { BROWSER_TABS_CHANGED_EVENT } from "../lib/browser-contract";
import { STORAGE_KEYS } from "../lib/storage-keys";

/**
 * Subscribe to a project-scoped SSE channel (URL-import status, future
 * project lifecycle events). Distinct from RunLifecycleProvider — that
 * one is bound to a runId and replays from the persistent event store;
 * this one is ephemeral, pure pub/sub. The consumer is expected to call
 * a REST endpoint to reconcile state if a connection drop is suspected.
 */

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const INITIAL_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 15000;

export interface ProjectEventEnvelope {
  type: string;
  payload: Record<string, unknown>;
  ts: string;
}

export const PROJECT_FILE_READY_EVENT_TYPE = "project_file_ready";
/**
 * The `kind` a `marketplace_task_changed` envelope carries when the Marketplace reported a read
 * receipt. The worker copies it straight from the Marketplace webhook's `event` field, so this is
 * that provider's wire value, not ours to choose.
 */
export const MARKETPLACE_TIMELINE_READ_EVENT_KIND = "timeline.read";
export const PROJECT_FILE_READY_MAX_PATHS = 100;
export const PROJECT_FILE_READY_MAX_PATH_LENGTH = 1024;

export interface ProjectFileReadyEvent {
  taskId: string;
  sessionId: string;
  paths: string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Project SSE is ephemeral and has no sequence watermark. Treat this event as
 * a bounded hint only; authorized REST reads remain the source of truth.
 */
export function parseProjectFileReadyEvent(envelope: ProjectEventEnvelope): ProjectFileReadyEvent | null {
  if (envelope.type !== PROJECT_FILE_READY_EVENT_TYPE) return null;
  const payload = envelope.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (
    Object.keys(payload).sort().join(",") !== "paths,session_id,task_id" ||
    typeof payload.task_id !== "string" ||
    !UUID_PATTERN.test(payload.task_id) ||
    typeof payload.session_id !== "string" ||
    !UUID_PATTERN.test(payload.session_id) ||
    !Array.isArray(payload.paths) ||
    payload.paths.length === 0 ||
    payload.paths.length > PROJECT_FILE_READY_MAX_PATHS
  ) {
    return null;
  }

  const paths: string[] = [];
  const seen = new Set<string>();
  for (const raw of payload.paths) {
    if (
      typeof raw !== "string" ||
      raw.length === 0 ||
      raw.length > PROJECT_FILE_READY_MAX_PATH_LENGTH ||
      raw.trim() !== raw ||
      raw.startsWith("/") ||
      raw.includes("\\") ||
      raw.includes("//") ||
      raw.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return null;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      paths.push(raw);
    }
  }

  return { taskId: payload.task_id, sessionId: payload.session_id, paths };
}

/**
 * The worker's `project_chats_changed` hint: an agent created, archived or
 * posted into a chat of this project. No payload; the authorized task list
 * refetch is the source of truth.
 */
export const PROJECT_CHATS_CHANGED_EVENT_TYPE = "project_chats_changed";

/** The worker's `project_computer_status` wire event: the project's computer is starting, up, or failed. */
export const PROJECT_COMPUTER_STATUS_EVENT_TYPE = "project_computer_status";
export const PROJECT_COMPUTER_STATUSES = ["starting", "ready", "failed"] as const;
export type ProjectComputerStatus = (typeof PROJECT_COMPUTER_STATUSES)[number];

/** Closed enum: an unknown status is dropped, never shown. */
export function parseProjectComputerStatusEvent(envelope: ProjectEventEnvelope): ProjectComputerStatus | null {
  if (envelope.type !== PROJECT_COMPUTER_STATUS_EVENT_TYPE) return null;
  const status = envelope.payload?.status;
  return PROJECT_COMPUTER_STATUSES.find((known) => known === status) ?? null;
}

/**
 * The worker's `browser_tabs_changed` hint: someone's browser tabs in this
 * project changed (opened, closed, navigated — by them or their agent). Every
 * member of the project hears it; only the owner's devices act on it, and the
 * authorized tab list refetch is the source of truth.
 */
export const BROWSER_TABS_CHANGED_EVENT_TYPE = BROWSER_TABS_CHANGED_EVENT;

export function parseBrowserTabsChangedEvent(
  envelope: ProjectEventEnvelope,
): { projectId: string; ownerUserId: string } | null {
  if (envelope.type !== BROWSER_TABS_CHANGED_EVENT_TYPE) return null;
  const payload = envelope.payload;
  if (!payload || typeof payload !== "object") return null;
  const { project_id: projectId, owner_user_id: ownerUserId } = payload as Record<string, unknown>;
  if (typeof projectId !== "string" || !UUID_PATTERN.test(projectId)) return null;
  if (typeof ownerUserId !== "string" || !UUID_PATTERN.test(ownerUserId)) return null;
  return { projectId: projectId.toLowerCase(), ownerUserId: ownerUserId.toLowerCase() };
}

/**
 * Pure URL builder — exported for test coverage. Appends `?access_token=` when
 * a token is present so EventSource (which cannot set Authorization headers)
 * still authenticates against `withProjectAccess`-guarded routes.
 */
export function buildProjectEventsUrl(
  projectId: string,
  apiBase: string = API_BASE,
  token: string | null = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEYS.authToken) : null,
): string {
  const base = `${apiBase}/projects/${projectId}/events`;
  return token ? `${base}?access_token=${encodeURIComponent(token)}` : base;
}

/** Backoff doubler with cap. Pure for test coverage. */
export function nextBackoffMs(current: number, max: number = MAX_RECONNECT_MS): number {
  return Math.min(current * 2, max);
}

export function useProjectEvents(
  projectId: string | null | undefined,
  onEvent: (envelope: ProjectEventEnvelope) => void,
  enabled: boolean = true,
  onConnectionChange?: (connected: boolean) => void,
  connectionKey?: string,
): void {
  const connectionRef = useRef(onConnectionChange);
  connectionRef.current = onConnectionChange;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  // biome-ignore lint/correctness/useExhaustiveDependencies: connectionKey rotates authenticated stream identity within the same project.
  useEffect(() => {
    if (!enabled || !projectId) return;
    // Pin the narrowed string into a const so the inner `connect`
    // closure still sees a non-nullable type — tsc's build-mode
    // narrowing doesn't always carry through nested function decls.
    const id: string = projectId;

    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoff = INITIAL_RECONNECT_MS;
    let disposed = false;

    function connect(): void {
      if (disposed) return;
      es?.close();
      es = new EventSource(buildProjectEventsUrl(id));
      es.onopen = () => {
        connectionRef.current?.(true);
        backoff = INITIAL_RECONNECT_MS;
      };
      es.onmessage = (evt) => {
        try {
          const envelope = JSON.parse(evt.data) as ProjectEventEnvelope;
          onEventRef.current(envelope);
        } catch (err) {
          console.warn("[project-sse] parse failed", err);
        }
      };
      es.onerror = () => {
        connectionRef.current?.(false);
        es?.close();
        es = null;
        if (disposed) return;
        reconnectTimer = setTimeout(() => {
          backoff = nextBackoffMs(backoff);
          connect();
        }, backoff);
      };
    }

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
      es = null;
    };
  }, [projectId, enabled, connectionKey]);
}
