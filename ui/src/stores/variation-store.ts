import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { evictOldestEntries, pruneRunMapByEvictedIds, pruneVariantHeadsByEvictedIds } from "../lib/variation-eviction";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

export interface CompletedVariation {
  phase: string;
  creativeDirection: string | null;
  variationIndex: number;
  /** Legacy database step ID. Persisted so old variation state can survive
   *  pipeline SSE reconnects until the remaining admin/debug consumers move off v1. */
  stepId?: string | undefined;
}

/**
 * Latest revised artifact for a specific legacy variant. Allows v1 revision
 * consumers to navigate back to the user's edits after they switch variants — without it,
 * clicking "Variant 2" always loads the ORIGINAL v2 URL and the user's revision
 * visually disappears until they refresh.
 */
export interface VariantHead {
  runId: string;
  phase: string;
}

/** Keep variation data for at most this many runs to bound localStorage size */
const MAX_PERSISTED_RUNS = 50;

/** Valid variant count options: 0 = no variants, 2–5 = number of UI agents */
export type VariantCountOption = 0 | 2 | 3 | 4 | 5;

export const VARIANT_COUNT_OPTIONS: VariantCountOption[] = [0, 2, 3, 4, 5];

interface VariationStore {
  /** The phase currently being previewed in the variation picker (e.g. "ui_design_v0") */
  previewPhase: string | null;
  setPreviewPhase: (phase: string | null) => void;

  /** How many design variants to generate (0 = single design, 2–5 = that many UI agents) */
  variantCount: VariantCountOption;
  setVariantCount: (count: VariantCountOption) => void;

  /** Persisted map of runId → completed draft variations (survives page refresh) */
  completedVariations: Record<string, CompletedVariation[]>;
  /** Persisted map of taskId → runId that produced its variations. Needed so
   *  legacy variant consumers can still find drafts after a revision run overwrites
   *  task.artifactRunId / task.runId with the revision run's id. */
  variationsRunByTask: Record<string, string>;
  saveCompletedVariation: (runId: string, variation: CompletedVariation, taskId?: string) => void;

  /** Shared artifact probe results — single source of truth for both canvas and controls */
  probeResults: Record<string, "loading" | "ok" | "error">;
  setProbeResults: (results: Record<string, "loading" | "ok" | "error">) => void;

  /**
   * Per-task, per-variant head pointing at the latest revised artifact for that
   * variant. Keyed by the ORIGINAL variant phase (e.g. "ui_design_v2") so later
   * legacy variant switches restore the user's edits.
   */
  variantHeads: Record<string, Record<string, VariantHead>>;
  setVariantHead: (taskId: string, variantPhase: string, head: VariantHead) => void;
  /** Reverse lookup: given a task + the currently displayed run, return the
   *  variant phase whose head points at it — or null when the current view
   *  isn't a revision of any tracked variant. */
  findSourceVariant: (taskId: string, runId: string) => string | null;

  /**
   * Session-only: the artifact the user last opened from the legacy variant picker for a
   * given task. Polling (`fetchTasks`) clobbers task.artifactRunId/Phase back
   * to the server's priority-based view ("polish" for a variants run), which
   * causes submit paths to read the wrong pin — so revisions silently target
   * the *selected* variant instead of the one the user was actually viewing.
   * This map is the authoritative record of the user's current preview; it
   * persists across polls and is cleared only on explicit user action
   * (another draft click, back-to-final, task switch, or after submit).
   * NOT persisted to localStorage — starts fresh every reload.
   */
  lastPreviewedVariant: Record<string, { runId: string; phase: string }>;
  setLastPreviewed: (taskId: string, value: { runId: string; phase: string }) => void;
  clearLastPreviewed: (taskId: string) => void;
}

export const useVariationStore = create<VariationStore>()(
  persist(
    (set, get) => ({
      previewPhase: null,
      setPreviewPhase: (phase) => set({ previewPhase: phase }),

      probeResults: {},
      setProbeResults: (results) => set({ probeResults: results }),

      variantCount: 0,
      setVariantCount: (count) => set({ variantCount: count }),

      variantHeads: {},
      setVariantHead: (taskId, variantPhase, head) =>
        set((s) => ({
          variantHeads: {
            ...s.variantHeads,
            [taskId]: { ...(s.variantHeads[taskId] ?? {}), [variantPhase]: head },
          },
        })),
      findSourceVariant: (taskId, runId) => {
        const heads = get().variantHeads[taskId];
        if (!heads) return null;
        for (const [variantPhase, head] of Object.entries(heads)) {
          if (head.runId === runId) return variantPhase;
        }
        return null;
      },

      lastPreviewedVariant: {},
      setLastPreviewed: (taskId, value) =>
        set((s) => ({
          lastPreviewedVariant: { ...s.lastPreviewedVariant, [taskId]: value },
        })),
      clearLastPreviewed: (taskId) =>
        set((s) => {
          if (!(taskId in s.lastPreviewedVariant)) return s;
          const next = { ...s.lastPreviewedVariant };
          delete next[taskId];
          return { lastPreviewedVariant: next };
        }),

      completedVariations: {},
      variationsRunByTask: {},
      saveCompletedVariation: (runId, variation, taskId) =>
        set((s) => {
          const existing = s.completedVariations[runId] ?? [];
          // Don't duplicate
          if (existing.some((v) => v.phase === variation.phase)) {
            // Still ensure the taskId → runId mapping is recorded even on dedupe
            if (taskId && s.variationsRunByTask[taskId] !== runId) {
              return { variationsRunByTask: { ...s.variationsRunByTask, [taskId]: runId } };
            }
            return s;
          }

          const withInserted = {
            ...s.completedVariations,
            [runId]: [...existing, variation].sort((a, b) => a.variationIndex - b.variationIndex),
          };
          const { next, evicted } = evictOldestEntries(withInserted, MAX_PERSISTED_RUNS);

          // Update taskId → runId map (record the new mapping first, then
          // prune any entries that pointed at evicted runs).
          let nextByTask = taskId ? { ...s.variationsRunByTask, [taskId]: runId } : s.variationsRunByTask;
          nextByTask = pruneRunMapByEvictedIds(nextByTask, evicted);

          // Also drop variantHeads that point at evicted runs, so the persisted
          // map doesn't grow unbounded alongside completedVariations eviction.
          const nextHeads = pruneVariantHeadsByEvictedIds(s.variantHeads, evicted);

          return { completedVariations: next, variationsRunByTask: nextByTask, variantHeads: nextHeads };
        }),
    }),
    {
      name: STORAGE_KEYS.variationPrefs,
      storage: createJSONStorage(() => localStateStorage),
      partialize: (state) => ({
        variantCount: state.variantCount,
        completedVariations: state.completedVariations,
        variationsRunByTask: state.variationsRunByTask,
        variantHeads: state.variantHeads,
      }),
    },
  ),
);

registerAuthenticatedStateReset("variation-store", () => {
  useVariationStore.setState({
    previewPhase: null,
    probeResults: {},
    variantCount: 0,
    variantHeads: {},
    lastPreviewedVariant: {},
    completedVariations: {},
    variationsRunByTask: {},
  });
});
