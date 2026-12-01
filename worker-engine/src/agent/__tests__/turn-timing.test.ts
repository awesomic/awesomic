import { describe, expect, test } from "bun:test";
import { createTurnTimingMarks, TURN_TIMING_FIELD_NAMES } from "../turn-timing";

describe("turn timing marks", () => {
  test("pins the lifecycle metadata field names", () => {
    expect(TURN_TIMING_FIELD_NAMES).toEqual({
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
    });
  });

  test("accumulates marks into one detached lifecycle metadata object", () => {
    const marks = createTurnTimingMarks();

    marks.mark(TURN_TIMING_FIELD_NAMES.queueWaitMs, 12);
    marks.mark(TURN_TIMING_FIELD_NAMES.sandboxAcquireMs, 34);
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushMs, 56);
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushFiles, 7);
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushBytes, 8_192);
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushMode, "restore");
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushCompletion, "incomplete");
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushSkipReason, "transfer_failed");
    marks.mark(TURN_TIMING_FIELD_NAMES.cliSpawnToFirstEventMs, 78);
    marks.mark(TURN_TIMING_FIELD_NAMES.firstAssistantMs, 90);
    marks.mark(TURN_TIMING_FIELD_NAMES.lastAssistantMs, 91);
    marks.mark(TURN_TIMING_FIELD_NAMES.pullMs, 23);
    marks.mark(TURN_TIMING_FIELD_NAMES.imageOutcomeMs, 10);
    marks.mark(TURN_TIMING_FIELD_NAMES.finalizeMs, 11);
    marks.mark(TURN_TIMING_FIELD_NAMES.renderFitMs, 12);
    marks.mark(TURN_TIMING_FIELD_NAMES.checkpointMs, 13);
    marks.mark(TURN_TIMING_FIELD_NAMES.projectSyncMs, 14);
    marks.mark(TURN_TIMING_FIELD_NAMES.autoPublishMs, 15);
    marks.mark(TURN_TIMING_FIELD_NAMES.fileReadyPublishMs, 16);
    marks.mark(TURN_TIMING_FIELD_NAMES.projectSyncFiles, 3);
    marks.mark(TURN_TIMING_FIELD_NAMES.projectSyncBytes, 4_096);
    marks.mark(TURN_TIMING_FIELD_NAMES.syncMs, 45);

    const metadata = marks.toLifecycleMetadata();

    expect(metadata).toEqual({
      queue_wait_ms: 12,
      sandbox_acquire_ms: 34,
      workspace_push_ms: 56,
      workspace_push_files: 7,
      workspace_push_bytes: 8_192,
      workspace_push_mode: "restore",
      workspace_push_completion: "incomplete",
      workspace_push_skip_reason: "transfer_failed",
      cli_spawn_to_first_event_ms: 78,
      first_assistant_ms: 90,
      last_assistant_ms: 91,
      pull_ms: 23,
      image_outcome_ms: 10,
      finalize_ms: 11,
      render_fit_ms: 12,
      checkpoint_ms: 13,
      project_sync_ms: 14,
      auto_publish_ms: 15,
      file_ready_publish_ms: 16,
      project_sync_files: 3,
      project_sync_bytes: 4_096,
      sync_ms: 45,
    });

    marks.mark(TURN_TIMING_FIELD_NAMES.syncMs, 67);
    expect(metadata.sync_ms).toBe(45);
    expect(marks.toLifecycleMetadata().sync_ms).toBe(67);
  });

  test("keeps an explicit null skip reason rather than dropping the field", () => {
    const marks = createTurnTimingMarks();

    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushMode, "full");
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushSkipReason, null);

    const metadata = marks.toLifecycleMetadata();

    // A skipped-nothing seed must stay distinguishable from a turn that never
    // seeded at all, so the key survives JSONB serialisation as an explicit null.
    expect(metadata).toEqual({ workspace_push_mode: "full", workspace_push_skip_reason: null });
    expect("workspace_push_skip_reason" in metadata).toBe(true);
    expect(JSON.parse(JSON.stringify(metadata)).workspace_push_skip_reason).toBeNull();
  });
});
