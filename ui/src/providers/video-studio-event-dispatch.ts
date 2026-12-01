/**
 * Video-studio SSE event dispatch — pure routing from a project event to the
 * `video-studio-store`. The single module allowed `.getState()` for
 * SSE-sourced writes (AGENTS.md § Conditional gotchas); node components read via the
 * fine-grained `useNodeGeneration` selector.
 *
 * The wire envelope is `{ type, payload, ts }` (`project-event-bus.ts`); the
 * provider applies `snakeToCamel` before validation, so the schema below
 * describes the post-conversion camelCase shape.
 */

import * as v from "valibot";
import { VideoCommentSchema } from "../api/video-comments";
import { VideoQualityReportSchema } from "../api/video-studio";
import { shouldMarkGraphConflictForEvent, useVideoStudioStore } from "../stores/video-studio-store";

const JobTypeSchema = v.picklist(["image", "video", "export", "review"]);
export const VIDEO_JOB_CANCELLED_EVENT_TYPE = "video_job_cancelled";
export const VIDEO_JOB_AMBIGUOUS_EVENT_TYPE = "video_job_ambiguous";

const ReviewCompletedPayloadSchema = v.object({
  videoProjectId: v.string(),
  jobId: v.string(),
  assetId: v.string(),
  report: VideoQualityReportSchema,
});

const CommentEventPayloadSchema = v.object({ comment: VideoCommentSchema });

const CommentDeletedPayloadSchema = v.object({ commentId: v.string(), videoAssetId: v.string() });

const JobCompletedPayloadSchema = v.object({
  videoProjectId: v.string(),
  jobId: v.string(),
  nodeId: v.nullable(v.string()),
  jobType: JobTypeSchema,
  resultAssetId: v.string(),
  sourceVideoCommentId: v.optional(v.nullable(v.string())),
  model: v.optional(v.nullable(v.string())),
  costUsd: v.optional(v.nullable(v.union([v.number(), v.string()]))),
});

const JobFailedPayloadSchema = v.object({
  videoProjectId: v.string(),
  jobId: v.string(),
  nodeId: v.nullable(v.string()),
  jobType: JobTypeSchema,
  status: v.optional(v.picklist(["failed", "expired"])),
  error: v.string(),
});

const JobCancelledPayloadSchema = v.object({
  videoProjectId: v.string(),
  jobId: v.string(),
  nodeId: v.nullable(v.string()),
  jobType: JobTypeSchema,
  model: v.optional(v.nullable(v.string())),
  costUsd: v.optional(v.nullable(v.union([v.number(), v.string()]))),
});

const JobAmbiguousPayloadSchema = v.object({
  videoProjectId: v.string(),
  jobId: v.string(),
  nodeId: v.nullable(v.string()),
  jobType: JobTypeSchema,
  model: v.optional(v.nullable(v.string())),
  costUsd: v.optional(v.nullable(v.union([v.number(), v.string()]))),
  error: v.string(),
});

