import { useCallback } from "react";
import type { AssignedComposerMode } from "../../lib/assigned-task";
/** Ask AI is one turn; return to the person's Message composer after admission. */
export function useAssignedAgentSent<T>(
  onSent: (result: T) => void,
  onModeChange: ((mode: AssignedComposerMode) => void) | undefined,
): (result: T) => void {
  return useCallback(
    (result: T) => {
      onSent(result);
      onModeChange?.("message");
    },
    [onSent, onModeChange],
  );
}
