/**
 * `useProjectsEnabled()` — compatibility hook for older Projects rollout
 * call sites. Projects are now globally enabled for authenticated users;
 * logged-out routes still defer to `ProtectedRoute`.
 */

// Relative imports (AGENTS.md § Conditional gotchas): avoid `@/*` aliases in
// store-touching code paths so `bun test` doesn't drop test suites.
import { useAuthStore } from "../stores/auth-store";

export function useProjectsEnabled(): boolean {
  const user = useAuthStore((s) => s.user);
  return user !== null;
}
