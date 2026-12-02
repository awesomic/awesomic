import * as v from "valibot";
import { request } from "./client";

const taskPath = (taskId: string, suffix: string) => `/tasks/${encodeURIComponent(taskId)}/${suffix}`;

const DeadlineConstraintsSchema = v.object({
  canEdit: v.boolean(),
  minDate: v.nullable(v.string()),
  maxDate: v.nullable(v.string()),
  currentDeadline: v.nullable(v.string()),
  /** Whether a deadline earlier than the current one shows a warning first. */
  warnOnShortening: v.boolean(),
  validateWeekdays: v.boolean(),
  hasTalent: v.boolean(),
});
export type DeadlineConstraints = v.InferOutput<typeof DeadlineConstraintsSchema>;

/** The day window and rules the edit dialog validates against. */
export const getHumanDeadlineConstraints = (taskId: string) =>
  request<DeadlineConstraints>(taskPath(taskId, "human-deadline"), { schema: DeadlineConstraintsSchema });

/** What a client may change on a sent task: the brief as plain text and the deadline as `YYYY-MM-DD`. */
export interface HumanTaskEdit {
  description?: string;
  deadline?: string;
}

/**
 * Saves the brief and/or deadline as the client. A refusal is a 422 with the Marketplace's own
 * sentence (`humanStatusErrorReason`), and nothing is saved when any part is refused. Not retried.
 */
export const editHumanTask = (taskId: string, edit: HumanTaskEdit) =>
  request<unknown>(taskPath(taskId, "human-edit"), { method: "PATCH", body: { ...edit }, retry: false });
