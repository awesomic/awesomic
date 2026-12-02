import { create } from "zustand";
import { getModelAccess, type ModelAccess } from "../api/model-access";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * What `GET /model-access` last said for the signed-in person, shared by the first-Send gate,
 * the Connect model sheet, the composer's key-paste check and Settings → Models.
 * RELATIVE imports per AGENTS.md § Conditional gotchas (zustand-adjacent files).
 */
interface ModelAccessStore {
  /** `null` until the first read answers (or when it failed: unknown, never "none"). */
  access: ModelAccess | null;
  /** The project `access` was judged in (`null`: no project). */
  projectId: string | null;
  /** Reads once per project and reuses the answer; `refresh` reads again. */
  load(projectId?: string | null): Promise<ModelAccess | null>;
  refresh(projectId?: string | null): Promise<ModelAccess | null>;
  setAccess(access: ModelAccess): void;
}

/** One read at a time per project. */
const inFlight = new Map<string, Promise<ModelAccess | null>>();

function read(
  set: (partial: Partial<ModelAccessStore>) => void,
  projectId: string | null,
): Promise<ModelAccess | null> {
  const key = projectId ?? "";
  let pending = inFlight.get(key);
  if (!pending) {
    pending = getModelAccess(projectId)
      .then((access) => {
        set({ access, projectId });
        return access;
      })
      .catch(() => null)
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, pending);
  }
  return pending;
}

export const useModelAccessStore = create<ModelAccessStore>((set, get) => ({
  access: null,
  projectId: null,
  load(projectId = null) {
    const current = get();
    return current.access && current.projectId === projectId ? Promise.resolve(current.access) : read(set, projectId);
  },
  refresh(projectId = null) {
    return read(set, projectId);
  },
  setAccess(access) {
    set({ access });
  },
}));

registerAuthenticatedStateReset("model-access", () => {
  inFlight.clear();
  useModelAccessStore.setState({ access: null, projectId: null });
});
