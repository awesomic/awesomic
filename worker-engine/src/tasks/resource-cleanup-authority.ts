import type { ClaimedWorkspaceMode } from "@/agent/workspace.ts";

export interface TaskResourceCleanupAuthority {
  cleanup_mode: ClaimedWorkspaceMode | null;
  sandbox_name: string | null;
  run_ids: string[];
  import_ids: string[];
}

export class TaskResourceCleanupIncompleteError extends AggregateError {
  readonly cleanupAuthority: TaskResourceCleanupAuthority;

  constructor(errors: unknown[], authority: TaskResourceCleanupAuthority) {
    super(errors, "task resource cleanup incomplete");
    this.name = "TaskResourceCleanupIncompleteError";
    this.cleanupAuthority = authority;
  }
}

export function taskResourceCleanupAuthorityFromError(error: unknown): TaskResourceCleanupAuthority | null {
  return error instanceof TaskResourceCleanupIncompleteError ? error.cleanupAuthority : null;
}
