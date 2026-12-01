export const MESSAGE_STATUS = {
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
} as const;

export const STEP_STATUS = MESSAGE_STATUS;

export type MessageStatus = (typeof MESSAGE_STATUS)[keyof typeof MESSAGE_STATUS];
export type StepStatus = MessageStatus;
export type RunStatus = (typeof RUN_STATUS)[keyof typeof RUN_STATUS];
export type TaskDisplayStatus = (typeof TASK_DISPLAY_STATUS)[keyof typeof TASK_DISPLAY_STATUS];
