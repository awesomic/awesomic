// Not in the open-source edition. Private source: same path.
// Project VMs are not here, so no browser holds one awake; the hold shape stays typed for the browser service.
import { BROWSER_VM_HOLD_MS } from "@/shared/browser-contract.ts";

export interface ProjectVmBrowserHold {
  /** Newest browser activity on the project, any worker, any person; null when none. */
  lastActiveAt(projectId: string): Promise<Date | null>;
  /** Saves every running browser's state; never throws. */
  beforeDestroy(projectId: string, handle: unknown): Promise<void>;
}

/** Milliseconds the browser still holds the VM awake, 0 when it does not (same as the private module). */
export function browserHoldRemainingMs(lastActiveAt: Date | null, nowMs: number): number {
  if (!lastActiveAt) return 0;
  return Math.max(0, lastActiveAt.getTime() + BROWSER_VM_HOLD_MS - nowMs);
}
