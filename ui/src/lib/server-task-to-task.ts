import type { ServerTask } from "../api/types";
import type { Task } from "../stores/task-store";
import { chatMentionPreviewToPlainText, chatMentionsToPlainText } from "./chat-mentions";
import { isRevisionLatestRun, mapServerTaskStatus } from "./task-status";

/**
 * The task-list projection's preview caps, mirrored from
 * `worker-engine/src/lib/task-list-preview.ts` (`TASK_BRIEF_PREVIEW_MAX_CHARS`,
 * `TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS`): a preview this long may end in a cut-off mention.
 */
export const TASK_BRIEF_PREVIEW_MAX_CHARS = 500;
export const TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS = 200;

/**
 * The single wire → UI projection for a chat row.
 *
 * Both the task store's own fetches and the Recents page's page-local cursor
 * fetch go through here, so a field added to `ServerTask` reaches every list
 * surface at once. `InboxPage` keeps a separate, deliberately narrower
 * `serverTaskToInboxTask` for its own `InboxTaskLike` shape — the two are not
 * the same projection and must not be merged.
 *
 * Title, brief, and latest line are row text: project/teammate mention tokens
 * read as plain `@name` here, once, for every list surface.
 */
export function serverTaskToTask(server: ServerTask): Task {
  return {
    id: server.id,
    title: server.title === null ? null : chatMentionsToPlainText(server.title),
    brief: chatMentionPreviewToPlainText(server.brief, TASK_BRIEF_PREVIEW_MAX_CHARS),
    status: mapServerTaskStatus(server),
    holdReason: server.holdReason ?? null,
    createdAt: server.createdAt,
    lastActivityAt: server.lastActivityAt ?? null,
    runId: server.latestRun?.id ?? null,
    artifactRunId: server.artifactRunId ?? server.latestRun?.id ?? null,
    agentSessionId: server.agentSession?.id ?? null,
    provider: server.agentSession?.provider ?? null,
    sessionStatus: server.agentSession?.status ?? null,
    artifactPhase: server.artifactPhase ?? null,
    commentRunId: server.commentRunId ?? null,
    creatorName: server.creatorName ?? null,
    createdBy: server.createdBy ?? null,
    hasVariations: server.hasVariations ?? false,
    hasMultiPage: server.hasMultiPage ?? false,
    latestRunParentId: isRevisionLatestRun(server.latestRun) ? server.latestRun.parentRunId : null,
    projectId: server.projectId ?? null,
    source: server.source,
    participants: server.participants ?? [],
    notificationFollowing: server.notificationFollowing ?? false,
    ...(server.pinned === undefined ? {} : { pinned: server.pinned }),
    readActivityAt: server.readActivityAt ?? null,
    contentAt: server.contentAt ?? null,
    lastMessage: server.lastMessage
      ? chatMentionPreviewToPlainText(server.lastMessage, TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS)
      : (server.lastMessage ?? null),
    lastMessageRole: server.lastMessageRole ?? null,
    lastMessageAuthorName: server.lastMessageAuthorName ?? null,
    lastMessageAuthorAvatarUrl: server.lastMessageAuthorAvatarUrl ?? null,
    externalOrigin: server.externalOrigin ?? null,
    clientName: server.clientName ?? null,
    thumbnailUrl: server.thumbnailUrl ?? null,
    previewCapturedAt: server.previewCapturedAt ?? null,
    previewStatus: server.previewStatus ?? null,
    previewSource: server.previewSource ?? null,
    previewContentKinds: server.previewContentKinds ?? [],
    lastGoodThumbnailUrl: server.lastGoodThumbnailUrl ?? null,
    assignedTo: server.assignedTo ?? server.assignee?.id ?? null,
    assignee: server.assignee ?? null,
    createdByUser: server.createdByUser ?? null,
  };
}
