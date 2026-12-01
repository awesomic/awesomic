import type { ServerTask } from "../api/types";
import { RUN_STATUS, type RunStatus, TASK_DISPLAY_STATUS, type TaskDisplayStatus } from "./status";

const GENERATING_STATUSES = new Set<TaskDisplayStatus>([
  TASK_DISPLAY_STATUS.ACCEPTED,
  TASK_DISPLAY_STATUS.QUEUED,
  TASK_DISPLAY_STATUS.RUNNING,
  TASK_DISPLAY_STATUS.COMPACTING,
]);

export function isTaskGenerating(status: TaskDisplayStatus): boolean {
  return GENERATING_STATUSES.has(status);
}

/**
 * On an agent task, the placement statuses: a person's My Tasks column (and
 * `review` from the legacy pipeline or a stopped turn, told apart by the session status).
 * They place the card; they say nothing about the agent.
 * Mirrors `agentDisplayStatus` in `worker-engine/src/marketplace/home-projection.ts`. A
 * talent task's `review` is the talent's delivery, so it keeps meaning "waiting for review".
 */
const PERSON_PLACEMENTS = new Set<ServerTask["status"]>(["on_hold", "review"]);

function mapPersistedTaskStatus(status: ServerTask["status"]): TaskDisplayStatus {
  if (status === "draft" || status === "on_hold") return TASK_DISPLAY_STATUS.DRAFT;
  if (status === "review") return TASK_DISPLAY_STATUS.WAITING_REVIEW;
  if (status === "completed") return TASK_DISPLAY_STATUS.COMPLETED;
  if (status === "failed") return TASK_DISPLAY_STATUS.FAILED;
  return TASK_DISPLAY_STATUS.RUNNING;
}

export function shouldSyncTaskStatusFromRun(
  runStatus: RunStatus,
  parentRunId: string | null,
  revisionFeedback: string | null = parentRunId,
): boolean {
  if (!parentRunId || revisionFeedback == null) return true;
  return runStatus !== RUN_STATUS.COMPLETED && runStatus !== RUN_STATUS.FAILED;
}

export function isRevisionLatestRun(
  latestRun: NonNullable<ServerTask["latestRun"]> | null | undefined,
): latestRun is NonNullable<ServerTask["latestRun"]> {
  return !!latestRun?.parentRunId && latestRun.revisionFeedback != null;
}

export function mapServerTaskStatus(task: ServerTask): TaskDisplayStatus {
  // A queued turn is claimed-but-not-yet-picked-up by the worker (P1-5), still
  // in progress — not idle. Treat it as RUNNING alongside running so a
  // waiting-in-queue task doesn't render as draft/idle in the list. (An
  // `interrupted` session is paused, not running: in a person's column it reads as
  // stopped below; anywhere else it falls through to the persisted/run mapping; see
  // pause control, #392.)
  const sessionStatus = task.agentSession?.status;
  if (sessionStatus === "queued" || sessionStatus === "running") {
    return TASK_DISPLAY_STATUS.RUNNING;
  }
  if (task.agentSession?.status === "error") {
    // A session in error failed. Reading it as finished whenever `tasks.status` happens to be
    // `completed` hid real failures: orphan-session recovery marks a stuck session on a
    // completed task, and the `unsafe_replay` settle writes `error` with no in-flight fence.
    return TASK_DISPLAY_STATUS.FAILED;
  }
  // A stopped turn left in a person's column reads as stopped even when an older run finished.
  if (task.source !== "human" && PERSON_PLACEMENTS.has(task.status) && sessionStatus === "interrupted") {
    return TASK_DISPLAY_STATUS.STOPPED;
  }
  if (
    task.latestRun &&
    shouldSyncTaskStatusFromRun(
      task.latestRun.status,
      isRevisionLatestRun(task.latestRun) ? task.latestRun.parentRunId : null,
    )
  ) {
    return task.latestRun.status;
  }
  if (task.source !== "human" && PERSON_PLACEMENTS.has(task.status)) {
    // A settled turn's own result: a finished task moved to Active must not read as waiting
    // for review.
    if (sessionStatus === "idle") return TASK_DISPLAY_STATUS.COMPLETED;
    // A live session still has something to say, and the board reads it from the session, so
    // the list must not fall through to the placement and call it Draft. These mirror
    // `agentDisplayStatus`: `awaiting_user` is the customer question, `compacting` is the
    // turn folding its own transcript.
    if (sessionStatus === "awaiting_user") return TASK_DISPLAY_STATUS.WAITING_REVIEW;
    if (sessionStatus === "compacting") return TASK_DISPLAY_STATUS.COMPACTING;
    // No session left (archived): a settled revision run, skipped above, is the agent's own result.
    if (!task.agentSession && task.latestRun) return task.latestRun.status;
    // No session and no run: the agent never ran, so the placement is still a draft.
    if (!task.agentSession) return TASK_DISPLAY_STATUS.DRAFT;
  }
  return mapPersistedTaskStatus(task.status);
}
