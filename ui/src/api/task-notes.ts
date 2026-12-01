import * as v from "valibot";
import { request } from "./client";

const TaskNoteSchema = v.object({
  messageId: v.string(),
  seq: v.number(),
});

export type TaskNote = v.InferOutput<typeof TaskNoteSchema>;

/**
 * A person's message on an assigned task (`POST /tasks/:id/notes`): it joins the
 * task's chat and notifies the other people on it, and never starts an agent turn.
 * One idempotency key per typed message, so a retried send never posts it twice.
 */
export function postTaskNote(taskId: string, body: string, idempotencyKey: string): Promise<TaskNote> {
  return request<TaskNote>(`/tasks/${encodeURIComponent(taskId)}/notes`, {
    method: "POST",
    body: { body },
    headers: { "Idempotency-Key": idempotencyKey },
    schema: TaskNoteSchema,
    // The key makes a retry safe; one is enough to ride out a dropped connection.
    retry: 1,
  });
}
