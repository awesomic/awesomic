/**
 * The context a planned task carries to its build (AWE-243): the provider, the
 * models, the effort, the skills, the apps and the files its first message
 * carried, so a planned task is never a poorer task than the same request sent
 * directly.
 *
 * It is read with the message route's own `validate`, so there is one set of
 * rules for what a message may carry. The client sends it snake_case and the
 * plan row stores it camelCase; the parser reads both.
 */

import type { AgentMessageBody } from "@/api/lib/agent-turn-submit-inputs.ts";
import { validate } from "@/api/routes/agent-message.ts";
import { ValidationError } from "@/shared/errors.ts";

export type BriefSubmission = Pick<
  AgentMessageBody,
  | "content"
  | "provider"
  | "model"
  | "imageModel"
  | "videoModel"
  | "reasoningEffort"
  | "skillIds"
  | "skillPlacements"
  | "appIds"
  | "attachments"
>;

/** Only the fields a person picks: the task, the brief and the retry are the server's own. */
export function parseBriefSubmission(taskId: string, raw: unknown): BriefSubmission | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("submission must be an object", { submission: "must be an object" });
  }
  const record = raw as Record<string, unknown>;
  const body = validate({
    task_id: taskId,
    content: record.content,
    provider: record.provider,
    model: record.model,
    image_model: record.image_model ?? record.imageModel,
    video_model: record.video_model ?? record.videoModel,
    reasoning_effort: record.reasoning_effort ?? record.reasoningEffort,
    skill_ids: record.skill_ids ?? record.skillIds,
    skill_placements: record.skill_placements ?? record.skillPlacements,
    app_ids: record.app_ids ?? record.appIds,
    attachments: record.attachments,
  });
  return {
    content: body.content,
    provider: body.provider,
    model: body.model,
    imageModel: body.imageModel,
    videoModel: body.videoModel,
    reasoningEffort: body.reasoningEffort,
    skillIds: body.skillIds,
    skillPlacements: body.skillPlacements,
    appIds: body.appIds,
    attachments: body.attachments,
  };
}

/**
 * The positions, moved onto the brief. The brief starts with the client's own
 * words after a trim, so every position moves up by the whitespace removed.
 */
export function remapSubmissionPositions(submission: BriefSubmission, offset: number): BriefSubmission {
  if (offset <= 0) return submission;
  const move = (position: number): number => Math.max(0, position - offset);
  return {
    ...submission,
    skillPlacements: submission.skillPlacements.map((placement) => ({
      ...placement,
      insertAt: move(placement.insertAt),
    })),
    attachments: submission.attachments.map((attachment) => ({
      ...attachment,
      ...(attachment.insertAt !== undefined ? { insertAt: move(attachment.insertAt) } : {}),
    })),
  };
}
