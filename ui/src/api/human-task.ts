import * as v from "valibot";
import type { PromptAttachment } from "./agent-session";
import { ApiError, request } from "./client";
import { HOME_COLUMNS, type HomeColumn } from "./home";
import { TASK_HOLD_REASONS } from "./schemas";

const StatusIdSchema = v.picklist([1, 2, 3, 10, 11]);
const WritableStatusIdSchema = v.picklist([1, 3, 11]);
const StatusSchema = v.object({ id: StatusIdSchema, title: v.string() });
const AuthorSchema = v.object({
  id: v.string(),
  name: v.string(),
  avatarUrl: v.nullable(v.string()),
  role: v.picklist(["client", "talent", "bot"]),
});
const TimelineFileSchema = v.object({
  id: v.string(),
  name: v.string(),
  mime: v.string(),
  // Null when the Marketplace does not know the byte size.
  size: v.nullable(v.number()),
});
/**
 * A recording left on a comment. The Marketplace sends no thumbnail and no provider, and nulls the
 * URL and its expiry for a recording it does not host — which the chat draws as unavailable.
 */
const TimelineMediaSchema = v.object({
  id: v.string(),
  type: v.nullable(v.string()),
  playbackUrl: v.nullable(v.string()),
  expiresAt: v.nullable(v.string()),
});
const TimelineBase = {
  id: v.string(),
  author: AuthorSchema,
  contentHtml: v.string(),
  replyToId: v.nullable(v.string()),
  // On every kind, not just message: an update can be a reply too. Author and excerpt are both
  // null exactly when unavailable is true.
  replyTo: v.optional(
    v.object({
      messageId: v.string(),
      authorName: v.nullable(v.string()),
      excerpt: v.nullable(v.string()),
      unavailable: v.optional(v.boolean()),
    }),
  ),
  files: v.array(TimelineFileSchema),
  // On every kind, not just message: the Marketplace attaches recordings to any comment, so an
  // update can carry one too — the same reason replyTo lives here.
  media: v.optional(v.array(TimelineMediaSchema)),
  readAt: v.nullable(v.string()),
  createdAt: v.string(),
  // When the author last edited it (#5219); absent for a comment never edited.
  editedAt: v.optional(v.string()),
};

/**
 * The new chat fields are declared here and rendered nowhere yet, deliberately.
 *
 * `safeParse` strips what this schema does not name, so leaving them out does not defer the work —
 * it deletes the data, and every future rendering PR would carry a hidden prerequisite. The
 * AGENTS.md rule these were briefly removed under is about input surfaces and exported symbols: "an
 * option or context field no caller passes or reads is dead", proven by grepping for a production
 * importer. A response field carrying what the Marketplace sent is neither — nobody passes it, and
 * it has no importable name. The exported *functions* that had no caller were a real violation and
 * are gone; these declarations are the passthrough this task exists to deliver.
 */
const HumanTimelineItemSchema = v.variant("kind", [
  v.object({
    ...TimelineBase,
    kind: v.literal("message"),
    reactions: v.optional(
      v.array(
        v.object({
          // An emoji-mart shortcode (`:+1:`) to resolve before display, never a glyph to print.
          emojiShortcode: v.string(),
          count: v.number(),
          reactedBy: v.array(v.object({ id: v.string(), name: v.string() })),
          reactedByMe: v.boolean(),
        }),
      ),
    ),
  }),
  v.object({
    ...TimelineBase,
    kind: v.literal("update"),
    summary: v.string(),
    isExtra: v.boolean(),
    feedbackUrl: v.nullable(v.string()),
    // This company's vote on the update; absent from a Marketplace older than the vote.
    feedback: v.optional(v.nullable(v.picklist(["like", "dislike"]))),
  }),
  v.object({
    ...TimelineBase,
    kind: v.literal("status_change"),
    summary: v.string(),
    status: StatusSchema,
    previousStatus: v.nullable(StatusSchema),
    reason: v.nullable(v.string()),
  }),
  v.object({
    ...TimelineBase,
    kind: v.literal("event"),
    summary: v.string(),
    eventType: v.string(),
    actionUrl: v.nullable(v.string()),
    text: v.optional(v.string()),
    actor: v.optional(v.nullable(v.object({ id: v.string(), name: v.string(), avatarUrl: v.nullable(v.string()) }))),
    icon: v.optional(v.string()),
    details: v.optional(v.array(v.object({ label: v.string(), value: v.string() }))),
  }),
  v.object({ ...TimelineBase, kind: v.literal("deleted"), summary: v.string() }),
  v.object({ ...TimelineBase, kind: v.literal("unsupported"), summary: v.string() }),
]);

const TalentSchema = v.object({
  id: v.string(),
  name: v.string(),
  avatarUrl: v.nullable(v.string()),
  roleTitle: v.string(),
  /** The Marketplace's own label ("UI/UX talent"); absent until it sends one, then `roleTitle` shows. */
  displayTitle: v.optional(v.nullable(v.string())),
});
/** A `studio:` hash is a talent brief still being written: the Marketplace task doesn't exist yet. */
export function isDraftBriefHash(hash: string): boolean {
  return hash.startsWith("studio:");
}

