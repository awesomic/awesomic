import { buildArtifactUrl } from "./artifact-url";
import { DEFAULT_FALLBACK_PHASE } from "./phases";
import { buildReadableTaskTitle } from "./task-title";

export interface TaskArtifactPreviewInput {
  id: string;
  title: string | null;
  brief: string;
  runId: string | null;
  artifactRunId: string | null;
  artifactPhase: string | null;
  agentSessionId?: string | null;
  projectId: string | null;
  createdAt: string;
  lastActivityAt?: string | null;
  thumbnailUrl?: string | null;
  previewCapturedAt?: string | null;
  previewStatus?: "ready" | "blank" | "failed" | null;
  previewContentKinds?: string[];
  lastGoodThumbnailUrl?: string | null;
}

export interface TaskArtifactPreview {
  taskId: string;
  projectId: string | null;
  title: string;
  updatedAt: string;
  previewVersion: string;
  url: string | null;
  agentSessionId: string | null;
  thumbnailUrl: string | null;
  lastGoodThumbnailUrl: string | null;
  previewStatus: "ready" | "blank" | "failed" | null;
  previewContentKinds: string[];
  shouldUseLivePreview: boolean;
}

/** A live iframe is only a short-lived bridge while a new capture row is created. */
export const TASK_PREVIEW_LIVE_IFRAME_MAX_AGE_MS = 10 * 60 * 1000;

function hasDurablePreviewRow(task: TaskArtifactPreviewInput): boolean {
  if (task.previewStatus !== null && task.previewStatus !== undefined) return true;
  // Older API responses can omit previewStatus. Keep capturedAt as their
  // compatibility fallback, but never let it override an explicit null status.
  return task.previewStatus === undefined && task.previewCapturedAt !== null && task.previewCapturedAt !== undefined;
}

function isWithinLivePreviewWindow(createdAt: string, now: Date): boolean {
  const createdAtMs = Date.parse(createdAt);
  const ageMs = now.getTime() - createdAtMs;
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < TASK_PREVIEW_LIVE_IFRAME_MAX_AGE_MS;
}

export function resolveTaskArtifactPreviewUrl(task: TaskArtifactPreviewInput): string | null {
  const runId = task.artifactRunId ?? task.runId;
  if (!runId) return null;
  return buildArtifactUrl(runId, task.artifactPhase ?? DEFAULT_FALLBACK_PHASE);
}

export function buildTaskArtifactPreview(task: TaskArtifactPreviewInput, now: Date = new Date()): TaskArtifactPreview {
  const url = resolveTaskArtifactPreviewUrl(task);
  const thumbnailUrl = task.thumbnailUrl ?? null;
  const lastGoodThumbnailUrl = task.lastGoodThumbnailUrl ?? null;
  const hasPreviewImage = Boolean(thumbnailUrl || lastGoodThumbnailUrl);
  const hasLivePreviewSource = Boolean(url || task.agentSessionId);
  return {
    taskId: task.id,
    projectId: task.projectId,
    title: buildReadableTaskTitle(task),
    updatedAt: task.lastActivityAt ?? task.createdAt,
    previewVersion: task.lastActivityAt ?? task.createdAt,
    url,
    agentSessionId: task.agentSessionId ?? null,
    thumbnailUrl,
    lastGoodThumbnailUrl,
    previewStatus: task.previewStatus ?? null,
    previewContentKinds: task.previewContentKinds ?? [],
    shouldUseLivePreview:
      !hasPreviewImage &&
      !hasDurablePreviewRow(task) &&
      hasLivePreviewSource &&
      isWithinLivePreviewWindow(task.createdAt, now),
  };
}

/** Pick the preview a project card/row should show: real imagery beats a
 * newer preview-less draft, a live-bridgeable task beats a dead one, and the
 * newest preview still seeds the branded placeholder when nothing has media. */
export function selectPrimaryTaskArtifactPreview(
  previews: readonly TaskArtifactPreview[],
): TaskArtifactPreview | undefined {
  return (
    previews.find((preview) => preview.thumbnailUrl || preview.lastGoodThumbnailUrl) ??
    previews.find((preview) => preview.shouldUseLivePreview && (preview.url || preview.agentSessionId)) ??
    previews[0]
  );
}

export function groupTaskArtifactPreviewsByProject(
  tasks: TaskArtifactPreviewInput[],
  limitPerProject: number,
): Map<string, TaskArtifactPreview[]> {
  const grouped = new Map<string, TaskArtifactPreview[]>();
  const sorted = [...tasks].sort((a, b) => {
    const aTime = Date.parse(a.lastActivityAt ?? a.createdAt);
    const bTime = Date.parse(b.lastActivityAt ?? b.createdAt);
    return bTime - aTime;
  });

  for (const task of sorted) {
    if (!task.projectId) continue;
    const preview = buildTaskArtifactPreview(task);
    const current = grouped.get(task.projectId) ?? [];
    if (current.length >= limitPerProject) continue;
    current.push(preview);
    grouped.set(task.projectId, current);
  }

  return grouped;
}
