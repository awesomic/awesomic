import { WorkerError } from "@/shared/errors.ts";
import type { MarketplaceBriefDraft, MarketplaceBriefDraftRequest } from "./brief-draft-client.ts";
import type { MarketplacePinResult } from "./message-actions-client.ts";
import type { MarketplaceReactionToggle } from "./reaction-client.ts";
import type { ReferralDashboard, ReferralInvitationRow } from "./referrals.ts";
import type { MarketplaceQuestionAnswer, SystemQuestionAnswerInput } from "./system-question.ts";
import type { HumanTaskEditInput, MarketplaceDeadlineConstraints } from "./task-edit.ts";
import type {
  FileUrlResult,
  HomeColumn,
  HumanFilesPage,
  HumanTaskDetail,
  HumanTaskFinishForm,
  HumanTaskSummary,
  HumanTimelineItem,
  HumanTimelinePage,
  MarketplaceBrand,
  MarketplaceCall,
  MarketplaceCallSlots,
  MarketplaceGift,
  MarketplaceHumanTaskCreateResult,
  MarketplaceIdentity,
  MarketplaceMoveOptionsResult,
  MarketplacePreferredTalents,
  MarketplaceProject,
  MarketplaceRefusalCode,
  MarketplaceRematchForm,
  MarketplaceTaskType,
  MarketplaceTaskTypeCatalog,
  MarketplaceUpdateFeedback,
  MarketplaceWritableStatusId,
  MediaUrlResult,
  RematchRequestInput,
  UpdateFeedbackInput,
} from "./types.ts";

export interface MarketplaceActor {
  id: string;
  name: string;
  avatar_url: string | null;
}

/**
 * One file sent to the Marketplace as a multipart part: the metadata it checks the bytes against,
 * and the bytes. The same shape for a brief (`POST /tasks`) and a chat message.
 */
