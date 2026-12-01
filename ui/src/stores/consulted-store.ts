import { create } from "zustand";
import {
  type ConsultedToolEvent,
  extractConsultedFileIdsFromInput,
  isProjectFilesTool,
} from "../lib/extract-consulted-files";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Per-runId set of file_ids the agent has read via the MCP `project_files.*`
 * tool family (T3.3 / FINAL-PLAN §1.2 #3). Populated live by
 * `RunLifecycleProvider`'s tool-event handler — we do not subscribe to SSE
 * here (AGENTS.md § Conditional gotchas invariant: one orchestrator).
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas (zustand-adjacent files).
 */

interface ConsultedStore {
  /** Map runId → ordered file_ids (insertion order). */
  byRunId: Record<string, string[]>;
  /** Idempotently add ids for a run; flips kind to a fresh array each set. */
  addFileIds(runId: string, fileIds: string[]): void;
  /** Convenience: extract from a single tool event payload. */
  ingestToolEvent(runId: string, event: ConsultedToolEvent): void;
  /** Drop a run's set (e.g. on task removal) — frees memory in long sessions. */
  forgetRun(runId: string): void;
  /** Read helper used by selectors. */
  getFileIds(runId: string): string[];
}

const EMPTY_IDS: string[] = [];

export const useConsultedStore = create<ConsultedStore>((set, get) => ({
  byRunId: {},

  addFileIds(runId, fileIds) {
    if (fileIds.length === 0) return;
    set((state) => {
      const current = state.byRunId[runId] ?? [];
      const seen = new Set(current);
      const next = [...current];
      for (const id of fileIds) {
        if (!seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
      if (next.length === current.length) return state;
      return { byRunId: { ...state.byRunId, [runId]: next } };
    });
  },

  ingestToolEvent(runId, event) {
    if (event.type !== "tool") return;
    if (event.payload.action !== "call") return;
    if (!isProjectFilesTool(event.payload.name)) return;
    const ids = extractConsultedFileIdsFromInput(event.payload.input);
    if (ids.length > 0) get().addFileIds(runId, ids);
  },

  forgetRun(runId) {
    set((state) => {
      if (!state.byRunId[runId]) return state;
      const { [runId]: _drop, ...rest } = state.byRunId;
      return { byRunId: rest };
    });
  },

  getFileIds(runId) {
    return get().byRunId[runId] ?? EMPTY_IDS;
  },
}));

registerAuthenticatedStateReset("consulted-store", () => {
  useConsultedStore.setState({ byRunId: {} });
});
