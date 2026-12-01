import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Per-device persistent positions for virtual Figma frame tiles. Virtual
 * tile ids don't exist in `project_files` so the server-side canvas_items
 * table can't store their positions (FK constraint). We persist in
 * localStorage instead — works for one user on one machine; switching to a
 * different machine falls back to auto-grid until they re-arrange.
 *
 * Migrate to real `project_files` rows (Option B in the Phase 4 handoff) if
 * cross-device sync becomes a requirement.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas (`@/*` flakes in `bun test`).
 */

interface Position {
  x: number;
  y: number;
}

interface FigmaFramePositionsState {
  /** Key shape: `${projectId}:${tileId}` so positions don't bleed between projects. */
  positionsByKey: Record<string, Position>;
  setPosition: (projectId: string, tileId: string, x: number, y: number) => void;
  clearPosition: (projectId: string, tileId: string) => void;
  clearProjectPositions: (projectId: string) => void;
}

function makeKey(projectId: string, tileId: string): string {
  return `${projectId}:${tileId}`;
}

export const useFigmaFramePositionsStore = create<FigmaFramePositionsState>()(
  persist(
    (set) => ({
      positionsByKey: {},
      setPosition: (projectId, tileId, x, y) =>
        set((s) => ({
          positionsByKey: { ...s.positionsByKey, [makeKey(projectId, tileId)]: { x, y } },
        })),
      clearPosition: (projectId, tileId) =>
        set((s) => {
          const k = makeKey(projectId, tileId);
          if (!(k in s.positionsByKey)) return s;
          const next = { ...s.positionsByKey };
          delete next[k];
          return { positionsByKey: next };
        }),
      clearProjectPositions: (projectId) =>
        set((s) => {
          const prefix = `${projectId}:`;
          const next: Record<string, Position> = {};
          let touched = false;
          for (const [k, v] of Object.entries(s.positionsByKey)) {
            if (k.startsWith(prefix)) {
              touched = true;
              continue;
            }
            next[k] = v;
          }
          return touched ? { positionsByKey: next } : s;
        }),
    }),
    {
      name: STORAGE_KEYS.figmaFramePositions,
      storage: createJSONStorage(() => localStateStorage),
    },
  ),
);

registerAuthenticatedStateReset("figma-frame-positions-store", () => {
  useFigmaFramePositionsStore.setState({ positionsByKey: {} });
});

export interface ProjectFigmaFramePosition {
  tileId: string;
  x: number;
  y: number;
}

/**
 * Pure helper — derives the array of positions for one project from the raw
 * map. NEVER call this from inside `useFigmaFramePositionsStore(selector)`:
 * the array is fresh on every call, so Zustand sees a new snapshot every
 * render → infinite update loop (AGENTS.md § Conditional gotchas). Subscribe to
 * `s.positionsByKey` and wrap this in a `useMemo` keyed on the map.
 */
export function getProjectPositionsList(
  positionsByKey: Record<string, { x: number; y: number }>,
  projectId: string,
): ProjectFigmaFramePosition[] {
  const prefix = `${projectId}:`;
  const out: ProjectFigmaFramePosition[] = [];
  for (const [k, v] of Object.entries(positionsByKey)) {
    if (!k.startsWith(prefix)) continue;
    out.push({ tileId: k.slice(prefix.length), x: v.x, y: v.y });
  }
  return out;
}

/** Convenience for one-off reads outside React (e.g. tests). DO NOT pass to `useFigmaFramePositionsStore(...)`. */
export function selectProjectFigmaFramePositions(
  state: FigmaFramePositionsState,
  projectId: string,
): ProjectFigmaFramePosition[] {
  return getProjectPositionsList(state.positionsByKey, projectId);
}
