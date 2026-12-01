import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import * as v from "valibot";
import { snakeToCamel } from "../api/case";
import { getVideoProject, type VideoProjectFull, videoEventsUrl } from "../api/video-studio";
import { shouldMarkGraphConflictForEvent, useVideoStudioStore } from "../stores/video-studio-store";
import { shouldRecoverForegroundStream } from "./foreground-recovery";
import { recordVideoSseReconnectAttempt } from "./video-sse-metrics";
import {
  dispatchVideoEvent,
  VideoGraphUpdatedPayloadSchema,
  VideoStudioEventSchema,
} from "./video-studio-event-dispatch";

export { EVENT_STREAM_BACKGROUND_STALE_MS } from "./foreground-recovery";

/**
 * VideoStudioEventsProvider — the ONE SSE orchestrator for a video project.
 *
 * Mirrors `RunLifecycleProvider`'s structure (context + hook, EventSource
 * with exponential-backoff reconnect, dispatch via one module) with ONE
 * deliberate difference: the video-studio SSE is **ephemeral**. There is
 * NO seq-watermark, NO `Last-Event-ID` resume — the stream carries
 * live deltas only. Instead, on every (re)connect the provider refetches
 * `GET /video-projects/:id` and hydrates the store: the durable full-load is
 * authoritative, SSE only layers live job deltas on top.
 *
 * New event types → extend `video-studio-event-dispatch.ts`, never add a
 * parallel SSE subscriber in a component (AGENTS.md § Conditional gotchas).
 */

const INITIAL_RECONNECT_MS = 3_000;
const MAX_RECONNECT_MS = 30_000;
/**
 * Reconnect attempts before a lost stream is worth a human's attention.
 *
 * `es.onerror` fires on every ordinary blip — a laptop lid, a tunnel, a
 * background tab — and `connect()` recovers on the next attempt, resetting
 * `attempt` to 0 in `onopen`. Reporting each of those at `warn` made this the
 * single largest error source in production (263 events/week, SOMIC-PROD-18)
 * because `captureConsoleIntegration` files a Sentry Issue for every
 * `console.warn`. Below the threshold the line stays on `console.log`, which
 * that integration does not capture: still visible in the browser console,
 * no Issue. At or above it the stream is not recovering, which is the actual
 * signal, and it escalates to `warn` so the Issue is filed.
 */
const RECONNECT_ATTEMPTS_BEFORE_WARN = 4;
const INITIAL_RECONCILE_RETRY_MS = 250;
const MAX_RECONCILE_RETRY_MS = 2_000;
const MAX_RECONCILE_FAILURE_RETRIES = 3;
/**
 * How many times a reconcile refetches when live SSE deltas landed while its
 * durable full-load was in flight. Hydrating such a payload would clobber the
 * fresher stream state (e.g. regress a just-completed export back to
 * "Exporting final MP4" with nothing left to correct it). If deltas keep
 * arriving after the retries, the stream is demonstrably live and keeping the
 * store current, so skipping the stale hydrate is safe.
 */
const MAX_STALE_RECONCILE_REFRESHES = 3;

export type VideoConnectionStatus = "idle" | "connecting" | "connected" | "reconnecting" | "degraded" | "disconnected";

interface VideoStudioEventsContextValue {
  connectionStatus: VideoConnectionStatus;
  projectId: string | null;
}

const VideoStudioEventsContext = createContext<VideoStudioEventsContextValue | null>(null);

export function useVideoStudioEvents(): VideoStudioEventsContextValue {
  const ctx = useContext(VideoStudioEventsContext);
  if (!ctx) {
    throw new Error("useVideoStudioEvents must be used within a VideoStudioEventsProvider");
  }
  return ctx;
}

export interface VideoStudioEventsProviderProps {
  projectId: string | null | undefined;
  onStatusChange?: (status: VideoConnectionStatus) => void;
  /**
   * Fresh authoritative full-load — fired on connect/reconnect and after a clip
   * or review completes. The page uses it to refresh its asset list so the
   * version strip reflects new takes/revisions without a reload. (The store is
   * kept live separately via hydrate + SSE deltas.)
   */
  onReconcile?: (full: VideoProjectFull) => void;
  children: ReactNode;
}