function normalizedCost(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export const VideoGraphUpdatedPayloadSchema = v.object({
  videoProjectId: v.string(),
  currentRevision: v.number(),
  focusShotId: v.optional(v.nullable(v.string())),
  // Origin identity of the edit that produced this revision: the
  // `clientMutationId` of the request that caused it, echoed back so the
  // issuing client can recognise its own commit. Optional — a server older
  // than this field omits it, and the store's in-flight suppression covers
  // that case.
  originClientMutationId: v.optional(v.nullable(v.string())),
});

/**
 * SSE envelope. `payload` is loosely typed at the envelope level and
 * narrowed per `type` in the dispatch switch — the backend may add event
 * types whose payloads this module does not yet model.
 */
export const VideoStudioEventSchema = v.object({
  type: v.string(),
  payload: v.record(v.string(), v.unknown()),
  ts: v.string(),
});

export type VideoStudioEvent = v.InferOutput<typeof VideoStudioEventSchema>;

/**
 * Route a validated video-studio event to the store. Caller validates the
 * envelope with `VideoStudioEventSchema` first; this narrows the payload.
 */
export function dispatchVideoEvent(event: VideoStudioEvent, streamProjectId: string): void {
  const store = useVideoStudioStore.getState();
  // EventSource callbacks can still run from the browser task queue after a
  // project switch closed the old stream. The stream identity is therefore a
  // required part of dispatch, not just transport metadata.
  if (store.projectId !== null && store.projectId !== streamProjectId) return;

  switch (event.type) {
    case "video_job_completed": {
      const parsed = v.safeParse(JobCompletedPayloadSchema, event.payload);
      if (!parsed.success) return;
      const p = parsed.output;
      if (p.videoProjectId !== streamProjectId) return;
      if (!p.nodeId) {
        if (p.jobType === "export") store.setFinalExport(p.resultAssetId, p.jobId);
        return;
      }
      store.setNodeGeneration(p.nodeId, {
        status: "completed",
        jobId: p.jobId,
        jobType: p.jobType,
        model: p.model ?? null,
        costUsd: normalizedCost(p.costUsd),
        resultAssetId: p.resultAssetId,
        error: null,
      });
      if (p.jobType === "video" && !p.sourceVideoCommentId) store.selectNode(p.nodeId);
      if (p.sourceVideoCommentId) {
        store.markRevisionReady(p.sourceVideoCommentId, { nodeId: p.nodeId, newAssetId: p.resultAssetId });
      }
      // Sequence membership is server-owned. The completion transaction
      // updates the clip_sequence, bumps graph_revision, then emits
      // video_graph_updated; the provider reconcile hydrates that graph. A
      // client mirror here would mark the graph dirty and race the authoritative
      // revision with a stale autosave.
      return;
    }
    case VIDEO_JOB_CANCELLED_EVENT_TYPE: {
      const parsed = v.safeParse(JobCancelledPayloadSchema, event.payload);
      if (!parsed.success) return;
      const p = parsed.output;
      if (p.videoProjectId !== streamProjectId || !p.nodeId) return;
      store.setNodeGeneration(p.nodeId, {
        status: "cancelled",
        jobId: p.jobId,
        jobType: p.jobType,
        model: p.model ?? null,
        costUsd: normalizedCost(p.costUsd),
        error: null,
      });
      return;
    }
    case VIDEO_JOB_AMBIGUOUS_EVENT_TYPE: {
      const parsed = v.safeParse(JobAmbiguousPayloadSchema, event.payload);
      if (!parsed.success) return;
      const p = parsed.output;
      if (p.videoProjectId !== streamProjectId || !p.nodeId) return;
      store.setNodeGeneration(p.nodeId, {
        status: "ambiguous",
        jobId: p.jobId,
        jobType: p.jobType,
        model: p.model ?? null,
        costUsd: normalizedCost(p.costUsd),
        error: p.error,
      });
      return;
    }
    case "video_job_failed": {
      const parsed = v.safeParse(JobFailedPayloadSchema, event.payload);
      if (!parsed.success) return;
      const p = parsed.output;
      if (p.videoProjectId !== streamProjectId) return;
      if (!p.nodeId) {
        if (p.jobType === "export") {
          store.setExportJob({ status: p.status ?? "failed", jobId: p.jobId, jobType: p.jobType, error: p.error });
        }
        return;
      }
      store.setNodeGeneration(p.nodeId, {
        status: p.status ?? "failed",
        jobId: p.jobId,
        jobType: p.jobType,
        error: p.error,
      });
      return;
    }
    case "video_comment_created":
    case "video_comment_updated":
    case "video_comment_resolved": {
      const parsed = v.safeParse(CommentEventPayloadSchema, event.payload);
      if (!parsed.success || parsed.output.comment.videoProjectId !== streamProjectId) return;
      store.upsertComment(parsed.output.comment);
      return;
    }
    case "video_comment_deleted": {
      const parsed = v.safeParse(CommentDeletedPayloadSchema, event.payload);
      if (!parsed.success) return;
      store.removeComment(parsed.output.commentId);
      return;
    }
    case "video_review_completed": {
      const parsed = v.safeParse(ReviewCompletedPayloadSchema, event.payload);
      if (!parsed.success || parsed.output.videoProjectId !== streamProjectId) return;
      store.setQualityReport(parsed.output.assetId, parsed.output.report);
      return;
    }
    case "video_graph_updated": {
      const parsed = v.safeParse(VideoGraphUpdatedPayloadSchema, event.payload);
      if (!parsed.success || parsed.output.videoProjectId !== streamProjectId) return;
      if (
        shouldMarkGraphConflictForEvent({
          projectId: store.projectId,
          graphDirty: store.graphDirty,
          incomingRevision: parsed.output.currentRevision,
          storeRevision: store.graphRevision,
          originClientMutationId: parsed.output.originClientMutationId,
        })
      ) {
        store.markGraphConflict(parsed.output.currentRevision);
      }
      return;
    }
    default:
      // Unknown event types: ignore (forward-compat for future additions).
      return;
  }
}
