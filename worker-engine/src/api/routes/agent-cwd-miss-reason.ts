/**
 * Why one authorized workspace-file read found nothing.
 *
 * The read route has two sources for the same project-relative path: the
 * agent's ephemeral `cwd_path` on disk, and the durable `project_files` copy
 * that workspace sync wrote. A miss can therefore come from distinct states —
 * the workspace was torn down and no durable copy exists, the durable row is
 * ambiguous, the row lacks read provenance, its blob was collected — or from a
 * live workspace that simply does not hold the path.
 * Before this module every one of them threw the same bare
 * `NotFoundError`, so the UI could only ever say "file not found" and
 * production had no way to tell which state a user actually hit.
 *
 * The reason is a closed wire enum: it crosses the process boundary into the
 * 404 body (`ui/src/api/cwd-files.ts` parses it) and into one structured warn
 * per miss. It names a STATE, never a path or a message — a miss reason is
 * safe to log and safe to show; the path is already the caller's own input.
 */

import { NotFoundError } from "@/shared/index.ts";

/**
 * Closed set of miss states. Wire-visible values: adding one is a UI-visible
 * contract change, so `ui/src/lib/preview-miss-reason.ts` mirrors this list and
 * a cross-boundary test pins the two together.
 */
export const AGENT_CWD_MISS_REASONS = {
  /** The workspace folder itself is gone and the project has no durable copy at all. */
  workspaceGoneNoDurableCopy: "workspace_gone_no_durable_copy",
  /** The session predates project binding, so no durable copy is addressable. */
  sessionHasNoProject: "session_has_no_project",
  /** Several durable rows claim this path — legacy/invalid state, fails closed. */
  durableCopyAmbiguous: "durable_copy_ambiguous",
  /** A durable row exists but carries no trusted-read provenance. */
  durableCopyNotReadable: "durable_copy_not_readable",
  /** The durable row outlived its storage blob (deleted or collected). */
  durableBlobMissing: "durable_blob_missing",
  /**
   * The workspace is live (a project VM's Drive never closes; a host folder still
   * exists) and holds no file at this path, nor does the project: a path the
   * project does not hold, not a lost workspace.
   */
  notInProjectFiles: "not_in_project_files",
} as const;

export type AgentCwdMissReason = (typeof AGENT_CWD_MISS_REASONS)[keyof typeof AGENT_CWD_MISS_REASONS];

const MISS_REASON_VALUES = new Set<string>(Object.values(AGENT_CWD_MISS_REASONS));

/** True when `value` is one of the wire-visible miss reasons. */
export function isAgentCwdMissReason(value: unknown): value is AgentCwdMissReason {
  return typeof value === "string" && MISS_REASON_VALUES.has(value);
}

/**
 * A 404 that names which miss state produced it.
 *
 * Extends the generic `NotFoundError` message so existing callers and logs read
 * unchanged, and overrides `toJSON` — the same pattern `GalleryFreezeRejectedError`
 * uses — so `reason` reaches the client in the error body it already parses.
 */
export class WorkspaceFileMissError extends NotFoundError {
  public readonly reason: AgentCwdMissReason;

  constructor(path: string, reason: AgentCwdMissReason) {
    super("File", path);
    this.name = "WorkspaceFileMissError";
    this.reason = reason;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), reason: this.reason };
  }
}
