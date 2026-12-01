import { chatMentionsToPlainText } from "./chat-mentions";
import { displayPaths } from "./display-paths";

export interface AgentTaskMetadataTask {
  title: string | null;
  brief: string;
  projectId: string | null;
  artifactRunId: string | null;
  artifactPhase: string | null;
  externalOrigin?: { clientLabel: string } | null | undefined;
}

export interface AgentTaskMetadataDetail {
  title: string | null;
  brief: string;
  projectId: string | null;
  externalOrigin?: { clientLabel: string } | null;
}

export interface AgentTaskMetadata {
  projectId: string | null;
  /** The stored title, as rename fields edit it. */
  taskTitle: string;
  /** The title as the chat shows it: machine paths read plainly (`displayPaths`). */
  shownTaskTitle: string;
  legacyArtifact: { runId: string; phase: string } | null;
  externalOrigin: { clientLabel: string } | null;
}

export function resolveAgentTaskMetadata({
  taskId,
  task,
  detail,
}: {
  taskId: string;
  task: AgentTaskMetadataTask | null;
  detail: AgentTaskMetadataDetail | null;
}): AgentTaskMetadata {
  // The task detail is a raw server row, so its text may still carry mention tokens.
  const title = chatMentionsToPlainText(
    task?.title?.trim() ||
      task?.brief?.trim() ||
      detail?.title?.trim() ||
      detail?.brief?.trim() ||
      `Task ${taskId.slice(0, 8)}`,
  );

  return {
    projectId: task?.projectId ?? detail?.projectId ?? null,
    taskTitle: title,
    shownTaskTitle: displayPaths(title),
    externalOrigin: task?.externalOrigin ?? detail?.externalOrigin ?? null,
    legacyArtifact:
      task?.artifactRunId && task.artifactPhase ? { runId: task.artifactRunId, phase: task.artifactPhase } : null,
  };
}
