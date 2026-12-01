/**
 * §63: shared lifecycle constants for `.fig` background parsing. State lives
 * in the source `project_files.metadata` jsonb under `figma_parse_status`;
 * these are the only values that key is ever set to. Keep the polling WHERE
 * clause and the partial index (migration 149) in sync with QUEUED.
 */

export const FIGMA_PARSE_STATUS_KEY = "figma_parse_status";

export const FIGMA_PARSE_STATUS = {
  QUEUED: "queued",
  RUNNING: "running",
  DONE: "done",
  FAILED: "failed",
} as const;

export type FigmaParseStatus = (typeof FIGMA_PARSE_STATUS)[keyof typeof FIGMA_PARSE_STATUS];
