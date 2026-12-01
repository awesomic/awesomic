import type { TurnTimingPayload } from "../shared/types/events.ts";

export const TURN_TIMING_FIELD_NAMES = {
  queueWaitMs: "queue_wait_ms",
  sandboxAcquireMs: "sandbox_acquire_ms",
  workspacePushMs: "workspace_push_ms",
  workspacePushFiles: "workspace_push_files",
  workspacePushBytes: "workspace_push_bytes",
  workspacePushMode: "workspace_push_mode",
  workspacePushCompletion: "workspace_push_completion",
  workspacePushSkipReason: "workspace_push_skip_reason",
  cliSpawnToFirstEventMs: "cli_spawn_to_first_event_ms",
  firstAssistantMs: "first_assistant_ms",
  lastAssistantMs: "last_assistant_ms",
  pullMs: "pull_ms",
  imageOutcomeMs: "image_outcome_ms",
  finalizeMs: "finalize_ms",
  renderFitMs: "render_fit_ms",
  checkpointMs: "checkpoint_ms",
  projectSyncMs: "project_sync_ms",
  autoPublishMs: "auto_publish_ms",
  fileReadyPublishMs: "file_ready_publish_ms",
  projectSyncFiles: "project_sync_files",
  projectSyncBytes: "project_sync_bytes",
  syncMs: "sync_ms",
} as const satisfies Record<string, keyof TurnTimingPayload>;

export type TurnTimingFieldName = (typeof TURN_TIMING_FIELD_NAMES)[keyof typeof TURN_TIMING_FIELD_NAMES];

export type TurnTimingMetadata = TurnTimingPayload;

/**
 * The value a given field accepts. Most marks are durations, but the workspace
 * push marks are categorical, so the accepted type follows the field itself
 * rather than being widened to `number | string` for every mark.
 */
export type TurnTimingMarkValue<F extends TurnTimingFieldName> = Exclude<TurnTimingPayload[F], undefined>;

export interface TurnTimingMarks {
  mark<F extends TurnTimingFieldName>(field: F, value: TurnTimingMarkValue<F>): void;
  toLifecycleMetadata(): TurnTimingMetadata;
}

export function createTurnTimingMarks(): TurnTimingMarks {
  const marks: TurnTimingMetadata = {};

  return {
    mark(field, value) {
      (marks as Record<TurnTimingFieldName, unknown>)[field] = value;
    },
    toLifecycleMetadata() {
      return { ...marks };
    },
  };
}