export function VideoStudioEventsProvider({
  projectId,
  onStatusChange,
  onReconcile,
  children,
}: VideoStudioEventsProviderProps) {
  const [connectionStatus, setConnectionStatusState] = useState<VideoConnectionStatus>("idle");

  const setStatus = useCallback(
    (status: VideoConnectionStatus) => {
      setConnectionStatusState(status);
      onStatusChange?.(status);
    },
    [onStatusChange],
  );

  // Stable callback refs so the effect doesn't re-subscribe every render.
  const setStatusRef = useRef(setStatus);
  setStatusRef.current = setStatus;
  const onReconcileRef = useRef(onReconcile);
  onReconcileRef.current = onReconcile;

  useEffect(() => {
    if (!projectId) {
      setStatusRef.current("idle");
      return;
    }

    const pid = projectId;
    let esRef: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
    let backoff = INITIAL_RECONNECT_MS;
    let attempt = 0;
    let reconcileFailureAttempt = 0;
    let streamOpen = false;
    let disposed = false;
    let hiddenAt: number | null = null;
    // Monotonic count of dispatched SSE deltas — lets a reconcile detect that
    // its full-load response predates deltas applied while it was in flight.
    let deltasDispatched = 0;

    /**
     * Ephemeral-SSE contract: the stream has no replay. Refetch the durable
     * full-load and hydrate on connect AND every reconnect so any job delta
     * missed while disconnected is reconciled. A response that raced a live
     * delta may predate it, so prefer a fresh refetch (bounded by
     * MAX_STALE_RECONCILE_REFRESHES). On exhaustion we still hydrate: the
     * store's hydrate is non-regressing (it preserves any node/export state
     * fresher than the payload), so a busy project can't get permanently
     * stuck skipping the only path that rebuilds generation state.
     */
    function reconcileFromFullLoad(
      staleRetriesLeft = MAX_STALE_RECONCILE_REFRESHES,
      focusShotId: string | null = null,
    ): void {
      const deltasAtFetchStart = deltasDispatched;
      getVideoProject(pid)
        .then((full) => {
          if (disposed) return;
          reconcileFailureAttempt = 0;
          if (reconcileTimer) {
            clearTimeout(reconcileTimer);
            reconcileTimer = null;
          }
          if (streamOpen) setStatusRef.current("connected");
          // The page's asset list only grows, so even a raced payload is safe here.
          onReconcileRef.current?.(full);
          if (deltasDispatched !== deltasAtFetchStart && staleRetriesLeft > 0) {
            reconcileFromFullLoad(staleRetriesLeft - 1, focusShotId);
            return;
          }
          const store = useVideoStudioStore.getState();
          if (store.projectId === pid && store.graphDirty) {
            // Same self-echo guard as the SSE path: a full load taken while our
            // own save is in flight reads back our own commit, which must not
            // surface as "the canvas changed elsewhere". A full load carries no
            // origin id, so in-flight suppression + the revision watermark are
            // what apply here.
            if (
              shouldMarkGraphConflictForEvent({
                projectId: store.projectId,
                graphDirty: store.graphDirty,
                incomingRevision: full.videoProject.graphRevision,
                storeRevision: store.graphRevision,
                originClientMutationId: null,
              })
            ) {
              store.markGraphConflict(full.videoProject.graphRevision);
            }
            return;
          }
          store.hydrate(full);
          if (focusShotId && full.nodes.some((node) => node.id === focusShotId)) {
            useVideoStudioStore.getState().selectNode(focusShotId);
          }
        })
        .catch((error) => {
          if (disposed) return;
          setStatusRef.current("degraded");
          if (reconcileFailureAttempt >= MAX_RECONCILE_FAILURE_RETRIES) {
            console.warn("[video-sse] Reconciliation failed for project %s after retries", pid, error);
            return;
          }
          const delay = Math.min(INITIAL_RECONCILE_RETRY_MS * 2 ** reconcileFailureAttempt, MAX_RECONCILE_RETRY_MS);
          reconcileFailureAttempt++;
          if (reconcileTimer) clearTimeout(reconcileTimer);
          reconcileTimer = setTimeout(() => {
            reconcileTimer = null;
            reconcileFromFullLoad(staleRetriesLeft, focusShotId);
          }, delay);
        });
    }

    /**
     * Refresh the page's asset list after a clip/review completion WITHOUT
     * re-hydrating the store — hydrate clears ephemeral state like pending
     * revisions (revisionReadyByComment), which the just-delivered delta set.
     * The store is already updated by the dispatch; only the asset list (for the
     * version strip) needs the durable refetch.
     */
    function refreshPageAssets(): void {
      if (!onReconcileRef.current) return;
      getVideoProject(pid)
        .then((full) => {
          if (disposed) return;
          onReconcileRef.current?.(full);
        })
        .catch(() => {});
    }

    function connect() {
      if (disposed) return;

      streamOpen = false;
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }

      if (esRef) {
        esRef.close();
        esRef = null;
      }

      setStatusRef.current(attempt === 0 ? "connecting" : "reconnecting");

      // SSE authenticates via the somic_session httpOnly cookie — a same-origin
      // EventSource sends it automatically. The token is deliberately kept OUT
      // of the URL: query strings leak into proxy/server logs and browser
      // history. withCredentials also covers a future cross-origin API host.
      const es = new EventSource(videoEventsUrl(pid), { withCredentials: true });
      esRef = es;

      es.onopen = () => {
        // A closed EventSource can still dispatch a queued browser callback.
        // It must not mutate status or begin a reconciliation after a newer
        // foreground-recovery stream has replaced it.
        if (disposed || esRef !== es) return;
        streamOpen = true;
        reconcileFailureAttempt = 0;
        if (attempt > 0) {
          console.log("[video-sse] Reconnected to project %s after %d attempt(s)", pid, attempt);
        }
        setStatusRef.current("connected");
        backoff = INITIAL_RECONNECT_MS;
        attempt = 0;
        reconcileFromFullLoad();
      };

      es.onmessage = (e) => {
        if (disposed || esRef !== es) return;
        let raw: unknown;
        try {
          raw = snakeToCamel(JSON.parse(e.data));
        } catch {
          return;
        }

        const parsed = v.safeParse(VideoStudioEventSchema, raw);
        if (!parsed.success) {
          console.warn(
            "[video-sse] Dropped malformed event for project %s: %s",
            pid,
            parsed.issues
              .slice(0, 3)
              .map((i) => i.message)
              .join("; "),
            raw,
          );
          return;
        }

        dispatchVideoEvent(parsed.output, pid);
        deltasDispatched++;

        if (parsed.output.type === "video_graph_updated") {
          const graphUpdate = v.safeParse(VideoGraphUpdatedPayloadSchema, parsed.output.payload);
          if (graphUpdate.success) {
            reconcileFromFullLoad(MAX_STALE_RECONCILE_REFRESHES, graphUpdate.output.focusShotId ?? null);
          }
          return;
        }

        if (parsed.output.type === "video_job_completed" || parsed.output.type === "video_review_completed") {
          refreshPageAssets();
        }
      };

      es.onerror = () => {
        if (disposed || esRef !== es) return;

        streamOpen = false;
        es.close();
        esRef = null;

        attempt++;
        // Do not move this above the guard: cleanup sets disposed, while foreground
        // replacement reassigns esRef; both return early. recoverFromForeground
        // calls connect() directly and emits nothing.
        recordVideoSseReconnectAttempt({
          attempt,
          backoffMs: backoff,
          visibilityState: document.visibilityState,
        });
        const reportLostConnection = attempt >= RECONNECT_ATTEMPTS_BEFORE_WARN ? console.warn : console.log;
        reportLostConnection(
          "[video-sse] Connection lost for project %s, reconnecting in %dms (attempt %d)",
          pid,
          backoff,
          attempt,
        );
        setStatusRef.current("reconnecting");

        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, backoff);

        backoff = Math.min(backoff * 2, MAX_RECONNECT_MS);
      };
    }

    const recoverFromForeground = (): void => {
      // A timer frozen while backgrounded must not postpone a visible user's
      // recovery. Reconnecting an OPEN source is intentional for iOS zombie
      // EventSources; connect() closes it and reruns durable reconciliation.
      backoff = INITIAL_RECONNECT_MS;
      attempt = 0;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      connect();
    };

    const onVisibilityChange = (): void => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (document.visibilityState !== "visible" || hiddenAt === null) return;

      const hiddenDuration = Date.now() - hiddenAt;
      hiddenAt = null;
      if (
        shouldRecoverForegroundStream({
          isOpen: esRef?.readyState === EventSource.OPEN,
          hiddenDurationMs: hiddenDuration,
        })
      ) {
        recoverFromForeground();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    connect();

    return () => {
      disposed = true;
      streamOpen = false;
      hiddenAt = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (esRef) {
        esRef.close();
        esRef = null;
      }
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }
      setStatusRef.current("idle");
    };
  }, [projectId]);

  return (
    <VideoStudioEventsContext.Provider value={{ connectionStatus, projectId: projectId ?? null }}>
      {children}
    </VideoStudioEventsContext.Provider>
  );
}
