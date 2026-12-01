import * as v from "valibot";
import { request } from "./client";

const TeammateTaskCreateSchema = v.object({
  taskId: v.string(),
  sessionId: v.nullable(v.string()),
  // A worker that predates adding the assignee to the project never sends it.
  addedToProject: v.optional(v.boolean(), false),
});

/** A project file a teammate task carries; `type` decides whether the chat shows it as an image. */
export interface TeammateTaskAttachment {
  type: "file" | "image";
  fileId: string;
}

/**
 * Assigns a task to a teammate on the caller's team, or to the caller (`POST /teammate-tasks`): no
 * Marketplace, no agent turn. `addToProject` lets a project owner give an assignee who cannot edit
 * the project editor access in the same request.
 */
export const createTeammateTask = (input: {
  projectId: string;
  assigneeId: string;
  body: string;
  idempotencyKey: string;
  addToProject?: boolean;
  /** Project files shown on the task's first message, as in any chat. */
  attachments?: readonly TeammateTaskAttachment[];
}) =>
  request<v.InferOutput<typeof TeammateTaskCreateSchema>>("/teammate-tasks", {
    method: "POST",
    body: {
      projectId: input.projectId,
      assigneeId: input.assigneeId,
      body: input.body,
      ...(input.addToProject ? { addToProject: true } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    },
    headers: { "Idempotency-Key": input.idempotencyKey },
    schema: TeammateTaskCreateSchema,
  });