/**
 * A draft the Marketplace has no task for yet: a `studio:` hash with no `remoteTaskId` from its brief.
 * Approval sets `remoteTaskId` before the page reloads the task, so a just-sent brief stops reading
 * as a draft at once. Its hold is Studio's own (#5019), so no Marketplace plan check applies to it.
 */
export function isUnsentDraftBrief(hash: string, remoteTaskId: string | null | undefined): boolean {
  return isDraftBriefHash(hash) && !remoteTaskId;
}

const HumanTaskSummarySchema = v.object({
  id: v.string(),
  hash: v.string(),
  title: v.string(),
  typeTitle: v.string(),
  status: StatusSchema,
  projectId: v.string(),
  projectName: v.string(),
  // The prototype fixture predates the frozen producer contract. Defaults keep
  // fixture-only proof renderable; the real client must require both fields.
  archive: v.optional(v.boolean(), false),
  descriptionHtml: v.optional(v.string(), ""),
  // The task's deadline as `YYYY-MM-DD`; absent from a Marketplace older than the edit.
  deadline: v.optional(v.nullable(v.string()), null),
  talent: v.nullable(TalentSchema),
  unreadCount: v.number(),
  lastActivityAt: v.string(),
  updatedAt: v.string(),
  /** A Studio brief waiting for a plan ("billing"); absent on a Marketplace task. */
  holdReason: v.optional(v.nullable(v.picklist(TASK_HOLD_REASONS)), null),
  /** The Studio brief's creator, who alone may start it; absent on a Marketplace task. */
  createdBy: v.optional(v.nullable(v.string()), null),
});
const ParticipantSchema = v.object({
  kind: v.picklist(["agent", "talent"]),
  id: v.string(),
  name: v.string(),
  avatarUrl: v.nullable(v.string()),
  state: v.string(),
});
const TalentPanelSchema = v.object({
  timezone: v.nullable(v.string()),
  workingHours: v.nullable(v.object({ start: v.string(), end: v.string() })),
  vacations: v.array(v.object({ from: v.string(), to: v.string() })),
  cover: v.nullable(
    v.object({ id: v.string(), name: v.string(), avatarUrl: v.nullable(v.string()), until: v.string() }),
  ),
  state: v.picklist(["matched", "matching", "none", "plan_blocked"]),
  links: v.object({ task: v.string() }),
});
/** The question kinds the Marketplace asks; the worker parses the type once and drops any other. */
export const HUMAN_QUESTION_TYPES = ["match_satisfaction", "day_off"] as const;
const PendingQuestionSchema = v.object({
  /** `match_satisfaction:12`: the id the answer route takes. */
  id: v.string(),
  type: v.picklist(HUMAN_QUESTION_TYPES),
  text: v.string(),
  talent: v.nullable(
    v.object({ id: v.string(), name: v.string(), avatarUrl: v.nullable(v.string()), roleTitle: v.string() }),
  ),
  choices: v.array(v.object({ value: v.string(), label: v.string() })),
  createdAt: v.string(),
});
const HumanTaskDetailSchema = v.object({
  /** Who reads (#4681): the client's team, or the task's primary talent reading as the talent. */
  viewerRole: v.optional(v.picklist(["client", "talent"]), "client"),
  /** For a talent viewer: the client's company, whom their composer addresses. */
  clientName: v.optional(v.nullable(v.string()), null),
  task: HumanTaskSummarySchema,
  talentPanel: v.nullable(TalentPanelSchema),
  participants: v.array(ParticipantSchema),
  trial: v.optional(
    v.nullable(
      v.object({
        plan: v.nullable(v.picklist(["graphic_pack", "all_in_one"])),
        updatesDelivered: v.number(),
        updatesTotal: v.number(),
        completed: v.boolean(),
        accountManager: v.nullable(v.object({ name: v.string(), bookingUrl: v.nullable(v.string()) })),
      }),
    ),
  ),
  // The Marketplace's open questions to the client; absent from a Marketplace older than the questions.
  pendingQuestions: v.optional(v.array(PendingQuestionSchema)),
  pinned: v.optional(
    v.array(
      v.object({
        messageId: v.string(),
        excerpt: v.string(),
        authorName: v.string(),
        pinnedBy: v.object({ id: v.string(), name: v.string() }),
        // Null when the Marketplace does not know when the pin was made.
        pinnedAt: v.nullable(v.string()),
      }),
    ),
  ),
});
const HumanTimelinePageSchema = v.object({
  items: v.array(HumanTimelineItemSchema),
  nextCursor: v.nullable(v.string()),
  viewerReadAt: v.nullable(v.string()),
});
const TaskFileSchema = v.object({
  id: v.string(),
  name: v.string(),
  mime: v.string(),
  size: v.nullable(v.number()),
  createdAt: v.string(),
  messageId: v.string(),
  author: AuthorSchema,
});
const HumanFilesSchema = v.object({
  items: v.array(TaskFileSchema),
  nextCursor: v.optional(v.nullable(v.string()), null),
});
const FileUrlSchema = v.object({ url: v.string(), expiresAt: v.string() });
// Both nullable, unlike a file URL: the Marketplace answers with nulls for a recording it does not host.
const MediaUrlSchema = v.object({ url: v.nullable(v.string()), expiresAt: v.nullable(v.string()) });
const MarkReadSchema = v.object({
  // Null until the viewer has a read record, which is every task's first open — the same
  // nullability `HumanTimelinePageSchema` already allows for this field.
  viewerReadAt: v.nullable(v.string()),
  changed: v.optional(v.boolean()),
  markedCount: v.optional(v.number()),
});
const HumanBriefMessageSchema = v.object({
  sessionId: v.string(),
  messageId: v.string(),
  queued: v.boolean(),
  /** Saved but not run: no briefing agent until the account has a plan and the task is started. */
  held: v.optional(v.literal("billing")),
});
const HumanBriefStateSchema = v.picklist([
  "needs_input",
  "briefing",
  "ready",
  "approved",
  "submitting",
  "matching",
  "matched",
  "on_hold",
  "failed",
]);
const HumanBriefCreateSchema = v.object({
  taskId: v.string(),
  sessionId: v.string(),
  state: HumanBriefStateSchema,
  reused: v.optional(v.boolean()),
});