export interface MarketplaceAttachmentUpload {
  client_attachment_id: string;
  name: string;
  content_type: string;
  size: number;
  sha256: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface SendHumanMessageInput {
  /** Null only for a message that is files alone. */
  text: string | null;
  reply_to_id: string | null;
  /**
   * Marketplace user ids the sender named with `@`, already checked against the team and the task's
   * talent. Absent when nobody is named, so the body is exactly what it was before mentions. PROPOSED
   * field: the epic's contract has no `mentions` on the message route yet.
   */
  mentions?: string[];
  idempotency_key: string;
  /** New files for the message; none sends the JSON body exactly as before files existed. */
  attachments: MarketplaceAttachmentUpload[];
}

export interface CreateMarketplaceHumanTaskInput {
  project_id: string;
  title: string;
  description: string;
  task_type_id: string;
  answers: Array<{ question_id: string; value: string | boolean | string[] }>;
  /**
   * Only the first-prompt send (#4990) sets it: the task goes to matching before the brief exists, so
   * the Marketplace accepts it without the type's required answers (Marketplace PR 6440).
   * Absent, not false, everywhere else: the Marketplace hashes the payload as sent under the
   * idempotency key, so a reviewed brief's Retry stays byte-identical.
   */
  answers_pending?: true;
  links: string[];
  /** `YYYY-MM-DD`, or null when the brief has none (briefs stored before deadlines were asked for). */
  deadline: string | null;
  /** One of the company's saved brands, or null. */
  brand_id: string | null;
  /**
   * One of the company's past talents, as the JSON integer the Marketplace API takes; absent for
   * Best match. Absent, not null: the Marketplace hashes the whole payload under the idempotency key,
   * so a Best-match Retry of a send made before this field existed must stay byte-identical. The
   * Marketplace drops a talent outside the company's list and matches automatically.
   */
  preferred_talent_id?: number;
  studio_task_id: string;
  approved_revision: number;
  attachments: MarketplaceAttachmentUpload[];
  /**
   * The Marketplace company of the brief's connection. The Marketplace refuses the task (422 `actor`)
   * when its acting user has left that company, instead of creating it in the company they joined.
   * Set by each seat at send time, never recorded with the send.
   */
  expected_company_id?: string;
}

/** `POST /accounts`: a Marketplace account for a Studio user the Marketplace does not know yet. */
export interface CreateMarketplaceAccountInput {
  studio_user_id: string;
  email: string;
  name: string;
  /** The company of the team's connection, for a teammate; absent for a team owner's new company. */
  company_id?: string;
}

export interface MarketplaceCreatedAccount {
  user_id: string;
  company_id: string;
  /** False when the Marketplace returned an account that already existed for this email. */
  created: boolean;
}

/**
 * `POST /marketing/visitors/link` (AWE-217): "this website visitor became this Studio account".
 * Studio sends each pair it records in `user_marketing_visitors` at least once; the receiver dedupes
 * on (studio_user_id, visitor_uuid), which the call also carries as its `Idempotency-Key`.
 */
export interface MarketingVisitorLinkInput {
  studio_user_id: string;
  visitor_uuid: string;
  /** When Studio recorded the pair (ISO 8601). */
  linked_at: string;
  /** When the Studio account was created (ISO 8601): "source at signup" for an account with no Marketplace user. */
  studio_created_at: string;
}

/**
 * The Marketplace's answer to a link, read from the status alone:
 *   linked        any 2xx
 *   route_missing 404 or 405: maybe the route is not deployed yet (`marketingVisitorLinker` reads it so
 *                 only until the route has answered a 2xx)
 *   failed        any other status, or no answer (`status` null); worth retrying later
 */
export type MarketingVisitorLinkOutcome =
  | { result: "linked" }
  | { result: "route_missing"; status: 404 | 405 }
  | { result: "failed"; status: number | null };

/** What a call's transport saw, for timing only: the rate-limit retry's wait and the upstream `Server-Timing`. */
export interface MarketplaceCallObservation {
  rateLimitWaitMs: number;
  serverTiming: string | null;
}

/** What the board shows: every open task and the top `doneLimit` Done tasks in board rank, never archived. */
export interface MarketplaceBoardSlice {
  doneLimit: number;
  /** Leave the open tasks out: a Done page needs only Done. */
  onlyDone?: boolean;
}

/** `doneTotal` is null when the Marketplace answered with its full list (it predates the board read). */
export interface MarketplaceBoardTasks {
  tasks: HumanTaskSummary[];
  doneTotal: number | null;
}

export interface MarketplaceObserveOptions {
  observe?: (observed: MarketplaceCallObservation) => void;
}

export interface MarketplaceProvider {
  listTaskTypes?(): Promise<MarketplaceTaskType[]>;
  listTaskTypeCatalog?(): Promise<MarketplaceTaskTypeCatalog>;
  /** The acting customer's company brands; empty when it has none. */
  listBrands?(): Promise<MarketplaceBrand[]>;
  /**
   * The Marketplace's own AI drafts a Talent brief from the customer's messages (#4708); null when it
   * answers `draft_unavailable`. Optional: the fixture provider lacks it.
   */
  draftBrief?(input: MarketplaceBriefDraftRequest): Promise<MarketplaceBriefDraft | null>;
  /**
   * The acting customer's company's past talents, most requested first; empty for a 1-to-1 company.
   * With a task type, only the ones who do it, plus the recommended talents and the pool (#5163).
   */
  listPreferredTalents?(taskTypeId?: string | null): Promise<MarketplacePreferredTalents>;
  createHumanTask?(
    input: CreateMarketplaceHumanTaskInput,
    idempotencyKey: string,
    /** `budgetMs`: the time left of a send that already spent some, so a resend cannot outlast it. */
    options?: { budgetMs?: number },
  ): Promise<MarketplaceHumanTaskCreateResult>;
  getReferrals?(): Promise<ReferralDashboard>;
  createReferralInvitation?(name: string, email: string): Promise<ReferralInvitationRow>;
  trackReferralEvent?(eventType: string): Promise<void>;
  lookupIdentity(email: string): Promise<MarketplaceIdentity | null>;
  /** Null when the Marketplace refuses the email (409). Optional: the fixture provider lacks it. */
  createAccount?(input: CreateMarketplaceAccountInput): Promise<MarketplaceCreatedAccount | null>;
  /** Every Marketplace answer, or none, is an outcome, never a rejection. Optional: the fixture provider lacks it. */
  linkMarketingVisitor?(input: MarketingVisitorLinkInput): Promise<MarketingVisitorLinkOutcome>;
  listProjects(): Promise<MarketplaceProject[]>;
  subscribe(): Promise<void>;
  listTasks(options?: MarketplaceObserveOptions): Promise<HumanTaskSummary[]>;
  listBoardTasks(slice: MarketplaceBoardSlice, options?: MarketplaceObserveOptions): Promise<MarketplaceBoardTasks>;
  getTask(taskId: string): Promise<HumanTaskDetail>;
  getTimelineItem(taskId: string, itemId: string): Promise<HumanTimelineItem>;
  listTimeline(taskId: string, cursor?: string | null): Promise<HumanTimelinePage>;
  listFiles(taskId: string, cursor?: string | null): Promise<HumanFilesPage>;
  sendMessage(taskId: string, input: SendHumanMessageInput, actor: MarketplaceActor): Promise<HumanTimelineItem>;
  setStatus(taskId: string, statusId: MarketplaceWritableStatusId, actor: MarketplaceActor): Promise<HumanTaskSummary>;
  /**
   * `PATCH /tasks/{hash}/messages/{id}` `{ text }`, acting as the viewer: the Marketplace replaces the
   * text of the viewer's own last message and answers the item as it now reads (#5219). Optional like
   * rename: the fixture provider lacks it.
   */
  editMessage?(taskId: string, messageId: string, text: string): Promise<HumanTimelineItem>;
  /**
   * Archive/unarchive on the Marketplace; idempotent upstream. Optional like move/finish: a provider
   * without them answers like an unreachable Marketplace.
   */
  archive?(taskId: string): Promise<void>;
  unarchive?(taskId: string): Promise<void>;
  /**
   * `PATCH /tasks/{hash}` `{ title }`, acting as the viewer: the Marketplace saves the title and
   * answers the task as it now reads. Optional like move/finish: the fixture provider lacks it.
   */
  renameTask?(taskId: string, title: string): Promise<HumanTaskSummary>;
  /** Changes the brief and/or the deadline of an active task, as any member of the client's team. */
  editTask?(taskId: string, input: HumanTaskEditInput): Promise<HumanTaskSummary>;
  getDeadlineConstraints?(taskId: string): Promise<MarketplaceDeadlineConstraints>;
  /** `viewer_read_at` is null until the viewer has a read record, as `HumanTimelinePage` already allows. */
  markRead(taskId: string): Promise<{ viewer_read_at: string | null; changed?: boolean; marked_count?: number }>;
  fileUrl(taskId: string, fileId: string): Promise<FileUrlResult>;
  /**
   * A short-lived link to one ZIP of every file the viewer can see on the task — the browser downloads
   * it straight from the Marketplace. Throws `NotFoundError` when the task has no visible files.
   */
  fileArchiveUrl(taskId: string): Promise<FileUrlResult>;
  /** Re-mints an expired recording URL. Both fields come back null when the Marketplace does not host it. */
  mediaUrl(taskId: string, mediaId: string): Promise<MediaUrlResult>;
  /** Move affordances for up to 100 tasks, keyed by hash. Optional: the fixture provider lacks all four. */
  moveOptions?(taskIds: string[]): Promise<MarketplaceMoveOptionsResult>;
  /** A move to `done` is refused upstream with `finish_flow_required`, which opens the finish flow. */
  move?(taskId: string, column: HomeColumn): Promise<HumanTaskSummary>;
  getFinishForm?(taskId: string): Promise<HumanTaskFinishForm>;
  finish?(taskId: string, items: unknown[]): Promise<HumanTaskSummary>;
  /**
   * The talent panel's actions. Optional like move/finish: the fixture provider has none. Every
   * write carries the caller's `Idempotency-Key`, because a gift charges a card and a call or a
   * rematch notifies people — a repeat must answer the first result, not act twice.
   */
  getCallSlots?(taskId: string, query: { date: string; timezone: string }): Promise<MarketplaceCallSlots>;
  bookCall?(
    taskId: string,
    input: { start_at: string; notes: string | null },
    idempotencyKey: string,
  ): Promise<MarketplaceCall>;
  sendGift?(taskId: string, amount: number, idempotencyKey: string): Promise<MarketplaceGift>;
  getRematchForm?(taskId: string): Promise<MarketplaceRematchForm>;
  requestRematch?(taskId: string, input: RematchRequestInput, idempotencyKey: string): Promise<void>;
  /** Answers one of the task's pending system questions as the client (match check, day off). */
  answerSystemQuestion?(
    taskId: string,
    questionId: string,
    input: SystemQuestionAnswerInput,
  ): Promise<MarketplaceQuestionAnswer>;
  /** A client's like or dislike on a talent update. Optional like the rest: the fixture provider has none. */
  sendUpdateFeedback?(taskId: string, updateId: string, input: UpdateFeedbackInput): Promise<MarketplaceUpdateFeedback>;
  /**
   * Adds the acting user's emoji reaction to a message, or takes it back when already there, and answers
   * the message's reactions as they now stand. PROPOSED Marketplace route (not in the epic's contract yet).
   */
  toggleReaction?(taskId: string, messageId: string, emojiShortcode: string): Promise<MarketplaceReactionToggle>;
  /** Deletes the acting user's own plain message; answers the item as it now reads (`kind: "deleted"`). */
  deleteMessage?(taskId: string, messageId: string): Promise<HumanTimelineItem>;
  /** Pins or unpins a message for everyone on the task; answers the pins as they now stand. */
  setMessagePinned?(taskId: string, messageId: string, pinned: boolean): Promise<MarketplacePinResult>;
}

/**
 * The Marketplace refused a status change, a move or a finish. It answers `{ reason_code,
 * reason }`: the sentence is what the customer reads, and the code is what the UI decides
 * with — the no-slot modal, the finish flow, or a plain toast. Both travel together, so a
 * route can return the pair the UI needs instead of only the sentence.
 */
export class MarketplaceStatusTransitionError extends WorkerError {
  constructor(
    public readonly reason: string,
    public readonly reasonCode: MarketplaceRefusalCode | null = null,
  ) {
    super(reason, "MARKETPLACE_STATUS_REJECTED", 422);
    this.name = "MarketplaceStatusTransitionError";
  }
}

/**
 * The Marketplace does not take a title change yet: it answered 405 because its `PATCH /tasks/{hash}`
 * is not deployed. The customer reads the sentence, and the rename is refused rather than kept in
 * Studio alone, where the next sync would quietly undo it.
 */
export class MarketplaceRenameUnavailableError extends WorkerError {
  constructor() {
    super("Renaming a Talent task after it's sent isn't available yet.", "MARKETPLACE_RENAME_UNAVAILABLE", 409);
    this.name = "MarketplaceRenameUnavailableError";
  }
}
