import { toast } from "sonner";
import { ApiError } from "@/api/client";
import { deleteFile, type ProjectFile } from "@/api/files";
import { createTeammateTask, type TeammateTaskAttachment } from "@/api/teammate-tasks";
import type { PromptAttachmentDraft } from "@/components/prompt/ImageAttachmentControl";
import { invalidateTeamRoster, type Teammate } from "@/lib/teammate-roster";
import { uploadFileToProject } from "@/lib/upload-file";

export const TEAMMATE_BODY_REQUIRED = "Write what you need from your teammate.";
export const TEAMMATE_CHIPS_UNSUPPORTED = "Skills, apps and prompts can't go to a teammate yet. Remove them to send.";

type UploadToProject = (projectId: string, file: File) => Promise<Pick<ProjectFile, "id" | "mimeType">>;
type DeleteProjectFile = (fileId: string) => Promise<unknown>;

/**
 * Files already uploaded by an earlier, failed send, so a retry carries the same project files
 * instead of uploading a second copy. Keyed by the composer's File; the project is checked too.
 */
export type TeammateUploadCache = WeakMap<File, { projectId: string } & Pick<ProjectFile, "id" | "mimeType">>;

/**
 * The composer's files as project files the task can carry. A teammate task has no agent turn to
 * move a staged chat upload into the project, so a new file is uploaded straight to the project's
 * Files, and an existing project file is passed as it is.
 */
export async function uploadTeammateTaskFiles(
  projectId: string,
  drafts: readonly Pick<PromptAttachmentDraft, "file" | "existing">[],
  upload: UploadToProject = (id, file) => uploadFileToProject(id, file),
  cache?: TeammateUploadCache,
): Promise<{ attachments: TeammateTaskAttachment[]; uploaded: { file: File; fileId: string }[] }> {
  const attachments: TeammateTaskAttachment[] = [];
  // Only the files this call uploaded; reused and existing project files are never listed.
  const uploadedNow: { file: File; fileId: string }[] = [];
  for (const draft of drafts) {
    if (draft.existing) {
      attachments.push({ type: draft.existing.isImage ? "image" : "file", fileId: draft.existing.fileId });
    } else if (draft.file) {
      const cached = cache?.get(draft.file);
      const reused = cached?.projectId === projectId ? cached : null;
      const uploaded = reused ?? (await upload(projectId, draft.file));
      if (!reused) uploadedNow.push({ file: draft.file, fileId: uploaded.id });
      cache?.set(draft.file, { projectId, id: uploaded.id, mimeType: uploaded.mimeType });
      const mime = uploaded.mimeType ?? draft.file.type;
      attachments.push({ type: mime.startsWith("image/") ? "image" : "file", fileId: uploaded.id });
    }
  }
  return { attachments, uploaded: uploadedNow };
}

/**
 * Statuses where the server checked the task and refused it, so nothing was written and the files
 * this send uploaded are attached to nothing. Not 401/408/429 or a network failure/5xx: the client's
 * own retry reuses the Idempotency-Key, so an earlier attempt may already have created the task.
 */
const REFUSAL_STATUSES = new Set([400, 403, 404, 409, 422]);

function isServerRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.kind === "http" && REFUSAL_STATUSES.has(error.status);
}

/** What the composer says once the task is created: the assignee was notified, or it is the viewer's own. */
export function teammateTaskSentMessage(assignee: Pick<Teammate, "name" | "isViewer">): string {
  return assignee.isViewer ? "Added to your tasks." : `Assigned to ${assignee.name} — they've been notified.`;
}

/**
 * Starts a task assigned to a teammate (or to the viewer) from the new-task composer, then says so.
 * No agent turn runs, so the task page opens without a pending first send. A task needs words for the
 * assignee to read. Files go along on its first message; Explore chips (skills, apps, prompts) are
 * refused before anything is written, because only an agent turn can use them and dropping them
 * silently would lose what the client attached. `addToProject` is set when the assignee cannot edit the project and the viewer owns it.
 */
export async function sendTeammateTask({
  projectId,
  idempotencyKey,
  assignee,
  addToProject,
  body,
  files = [],
  chipCount,
  upload,
  uploadCache,
  remove = deleteFile,
}: {
  projectId: string;
  idempotencyKey: string;
  assignee: Pick<Teammate, "id" | "name" | "isViewer">;
  addToProject: boolean;
  body: string;
  /** The composer's attached files; they go on the task's first message. */
  files?: readonly Pick<PromptAttachmentDraft, "file" | "existing">[];
  /** Explore chips the composer holds; a teammate cannot receive them. */
  chipCount: number;
  upload?: UploadToProject;
  /** Uploads kept across retries, so a failed send never leaves duplicate copies in the project. */
  uploadCache?: TeammateUploadCache;
  remove?: DeleteProjectFile;
}): Promise<{ taskId: string }> {
  if (chipCount > 0) throw new Error(TEAMMATE_CHIPS_UNSUPPORTED);
  if (!body.trim()) throw new Error(TEAMMATE_BODY_REQUIRED);
  // Only after the local checks, so a send refused here never uploads a file.
  const { attachments, uploaded } = await uploadTeammateTaskFiles(projectId, files, upload, uploadCache);
  let created: Awaited<ReturnType<typeof createTeammateTask>>;
  try {
    created = await createTeammateTask({
      projectId,
      assigneeId: assignee.id,
      body,
      idempotencyKey,
      addToProject,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  } catch (error) {
    // A refused send leaves no stray copies in the project's Files; a retry uploads afresh.
    if (isServerRefusal(error)) {
      for (const { file } of uploaded) uploadCache?.delete(file);
      // In the background: the refusal is shown at once, whatever the deletes wait on.
      void Promise.allSettled(uploaded.map(({ fileId }) => remove(fileId)));
    }
    throw error;
  }
  // The assignee's access and "last assigned" just changed: the next composer reads this project afresh.
  invalidateTeamRoster(projectId);
  toast.success(teammateTaskSentMessage(assignee));
  return { taskId: created.taskId };
}
