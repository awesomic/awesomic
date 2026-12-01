import { useEffect, useRef, useState } from "react";

import { listProjectUrlImports, type ProjectUrlImport } from "../api/design-md";
import { useProjectEvents } from "./useProjectEvents";

/**
 * Track the live URL-import status for a project — combines two
 * sources of truth:
 *
 *   1. Initial REST reconcile via `listProjectUrlImports`. Cheap and
 *      survives across page reload / SSE drop.
 *   2. Real-time SSE updates from `useProjectEvents`. Lifts the spinner
 *      the moment the crawler finishes; falls back to (1) if the
 *      EventSource fails.
 *
 * Returned shape is intentionally narrow — just what the
 * ProjectDesignMdBanner crawl prop needs.
 */
export type ProjectUrlCrawlState = {
  domain: string;
  status: ProjectUrlImport["status"];
  error: string | null;
  assetCount: number;
} | null;

interface CrawlPayload {
  source_domain?: unknown;
  status?: unknown;
  error?: unknown;
  asset_count?: unknown;
}

/** Pure mapper — exported for test coverage. */
export function toCrawlState(row: ProjectUrlImport | null): ProjectUrlCrawlState {
  if (!row) return null;
  return { domain: row.sourceDomain, status: row.status, error: row.error, assetCount: row.assetCount };
}

/**
 * `done`, `failed`, and `partial` are the terminal statuses the backend
 * writes (`worker-engine/src/queue/crawl-worker.ts`). `queued` / `running`
 * are the in-flight set the spinner reflects. Pure for test coverage.
 */
export function isTerminalCrawlStatus(status: ProjectUrlImport["status"] | null | undefined): boolean {
  return status === "done" || status === "failed" || status === "partial";
}

/**
 * Reduce a raw SSE envelope payload to the banner state shape, OR `null`
 * when the payload is unrecognised / missing required fields. Pure for
 * test coverage.
 */
export function reduceCrawlEvent(type: string, payload: CrawlPayload): ProjectUrlCrawlState {
  if (type !== "project_url_crawled" && type !== "project_url_crawl_failed") return null;
  const domain = typeof payload.source_domain === "string" ? payload.source_domain : "";
  if (!domain) return null;
  const status = typeof payload.status === "string" ? (payload.status as ProjectUrlImport["status"]) : "done";
  const error = typeof payload.error === "string" ? payload.error : null;
  const assetCount = typeof payload.asset_count === "number" ? payload.asset_count : 0;
  return { domain, status, error, assetCount };
}

export interface UseProjectUrlCrawlOptions {
  /**
   * Fires once when an active crawl (`queued`/`running`) lands on a
   * terminal status (`done`/`failed`). The toast layer hooks into this
   * to lift the optimistic «importing…» info toast and surface the real
   * outcome — fixing the silent-success bug where 202 Accepted showed a
   * green tick even after a failed crawl. Initial REST hydration into a
   * terminal status (page reload) does NOT fire — that's history, not
   * a fresh transition.
   */
  onSettled?: (state: NonNullable<ProjectUrlCrawlState>) => void;
}

export function useProjectUrlCrawl(
  projectId: string | null | undefined,
  options: UseProjectUrlCrawlOptions = {},
): {
  crawl: ProjectUrlCrawlState;
  /** Called by the modal-success handler to optimistically display the spinner before SSE arrives. */
  markStarted(domain: string): void;
  /** Called after the user has seen and dismissed the failure state. */
  clearFailure(): void;
} {
  const [crawl, setCrawl] = useState<ProjectUrlCrawlState>(null);

  const onSettledRef = useRef(options.onSettled);
  onSettledRef.current = options.onSettled;
  const prevStatusRef = useRef<ProjectUrlImport["status"] | null>(null);

  // Pure transition: returns the next previous-status snapshot AND
  // whether the consumer should be notified. Notify only on the
  // active → terminal edge; ignore terminal → terminal (reload, dedupe).
  function applyTransition(next: NonNullable<ProjectUrlCrawlState>): boolean {
    const prev = prevStatusRef.current;
    prevStatusRef.current = next.status;
    if (!isTerminalCrawlStatus(next.status)) return false;
    if (prev !== null && isTerminalCrawlStatus(prev)) return false;
    return true;
  }

  // Initial reconcile + when projectId changes.
  useEffect(() => {
    if (!projectId) {
      setCrawl(null);
      prevStatusRef.current = null;
      return;
    }
    let disposed = false;
    listProjectUrlImports(projectId)
      .then((rows) => {
        if (disposed) return;
        const next = toCrawlState(rows[0] ?? null);
        // Page reload into an existing terminal row is history, not a
        // fresh edge — seed prevStatus so the next transition is judged
        // correctly without firing a stale toast.
        prevStatusRef.current = next?.status ?? null;
        setCrawl(next);
      })
      .catch(() => {
        // Don't blow up the page on a 401 / network blip; SSE may still
        // populate. Rest of the project page renders fine without crawl
        // status.
      });
    return () => {
      disposed = true;
    };
  }, [projectId]);

  useProjectEvents(
    projectId,
    (envelope) => {
      const next = reduceCrawlEvent(envelope.type, envelope.payload as CrawlPayload);
      if (!next) return;
      const shouldNotify = applyTransition(next);
      setCrawl(next);
      if (shouldNotify) onSettledRef.current?.(next);
    },
    Boolean(projectId),
  );

  return {
    crawl,
    markStarted(domain: string) {
      const next: NonNullable<ProjectUrlCrawlState> = {
        domain,
        status: "queued",
        error: null,
        assetCount: 0,
      };
      prevStatusRef.current = "queued";
      setCrawl(next);
    },
    clearFailure() {
      setCrawl((prev) => (prev?.status === "failed" ? null : prev));
    },
  };
}
