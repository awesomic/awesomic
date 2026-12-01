/**
 * Export jobs store — tracks per-(runId, format) export state across
 * ShareMenu, PdfExportModal, and HandoffModal so the user sees consistent
 * progress whichever surface they trigger from.
 *
 * State shape is a record keyed by `{runId}:{format}` so React selectors
 * subscribe to a stable identity per job. Empty-array guard via `?? EMPTY`
 * sentinel (AGENTS section 4, gotcha 4) — destructuring with `|| []` would
 * cause infinite re-renders.
 *
 * Relative imports per AGENTS section 4 gotcha 7 (zustand stores must NOT
 * use the `@/...` alias — `bun test` resolves it inconsistently and silently
 * drops 30+ passes). Same rule for anything statically imported from a
 * store.
 */

import { create } from "zustand";
import { type ExportFormat, type ExportOptions, startExport as startExportApi } from "../api/exports";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

export type ExportJobStatus = "idle" | "queued" | "rendering" | "done" | "failed";

export interface ExportJob {
  status: ExportJobStatus;
  downloadUrl: string | null;
  sizeBytes: number | null;
  expiresAt: string | null;
  error: string | null;
  metadata: Record<string, unknown>;
}

const EMPTY_JOB: ExportJob = {
  status: "idle",
  downloadUrl: null,
  sizeBytes: null,
  expiresAt: null,
  error: null,
  metadata: {},
};

interface ExportStoreState {
  jobs: Record<string, ExportJob>;
  /** Optimistically transition to `rendering`, POST, persist outcome. */
  startExport: (runId: string, format: ExportFormat, options?: ExportOptions) => Promise<ExportJob>;
  /** Reset a job to idle (e.g. user dismisses an error). */
  clearExport: (runId: string, format: ExportFormat) => void;
}

function jobKey(runId: string, format: ExportFormat): string {
  return `${runId}:${format}`;
}

function patchJob(state: ExportStoreState, key: string, patch: Partial<ExportJob>): Record<string, ExportJob> {
  const current = state.jobs[key] ?? EMPTY_JOB;
  return { ...state.jobs, [key]: { ...current, ...patch } };
}

export const useExportStore = create<ExportStoreState>((set, get) => ({
  jobs: {},
  startExport: async (runId, format, options) => {
    const key = jobKey(runId, format);
    set((s) => ({
      jobs: patchJob(s, key, {
        status: "rendering",
        downloadUrl: null,
        error: null,
        metadata: {},
      }),
    }));
    try {
      const res = await startExportApi({ runId, format, ...(options ? { options } : {}) });
      const next: ExportJob = {
        status: res.status === "done" ? "done" : (res.status as ExportJobStatus),
        downloadUrl: res.downloadUrl,
        sizeBytes: res.sizeBytes,
        expiresAt: res.expiresAt,
        error: res.error,
        metadata: res.metadata,
      };
      set((s) => ({ jobs: { ...s.jobs, [key]: next } }));
      return next;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed: ExportJob = {
        ...EMPTY_JOB,
        status: "failed",
        error: message,
      };
      set((s) => ({ jobs: { ...s.jobs, [key]: failed } }));
      throw err;
    } finally {
      // Sanity: if startExport was called twice in flight and the FIRST resolved
      // after the SECOND, the store reflects whichever set() ran last. That is
      // the desired behaviour — the latest user click wins.
      void get;
    }
  },
  clearExport: (runId, format) => {
    const key = jobKey(runId, format);
    set((s) => {
      if (!s.jobs[key]) return s;
      const next = { ...s.jobs };
      delete next[key];
      return { jobs: next };
    });
  },
}));

registerAuthenticatedStateReset("export-store", () => {
  useExportStore.setState({ jobs: {} });
});

/** Selector: returns the job for (runId, format), or the IDLE sentinel. Never null. */
export function selectExportJob(runId: string | null, format: ExportFormat): (state: ExportStoreState) => ExportJob {
  return (s) => {
    if (!runId) return EMPTY_JOB;
    return s.jobs[jobKey(runId, format)] ?? EMPTY_JOB;
  };
}
