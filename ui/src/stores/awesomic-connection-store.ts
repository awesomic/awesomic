import { create } from "zustand";
import { type AwesomicConnection, getAwesomicConnection } from "../api/awesomic";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * This Studio's Awesomic connection, read once per signed-in session and shared by the
 * first-run gate, the "not connected" banner and Settings → Awesomic.
 * RELATIVE imports per AGENTS.md § Conditional gotchas (zustand-adjacent files).
 */
interface AwesomicConnectionStore {
  /** `null` until the first read answers. */
  connection: AwesomicConnection | null;
  load(): Promise<void>;
  setConnection(connection: AwesomicConnection): void;
}

let loading: Promise<void> | null = null;

export const useAwesomicConnectionStore = create<AwesomicConnectionStore>((set) => ({
  connection: null,
  load() {
    loading ??= getAwesomicConnection()
      .then((connection) => set({ connection }))
      .catch(() => {
        // Unknown stays unknown: no step and no banner rather than a wrong one.
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  },
  setConnection(connection) {
    set({ connection });
  },
}));

registerAuthenticatedStateReset("awesomic-connection", () => {
  loading = null;
  useAwesomicConnectionStore.setState({ connection: null });
});