const HumanBriefSchema = v.object({
  title: v.string(),
  description: v.string(),
  taskTypeId: v.nullable(v.string()),
  // Briefs settled before the titles were stored don't carry them.
  taskTypeTitle: v.optional(v.string()),
  answers: v.array(
    v.object({
      questionId: v.string(),
      questionTitle: v.optional(v.string()),
      value: v.union([v.string(), v.boolean(), v.array(v.string())]),
    }),
  ),
  links: v.array(v.string()),
  // `YYYY-MM-DD`. Briefs settled before deadlines and brands were asked for carry neither.
  deadline: v.nullish(v.string()),
  brandId: v.nullish(v.string()),
  brandName: v.optional(v.string()),
});
const HumanBriefResponseSchema = v.object({
  state: HumanBriefStateSchema,
  currentRevision: v.number(),
  approvedRevision: v.nullable(v.number()),
  // The files the last approval sent, so a Retry after a reload resends exactly those (#4959).
  // Absent from a worker that predates it, and then the card falls back to every sendable file.
  approvedAttachmentIds: v.optional(v.array(v.string())),
  brief: v.nullable(HumanBriefSchema),
  attachments: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      size: v.number(),
      contentType: v.string(),
      // Why a talent can't receive this file (over 25 MB, or a video type the talent side refuses),
      // in the client's words; null when it can be sent (#4959). Optional for a worker that predates it.
      sendRefusal: v.optional(v.nullable(v.string()), null),
    }),
  ),
  remoteTaskId: v.nullable(v.string()),
  matchingState: v.nullable(v.picklist(["matching", "matched", "on_hold"])),
  reasonCode: v.nullable(v.string()),
  // Who the client asked for on /new; null for Best match. Optional for a worker that predates it.
  assignee: v.nullish(v.object({ marketplaceUserId: v.string(), name: v.string() })),
  // The brief agent could not answer, so the customer finishes the brief in its form (#4707).
  formOffered: v.optional(v.boolean(), false),
  // Sent to matching with the first prompt (#4990): no review step; a failed send offers Retry.
  matchingFirst: v.optional(v.boolean(), false),
  // Why the first send failed and whether Retry can fix it (#5279); optional for a worker that predates it.
  sendError: v.nullish(v.object({ code: v.string(), message: v.string(), retryable: v.boolean() })),
  // What went out differently from what the client asked: files left out, a preferred talent dropped.
  sendNotice: v.nullish(v.string()),
  // Planner mode (#5162): the description the client confirmed before "Send to matching".
  plannerDescription: v.nullish(v.string()),
  // The type the client picked (#4973); optional for a worker that predates it.
  pinnedTaskTypeId: v.nullish(v.string()),
});

const BriefAnswerValueSchema = v.union([v.string(), v.boolean(), v.array(v.string())]);
const HumanBriefFormSchema = v.object({
  taskTypes: v.array(
    v.object({
      id: v.string(),
      slug: v.nullable(v.string()),
      title: v.string(),
      // `YYYY-MM-DD` days; null when the type accepts any calendar day.
      deadline: v.nullable(v.object({ earliest: v.string(), latest: v.string(), weekdaysOnly: v.boolean() })),
      questions: v.array(
        v.object({
          id: v.string(),
          title: v.string(),
          required: v.boolean(),
          answerType: v.string(),
          options: v.optional(v.array(v.string())),
        }),
      ),
    }),
  ),
  canSubmit: v.boolean(),
  reasonCode: v.nullable(v.string()),
  brands: v.array(v.object({ id: v.string(), name: v.string() })),
  defaults: v.object({
    title: v.string(),
    description: v.string(),
    taskTypeId: v.nullable(v.string()),
    answers: v.array(v.object({ questionId: v.string(), value: BriefAnswerValueSchema })),
    links: v.array(v.string()),
    deadline: v.nullable(v.string()),
    brandId: v.nullable(v.string()),
  }),
  // The defaults are the Marketplace's draft of the brief (#4708). Optional for a worker that predates it.
  drafted: v.optional(v.boolean(), false),
});

/**
 * One board column's answer from the Marketplace. Read with case conversion off, so the wire keys
 * (`on_hold`, `reason_code`) stay the board's own column ids; a refusal always carries both halves.
 */
