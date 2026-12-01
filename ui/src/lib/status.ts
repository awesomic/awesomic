export const STEP_STATUS = {
  PENDING: "pending",
  RUNNING: "running",
  COMPLETED: "completed",
  FAILED: "failed",
  SKIPPED: "skipped",
} as const;

export const RUN_STATUS = {
  ACCEPTED: "accepted",
  QUEUED: "queued",
  RUNNING: "running",
  COMPACTING: "compacting",
  WAITING_REVIEW: "waiting_review",
  COMPLETED: "completed",
  FAILED: "failed",
} as const;

export const TASK_DISPLAY_STATUS = {
  ...RUN_STATUS,
  DRAFT: "draft",
  REVIEW: "review",
  // An agent turn stopped before it finished (usually the Stop button); never a run status.
  STOPPED: "stopped",
} as const;

export type StepStatus = (typeof STEP_STATUS)[keyof typeof STEP_STATUS];
export type RunStatus = (typeof RUN_STATUS)[keyof typeof RUN_STATUS];
export type TaskDisplayStatus = (typeof TASK_DISPLAY_STATUS)[keyof typeof TASK_DISPLAY_STATUS];
