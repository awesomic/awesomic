// Not in the open-source edition. Private source: same path.
import { useAuthStore } from "@/stores/auth-store";
import { type FreePlanState, resolveFreePlanState } from "./free-plan-state";

export function useFreePlanState(_statusOverride?: unknown): FreePlanState {
  const teamRole = useAuthStore((s) => s.user?.teamRole);
  return resolveFreePlanState({ teamRole });
}