const MoveOptionWireSchema = v.variant("allowed", [
  v.object({ allowed: v.literal(true), reason_code: v.nullable(v.string()) }),
  v.object({ allowed: v.literal(false), reason_code: v.string(), reason: v.string() }),
]);
const MoveOptionsWireSchema = v.record(
  v.string(),
  v.union([
    v.literal("not_found"),
    v.object({ on_hold: MoveOptionWireSchema, active: MoveOptionWireSchema, done: MoveOptionWireSchema }),
  ]),
);

/** A field of the finish form; `type` is the only value the dialog branches on. */
const FinishFieldWireSchema = v.object({
  key: v.string(),
  type: v.string(),
  label: v.string(),
  required: v.boolean(),
  nullable: v.boolean(),
  min: v.nullable(v.number()),
  max: v.nullable(v.number()),
  placeholder: v.nullable(v.string()),
  options: v.nullable(v.array(v.object({ value: v.union([v.boolean(), v.string(), v.number()]), label: v.string() }))),
  inverted: v.boolean(),
  available: v.boolean(),
  unavailable_reason: v.nullable(v.string()),
});
/**
 * The finish screen, read with case conversion off: the field keys it names (`communication_stars`)
 * are sent back as they are, so the whole payload stays in the Marketplace's own spelling.
 */
const FinishFormWireSchema = v.object({
  can_finish: v.boolean(),
  reason_code: v.nullable(v.string()),
  reason: v.nullable(v.string()),
  title: v.string(),
  description: v.string(),
  talents: v.array(v.object({ id: v.string(), name: v.string(), avatar_url: v.nullable(v.string()) })),
  // Parsed field by field below: one field the dialog cannot read must not hide the whole form.
  form: v.array(v.unknown()),
  next_tasks: v.array(v.object({ hash: v.string(), title: v.string(), active: MoveOptionWireSchema })),
});

/** Where a Marketplace task may go on the board, decided by the Marketplace; `reason` is its own words. */
export type HumanMoveOption =
  | { allowed: true; reasonCode: string | null }
  | { allowed: false; reasonCode: string; reason: string };
export type HumanMoveOptions = Record<HomeColumn, HumanMoveOption>;

/** One field of the Marketplace's finish form, rendered as it describes itself. */
export interface HumanFinishField {
  key: string;
  type: string;
  label: string;
  required: boolean;
  nullable: boolean;
  min: number | null;
  max: number | null;
  placeholder: string | null;
  options: { value: boolean | string | number; label: string }[] | null;
  inverted: boolean;
  available: boolean;
  unavailableReason: string | null;
}
export interface HumanFinishTalent {
  /** The `designer_id` a rating row carries back. */
  id: string;
  name: string;
  avatarUrl: string | null;
}
/** The finish screen as the Marketplace defines it: copy, talents to rate, fields, and the next tasks. */
export interface HumanFinishForm {
  canFinish: boolean;
  reason: string | null;
  title: string;
  description: string;
  talents: HumanFinishTalent[];
  fields: HumanFinishField[];
  nextTasks: { hash: string; title: string; active: HumanMoveOption }[];
}

/** The Marketplace's refusal of a drop on Done: the task has to go through the finish flow instead. */
export const FINISH_FLOW_REQUIRED = "finish_flow_required";
/** A finish refused because the task is already Done, e.g. a retry of one that landed. */
export const TASK_ALREADY_DONE = "task_already_done";
/** The column a task is already in, which the menu leaves out and the landing slot refuses. */
export const ALREADY_THERE = "already_there";
/** A Talent brief create refused because the picked talent is no longer one of the client's past talents. */
export const ASSIGNEE_NOT_PREFERRED = "assignee_not_preferred";

export type MarketplaceWritableStatusId = v.InferOutput<typeof WritableStatusIdSchema>;
export type TimelineFile = v.InferOutput<typeof TimelineFileSchema>;
export type TimelineMedia = v.InferOutput<typeof TimelineMediaSchema>;
export type MediaUrlResult = v.InferOutput<typeof MediaUrlSchema>;
export type HumanTimelineItem = v.InferOutput<typeof HumanTimelineItemSchema>;
export type HumanBriefState = v.InferOutput<typeof HumanBriefStateSchema>;
export type HumanBrief = v.InferOutput<typeof HumanBriefSchema>;
export type HumanBriefResponse = v.InferOutput<typeof HumanBriefResponseSchema>;
export type HumanBriefForm = v.InferOutput<typeof HumanBriefFormSchema>;
export type HumanBriefFormTaskType = HumanBriefForm["taskTypes"][number];
export type HumanBriefAnswerValue = v.InferOutput<typeof BriefAnswerValueSchema>;
/** What the brief form sends: the brief's own fields, as the agent would have written them. */
export type HumanBriefFormInput = {
  title: string;
  description: string;
  taskTypeId: string;
  answers: Array<{ questionId: string; value: HumanBriefAnswerValue }>;
  links: string[];
  deadline: string;
  brandId: string | null;
};
export type HumanTaskSummary = v.InferOutput<typeof HumanTaskSummarySchema>;
export type HumanTaskDetail = v.InferOutput<typeof HumanTaskDetailSchema>;
export type HumanPendingQuestion = v.InferOutput<typeof PendingQuestionSchema>;
export type TalentPanel = v.InferOutput<typeof TalentPanelSchema>;
export type TaskFile = v.InferOutput<typeof TaskFileSchema>;
type FileUrlResult = v.InferOutput<typeof FileUrlSchema>;

