/** Wire-visible code of a turn ended because its project VM reached its session limit. */
export const PROJECT_VM_SESSION_LIMIT_ERROR_CODE = "PROJECT_VM_SESSION_LIMIT";

/**
 * Ends attached turns before the shared VM's session deadline; they save, then the VM restarts.
 * A turn ended this way settles `interrupted` and Studio continues it on the fresh VM
 * (`queue/agent-turn-abort-disposition.ts`, `queue/studio-cut-continuation.ts`).
 */
export class ProjectVmSessionLimitError extends Error {
  constructor() {
    super(`${PROJECT_VM_SESSION_LIMIT_ERROR_CODE}: the project VM is restarting before its session limit`);
    this.name = "ProjectVmSessionLimitError";
  }
}

/** Ends a turn whose pinned lock session died: without its shared key nothing fences the VM under it. */
export class ProjectVmLockLostError extends Error {
  constructor() {
    super("The project VM lock connection was lost; this turn ended so the shared VM stays safe");
    this.name = "ProjectVmLockLostError";
  }
}

/** Strict move retirement could not prove Files equal to the final Drive state, so deletion is forbidden. */
export class ProjectVmMoveRefreshError extends Error {
  constructor(cause?: unknown) {
    super("The final project VM refresh did not make Files durable", { cause });
    this.name = "ProjectVmMoveRefreshError";
  }
}
