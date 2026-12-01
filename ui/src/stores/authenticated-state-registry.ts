type AuthenticatedStateReset = () => void;
type AuthenticatedStateRestore = () => void;

const authenticatedStateResets = new Map<string, AuthenticatedStateReset>();
const authenticatedStateRestores = new Map<string, AuthenticatedStateRestore>();

/**
 * Registers one user-scoped Zustand store for synchronous principal retirement.
 * Registration is idempotent by store name so Vite HMR and query-suffixed test
 * imports replace the old closure instead of running duplicate resets.
 */
export function registerAuthenticatedStateReset(name: string, reset: AuthenticatedStateReset): void {
  authenticatedStateResets.set(name, reset);
}

/**
 * Registers one user-scoped store that keeps a copy of the drafts in memory.
 *
 * A handoff moves the drafts between accounts in storage; the copy a store
 * holds in memory is stale from that moment on, so the store reads it again
 * when the handoff is done.
 */
export function registerAuthenticatedStateRestore(name: string, restore: AuthenticatedStateRestore): void {
  authenticatedStateRestores.set(name, restore);
}

/** Clears every user-scoped store that is live in this browser runtime. */
export function resetLiveAuthenticatedState(): void {
  for (const reset of authenticatedStateResets.values()) {
    try {
      reset();
    } catch {
      // One storage adapter or optional surface must not prevent every other
      // live store from retiring. The auth boundary performs a final raw-key
      // wipe after this pass as the persistence backstop.
    }
  }
}

/** Re-reads the stored drafts of every user-scoped store that keeps a copy in memory. */
export function restoreLiveAuthenticatedState(): void {
  for (const restore of authenticatedStateRestores.values()) {
    try {
      restore();
    } catch {
      // One store must not prevent the others from reading their drafts back.
    }
  }
}