const taskPath = (taskId: string, suffix: string) => `/tasks/${encodeURIComponent(taskId)}/${suffix}`;

export const getHumanTask = (taskId: string) =>
  request<HumanTaskDetail>(taskPath(taskId, "human-task"), { schema: HumanTaskDetailSchema });
export const getHumanTimeline = (taskId: string, cursor?: string | null) =>
  request<v.InferOutput<typeof HumanTimelinePageSchema>>(
    `${taskPath(taskId, "human-timeline")}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    { schema: HumanTimelinePageSchema },
  );
export const getHumanFiles = (taskId: string) =>
  request<v.InferOutput<typeof HumanFilesSchema>>(taskPath(taskId, "human-files"), { schema: HumanFilesSchema });
export const getHumanFileUrl = (taskId: string, fileId: string) =>
  request<FileUrlResult>(taskPath(taskId, `files/${encodeURIComponent(fileId)}/url`), { schema: FileUrlSchema });
/** "Download all": a short-lived link to one ZIP of the task's files, served by the Marketplace. */
export const getHumanFilesArchiveUrl = (taskId: string) =>
  request<FileUrlResult>(taskPath(taskId, "files/archive-url"), { schema: FileUrlSchema });
export const getHumanMediaUrl = (taskId: string, mediaId: string) =>
  request<MediaUrlResult>(taskPath(taskId, `media/${encodeURIComponent(mediaId)}/url`), { schema: MediaUrlSchema });
/** The slowest upload a file message waits for before giving up: 64 KB/s, plus the server's own two minutes. */
const HUMAN_FILE_MESSAGE_MIN_BYTES_PER_SECOND = 64 * 1024;
const HUMAN_FILE_MESSAGE_BASE_TIMEOUT_MS = 120_000;

/**
 * A message with files goes as one multipart request: a `payload` JSON field and one `files` part
 * per file, in the order the customer attached them. It is not retried here: the send queue
 * (`useHumanSend`) resends with the same idempotency key, and a quick retry would upload every
 * byte again for nothing. A message without files is the JSON it always was.
 */
export const sendHumanMessage = (
  taskId: string,
  input: { text: string; replyToId?: string | null; files?: readonly File[]; mentions?: readonly string[] },
  idempotencyKey: string,
  /** The files' upload, as bytes sent of bytes total; a message without files has none to report. */
  onUploadProgress?: (loaded: number, total: number) => void,
) => {
  const files = input.files ?? [];
  if (files.length === 0) {
    return request<HumanTimelineItem>(taskPath(taskId, "human-message"), {
      method: "POST",
      body: {
        text: input.text,
        replyToId: input.replyToId,
        // Only when someone is named, so a plain message is the body it always was.
        ...(input.mentions?.length ? { mentions: input.mentions } : {}),
      },
      headers: { "Idempotency-Key": idempotencyKey },
      schema: HumanTimelineItemSchema,
    });
  }
  const form = new FormData();
  form.set(
    "payload",
    JSON.stringify({
      text: input.text,
      reply_to_id: input.replyToId ?? null,
      ...(input.mentions?.length ? { mentions: input.mentions } : {}),
    }),
  );
  for (const file of files) form.append("files", file, file.name);
  const bytes = files.reduce((total, file) => total + file.size, 0);
  return request<HumanTimelineItem>(taskPath(taskId, "human-message"), {
    method: "POST",
    body: form,
    headers: { "Idempotency-Key": idempotencyKey },
    schema: HumanTimelineItemSchema,
    retry: false,
    timeout: HUMAN_FILE_MESSAGE_BASE_TIMEOUT_MS + Math.ceil((bytes / HUMAN_FILE_MESSAGE_MIN_BYTES_PER_SECOND) * 1000),
    ...(onUploadProgress ? { onUploadProgress } : {}),
  });
};
const QuestionAnswerSchema = v.object({
  id: v.string(),
  type: v.picklist(HUMAN_QUESTION_TYPES),
  answer: v.string(),
  pendingQuestions: v.array(PendingQuestionSchema),
});
/** Answers one of the task's open Marketplace questions as the client; a refusal is a 422 with the sentence. */
export const answerHumanQuestion = (taskId: string, questionId: string, answer: string) =>
  request<v.InferOutput<typeof QuestionAnswerSchema>>(
    taskPath(taskId, `human-question/${encodeURIComponent(questionId)}/answer`),
    // Not retried: the Marketplace refuses a repeat by state, and a second try would read as that refusal.
    { method: "POST", body: { answer }, retry: false, schema: QuestionAnswerSchema },
  );
/** A client's answer to a talent update: "Looks good" is a like, "Request changes" a dislike. */
export type HumanUpdateFeedbackValue = "like" | "dislike";
const UpdateFeedbackAnswerSchema = v.object({
  updateId: v.string(),
  value: v.picklist(["like", "dislike"]),
  changed: v.boolean(),
});
/** Records the vote as the signed-in client; voting again changes it. Answers what was stored. */
export const sendHumanUpdateFeedback = (taskId: string, updateId: string, value: HumanUpdateFeedbackValue) =>
  request<v.InferOutput<typeof UpdateFeedbackAnswerSchema>>(
    taskPath(taskId, `human-update-feedback/${encodeURIComponent(updateId)}`),
    { method: "POST", body: { value }, retry: false, schema: UpdateFeedbackAnswerSchema },
  );
/** Replaces the text of the viewer's own last message (#5219); answers the message as it now reads. */
export const editHumanMessage = (taskId: string, messageId: string, text: string) =>
  request<HumanTimelineItem>(taskPath(taskId, `human-message/${encodeURIComponent(messageId)}`), {
    method: "PATCH",
    body: { text },
    schema: HumanTimelineItemSchema,
  });
/** Deletes the viewer's own plain message; answers the item as it now reads (a `deleted` one). */
export const deleteHumanMessage = (taskId: string, messageId: string) =>
  request<HumanTimelineItem>(taskPath(taskId, `human-message/${encodeURIComponent(messageId)}`), {
    method: "DELETE",
    retry: false,
    schema: HumanTimelineItemSchema,
  });
const PinResultSchema = v.object({
  messageId: v.string(),
  pinned: v.boolean(),
  changed: v.boolean(),
  pinnedMessages: HumanTaskDetailSchema.entries.pinned,
});
/** Pins or unpins a message for everyone on the task; answers the pins as they now stand. */
export const setHumanMessagePinned = (taskId: string, messageId: string, pinned: boolean) =>
  request<v.InferOutput<typeof PinResultSchema>>(
    taskPath(taskId, `human-message/${encodeURIComponent(messageId)}/pin`),
    { method: pinned ? "PUT" : "DELETE", retry: false, schema: PinResultSchema },
  );
export const updateHumanStatus = (taskId: string, statusId: MarketplaceWritableStatusId) =>
  request<HumanTaskSummary>(taskPath(taskId, "human-status"), {
    method: "PUT",
    body: { statusId },
    schema: HumanTaskSummarySchema,
  });
/** One batch for the whole board. An id the viewer may not move (or that is gone) maps to `null`. */
export async function getHumanMoveOptions(taskIds: string[]): Promise<Record<string, HumanMoveOptions | null>> {
  const rows = await request<v.InferOutput<typeof MoveOptionsWireSchema>>("/marketplace/human-tasks/move-options", {
    method: "POST",
    body: { task_ids: taskIds },
    skipCaseConversion: true,
    retry: false,
    schema: MoveOptionsWireSchema,
  });
  const result: Record<string, HumanMoveOptions | null> = {};
  for (const [taskId, row] of Object.entries(rows)) {
    if (row === "not_found") {
      result[taskId] = null;
      continue;
    }
    const options = {} as HumanMoveOptions;
    for (const column of HOME_COLUMNS) options[column] = moveOption(row[column]);
    result[taskId] = options;
  }
  return result;
}
function moveOption(option: v.InferOutput<typeof MoveOptionWireSchema>): HumanMoveOption {
  return option.allowed
    ? { allowed: true, reasonCode: option.reason_code }
    : { allowed: false, reasonCode: option.reason_code, reason: option.reason };
}
export const moveHumanTask = (taskId: string, column: HomeColumn) =>
  request<HumanTaskSummary>(taskPath(taskId, "human-move"), {
    method: "POST",
    body: { column },
    // A refused or failed move snaps the card back at once; a retry would hold it in the wrong column.
    retry: false,
    schema: HumanTaskSummarySchema,
  });
export async function getHumanFinishForm(taskId: string): Promise<HumanFinishForm> {
  const form = await request<v.InferOutput<typeof FinishFormWireSchema>>(taskPath(taskId, "human-finish"), {
    skipCaseConversion: true,
    schema: FinishFormWireSchema,
  });
  return {
    canFinish: form.can_finish,
    reason: form.reason,
    title: form.title,
    description: form.description,
    talents: form.talents.map((talent) => ({ id: talent.id, name: talent.name, avatarUrl: talent.avatar_url })),
    fields: form.form.flatMap((raw) => {
      const parsed = v.safeParse(FinishFieldWireSchema, raw);
      if (!parsed.success) return [];
      const { unavailable_reason, ...field } = parsed.output;
      return [{ ...field, unavailableReason: unavailable_reason }];
    }),
    nextTasks: form.next_tasks.map((task) => ({ hash: task.hash, title: task.title, active: moveOption(task.active) })),
  };
}
/** Saves the ratings and marks the task Done in one call. No rows is a valid finish (skipped rating). */
export const finishHumanTask = (taskId: string, items: Record<string, unknown>[]) =>
  request<HumanTaskSummary>(taskPath(taskId, "human-finish"), {
    method: "POST",
    // The row keys are the form's own snake_case keys, which the body's camel→snake pass leaves as they are.
    body: { items },
    // No idempotency key upstream: a retried finish that already landed answers `task_already_done`.
    retry: false,
    schema: HumanTaskSummarySchema,
  });
/** Archives where the task lives: Studio, the Marketplace, or both. Idempotent. */
export const archiveHumanTask = (taskId: string) =>
  request<void>(taskPath(taskId, "human-archive"), { method: "POST" });
export const unarchiveHumanTask = (taskId: string) =>
  request<void>(taskPath(taskId, "human-archive"), { method: "DELETE" });
export const markHumanTaskRead = (taskId: string) =>
  request<v.InferOutput<typeof MarkReadSchema>>(taskPath(taskId, "human-mark-read"), {
    method: "POST",
    schema: MarkReadSchema,
  });

/**
 * `taskTypeId` pins the brief to the task type the client picked and `preferredTalentId` addresses it
 * to one of their past talents; null sends neither (the briefing agent picks the type, Best match).
 */
export const createHumanBrief = (
  projectId: string,
  idempotencyKey: string,
  taskTypeId: string | null,
  preferredTalentId: string | null,
  workItemId?: string,
  /** Planner mode (#5162): the description the client confirmed; the brief then runs no brief agent. */
  plannerDescription?: string,
) =>
  request<v.InferOutput<typeof HumanBriefCreateSchema>>("/marketplace/human-tasks", {
    method: "POST",
    body: {
      projectId,
      ...(taskTypeId ? { taskTypeId } : {}),
      ...(preferredTalentId ? { preferredTalentId } : {}),
      ...(workItemId ? { workItemId } : {}),
      ...(plannerDescription ? { plannerDescription } : {}),
      // This bundle shows a failed first send's Retry, so it can run matching at the first prompt (#4990).
      supportsMatchingFirst: true,
    },
    headers: { "Idempotency-Key": idempotencyKey },
    schema: HumanBriefCreateSchema,
  });

export const sendHumanBriefMessage = (
  taskId: string,
  content: string,
  attachments: PromptAttachment[],
  idempotencyKey: string,
) =>
  request<v.InferOutput<typeof HumanBriefMessageSchema>>("/marketplace/human-tasks/message", {
    method: "POST",
    body: { taskId, content, attachments },
    headers: { "Idempotency-Key": idempotencyKey },
    schema: HumanBriefMessageSchema,
    // The first message awaits the whole send to the Marketplace: same budget as Approve/Retry, and a
    // timeout is never replayed because the send may still be running.
    retry: false,
    timeout: HUMAN_SEND_TIMEOUT_MS,
  });

export const getHumanBrief = (taskId: string) =>
  request<HumanBriefResponse>(`/marketplace/human-tasks/${encodeURIComponent(taskId)}/brief`, {
    schema: HumanBriefResponseSchema,
  });

export const getHumanBriefForm = (taskId: string) =>
  request<HumanBriefForm>(`/marketplace/human-tasks/${encodeURIComponent(taskId)}/form`, {
    schema: HumanBriefFormSchema,
  });

/**
 * Writes the customer's form as the brief's `ready` revision; answers the brief the review card reads.
 * Never retried: a write whose answer was lost would come back as "form not open", so the dialog
 * reads the brief again on any failure instead (`brief-form-dialog.tsx`).
 */
export const submitHumanBriefForm = (taskId: string, input: HumanBriefFormInput) =>
  request<HumanBriefResponse>(`/marketplace/human-tasks/${encodeURIComponent(taskId)}/form`, {
    method: "POST",
    body: input,
    retry: false,
    schema: HumanBriefResponseSchema,
  });

const TaskTypeInferenceSchema = v.object({
  // The Admin switch: false keeps today's flow, with no task type field.
  enabled: v.boolean(),
  taskTypeId: v.nullable(v.string()),
  source: v.nullable(v.picklist(["pinned", "inferred", "default"])),
});
export type TaskTypeInference = v.InferOutput<typeof TaskTypeInferenceSchema>;

/** The task type the Human composer pre-fills (#4990); the worker answers within about 3 s, with a type when it can. */
export const inferHumanTaskType = (input: { prompt: string; pinnedTaskTypeId: string | null }) =>
  request<TaskTypeInference>("/marketplace/human-tasks/infer-type", {
    method: "POST",
    body: { prompt: input.prompt, ...(input.pinnedTaskTypeId ? { pinnedTaskTypeId: input.pinnedTaskTypeId } : {}) },
    retry: false,
    schema: TaskTypeInferenceSchema,
  });

/**
 * How long the client waits for a send to the Marketplace: longer than the worker's worst case (a 90 s
 * create with files) and under the edge proxy's ~100 s, so a slow upload never reads as a failure.
 */
const HUMAN_SEND_TIMEOUT_MS = 95_000;

/** "Couldn't send to matching · Retry" (#4990): the same task, under the same key, so never a duplicate. */
export const retryHumanTaskSend = (taskId: string) =>
  request<HumanBriefResponse>(`/marketplace/human-tasks/${encodeURIComponent(taskId)}/send`, {
    method: "POST",
    retry: false,
    timeout: HUMAN_SEND_TIMEOUT_MS,
    schema: HumanBriefResponseSchema,
  });

export const approveHumanBrief = (taskId: string, input: { revision: number; attachmentIds: string[] }) =>
  request<HumanBriefResponse>(`/marketplace/human-tasks/${encodeURIComponent(taskId)}/approve`, {
    method: "POST",
    body: input,
    schema: HumanBriefResponseSchema,
    // The first attempt claims the brief and records a failed send; repeating it silently sends the
    // brief to the Marketplace again, three more times per click. The client's Retry is the retry (#4959).
    // A timeout is not retried either: the send may still be running.
    retry: false,
    timeout: HUMAN_SEND_TIMEOUT_MS,
  });

/** Shared lines for a busy or unreachable service; the customer never sees which system answered. */
export const HUMAN_ACTION_ERROR_COPY = {
  busy: "We're a little busy right now. Try again in a few seconds.",
  unreachable: "This is taking longer than usual. Try again in a moment.",
} as const;

/**
 * What to tell someone whose Marketplace action failed, for the status strip and the composer
 * alike. The customer never sees the word "Marketplace": to them this is one product, so the
 * lines speak about the service, not about which system behind it answered. `null` means we
 * have nothing truthful to add and the caller keeps its own line. A 422 carries the
 * Marketplace's own sentence and it is shown unchanged. Only a 429 with the Marketplace's error
 * code means its rate limiter refused the call; other 429s can come from Studio. A 502 means the
 * Marketplace is not answering, and a 504 that it did not answer in time.
 */
export function humanStatusErrorReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 429) {
    const code = error.body && typeof error.body === "object" && "code" in error.body ? error.body.code : null;
    return code === "MARKETPLACE_BUSY"
      ? HUMAN_ACTION_ERROR_COPY.busy
      : "Too many requests. Try again in a few seconds.";
  }
  if (error.status === 502 || error.status === 504) return HUMAN_ACTION_ERROR_COPY.unreachable;
  if (error.status !== 422 || !error.body || typeof error.body !== "object") return null;
  const reason = "reason" in error.body ? error.body.reason : null;
  return typeof reason === "string" && reason.trim() ? reason : null;
}

/**
 * The Marketplace's code for a refused status change (`reason_code` on the worker's 422, e.g.
 * `plan_task_type` or `no_slot`), or null for any other failure. The body is the raw wire payload.
 */
export function humanStatusRefusalCode(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 422 || !error.body || typeof error.body !== "object")
    return null;
  const code = "reason_code" in error.body ? error.body.reason_code : null;
  return typeof code === "string" && code.trim() ? code : null;
}

/**
 * The worker's refusal of every Talent task action in an impersonated session
 * (`IMPERSONATION_REFUSAL`, worker-engine/src/marketplace/human-task-request.ts), answered as a
 * 403 whose `message` is this sentence. Support is meant to be refused; the person must not read
 * it as a broken upload.
 */
export const HUMAN_IMPERSONATION_REFUSAL = "These actions are unavailable while impersonating a user";

/** Whether a failed Talent task call is the worker's impersonation refusal above, not a real failure. */
export function isHumanImpersonationRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 403) return false;
  const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : {};
  return body.message === HUMAN_IMPERSONATION_REFUSAL;
}

/** What a download says when support, signed in as the customer, presses it: a retry can never work. */
export const HUMAN_DOWNLOAD_IMPERSONATING_COPY = "Downloads are off while you are signed in as this customer.";

/** Why a Talent task chat message did not go out, beyond the lines every Talent action shares. */
export const HUMAN_SEND_ERROR_COPY = {
  impersonating: "Sending is off while you are signed in as this customer.",
  tooLarge: "These files are too large to send together. Files in one message can add up to 95 MB.",
  connection: "The connection dropped before this was sent. Check it, then retry.",
  /** While the queue keeps trying on its own after a send that got no answer. */
  connectionWaiting: "The connection dropped or is too slow right now.",
  noAccess: "You can't send messages in this task.",
  gone: "This task is no longer available.",
} as const;

/**
 * What a failed send tells the customer under their message: the reason every Talent action
 * shares (`humanStatusErrorReason`, which carries the Marketplace's own sentence for a refusal such
 * as On hold), else the send's own. A failure with no answer at all is the connection. `null` only
 * for an answer we cannot explain, which keeps the plain "Not sent yet."
 */
export function humanSendErrorReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return HUMAN_SEND_ERROR_COPY.connection;
  const shared = humanStatusErrorReason(error);
  if (shared) return shared;
  if (error.status === 403) {
    return isHumanImpersonationRefusal(error) ? HUMAN_SEND_ERROR_COPY.impersonating : HUMAN_SEND_ERROR_COPY.noAccess;
  }
  // The session check in `request()` already put the words to show on the error.
  if (error.status === 401) return error.message;
  if (error.status === 404) return HUMAN_SEND_ERROR_COPY.gone;
  // Studio's own edge refuses a body over its limit before the API reads it, with an HTML page.
  if (error.status === 413) return HUMAN_SEND_ERROR_COPY.tooLarge;
  return null;
}

/**
 * Why a message is waiting to be resent, when it is worth saying: a send that got no answer at
 * all. A busy or unreachable service keeps the calm waiting line on its own.
 */
export function humanSendWaitingReason(error: unknown): string | null {
  return error instanceof ApiError ? null : HUMAN_SEND_ERROR_COPY.connectionWaiting;
}

/**
 * The Marketplace's refusal of a move or a finish, as it sent it: `reasonCode` picks how the UI
 * shows it, `reason` is the sentence the customer reads. Error bodies are not case-converted, so the wire
 * spelling is read here and nowhere else. `null` for anything that is not such a refusal.
 */
export function humanMoveRefusal(error: unknown): { reasonCode: string; reason: string } | null {
  if (!(error instanceof ApiError) || error.status !== 422 || !error.body || typeof error.body !== "object")
    return null;
  const body = error.body as Record<string, unknown>;
  return typeof body.reason_code === "string" && typeof body.reason === "string" && body.reason.trim()
    ? { reasonCode: body.reason_code, reason: body.reason }
    : null;
}
