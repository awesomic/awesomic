import { create } from "zustand";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * One-shot composer prefill, keyed by task (§71 option E).
 *
 * The visual editor can't persist text the page builds at runtime, so instead of
 * a dead end it offers "Ask the agent to change it": the request is dropped here,
 * and the task's `AgentPromptBar` consumes it into its input on next render. Kept
 * as a tiny cross-component seam because the composer owns its value locally and
 * the producer (the persistence layer's toast) lives far from it.
 */
interface ComposerPrefillState {
  /** Pending prefill text per taskId (consumed once, then removed). */
  pending: Record<string, string>;
  /** Queue prefill text for a task's composer. */
  requestPrefill: (taskId: string, text: string) => void;
  /** Take and clear the pending text for a task (null when none). */
  consumePrefill: (taskId: string) => string | null;
}

export const useComposerPrefillStore = create<ComposerPrefillState>()((set, get) => ({
  pending: {},
  // Append (queue) rather than replace: if a prior prefill for this task hasn't
  // been consumed yet (e.g. two skip-toasts acted on before the composer renders),
  // both messages survive instead of the later click clobbering the earlier one.
  requestPrefill: (taskId, text) =>
    set((s) => {
      const existing = s.pending[taskId];
      return { pending: { ...s.pending, [taskId]: existing ? `${existing}\n${text}` : text } };
    }),
  consumePrefill: (taskId) => {
    const text = get().pending[taskId] ?? null;
    if (text !== null) {
      set((s) => {
        const next = { ...s.pending };
        delete next[taskId];
        return { pending: next };
      });
    }
    return text;
  },
}));

registerAuthenticatedStateReset("composer-prefill-store", () => {
  useComposerPrefillStore.setState({ pending: {} });
});
