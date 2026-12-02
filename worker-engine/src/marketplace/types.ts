import type { PlanningCardState } from "@/agent/brief-planner/planning-progress.ts";
import type { TaskHoldReason } from "@/agent/task-billing-hold.ts";
import type { PackWebhookPayload } from "@/modules/talent-packs/index.ts";
import type { MarketplacePendingQuestion } from "./system-question.ts";
export type MarketplaceTaskStatusId = 1 | 2 | 3 | 10 | 11;
export type MarketplaceWritableStatusId = 1 | 3 | 11;

export interface MarketplaceStatus {
  id: MarketplaceTaskStatusId;
  title: string;
}

export interface MarketplaceTalent {
  id: string;
  name: string;
  avatar_url: string | null;
  role_title: string;
  /**
   * The label the Marketplace shows under the talent's name ("UI/UX talent"). Absent until the
   * Marketplace sends it, so the UI falls back to `role_title`.
   */
  display_title?: string | null;
}

export interface HumanTaskSummary {
  id: string;
  hash: string;
  title: string;
  type_title: string;
  status: MarketplaceStatus;
  project_id: string;
  project_name: string;
  archive: boolean;
  description_html?: string;
  /** The task's deadline as `YYYY-MM-DD`; absent from a Marketplace older than the edit, null when none is set. */
  deadline?: string | null;
  talent: MarketplaceTalent | null;
  unread_count: number;
  last_activity_at: string;
  updated_at: string;
  /** Authenticated Studio-origin correlation; null for native Marketplace tasks. */
  studio_task_id?: string | null;
}

export interface TimelineAuthor {
  id: string;
  name: string;
  avatar_url: string | null;
  role: "client" | "talent" | "bot";
}

export interface TimelineFile {
  id: string;
  name: string;
  mime: string;
  /** Null when the Marketplace does not know the byte size. */
  size: number | null;
}

interface HumanTimelineBase {
  id: string;
  author: TimelineAuthor;
  content_html: string;
  reply_to_id: string | null;
  /**
   * The quote the Marketplace resolved for this viewer. It rides on every comment kind, not just
   * `message`: an `update` can be a reply too. `author_name` and `excerpt` are both null exactly
   * when `unavailable` is true — the Marketplace withholds a parent it will not re-authorise.
   */
  reply_to?: { message_id: string; author_name: string | null; excerpt: string | null; unavailable?: boolean };
  files: TimelineFile[];
  /**
   * Recordings left on the comment. `StudioResourceTransformer::comment()` builds this for every
   * comment kind, so it rides on an `update` as readily as on a `message` — the same reason
   * `reply_to` sits here. It sends exactly these four keys (`timelineMedia()`): no `provider`, no
   * `thumbnail_url`, and `playback_url`/`expires_at` both null for a recording it does not host,
   * which the client draws as a fallback instead of a player.
   */
  media?: Array<{
    id: string;
    /** `audio`, `screen` or `video`, sent verbatim, and null when the row carries no type. */
    type: string | null;
    playback_url: string | null;
    expires_at: string | null;
  }>;
  read_at: string | null;
  created_at: string;
  /**
   * When the author last edited the comment; absent until the Marketplace sends it (#5219), and
   * absent for a comment never edited. The chat shows "Edited" beside the time.
   */
  edited_at?: string;
}

interface HumanMessageItem extends HumanTimelineBase {
  kind: "message";
  reactions?: Array<{
    /** The Marketplace's stored emoji-mart shortcode (`:+1:`), to resolve — not a glyph to print. */
    emoji_shortcode: string;
    count: number;
    reacted_by: Array<{ id: string; name: string }>;
    reacted_by_me: boolean;
  }>;
}

interface HumanUpdateItem extends HumanTimelineBase {
  kind: "update";
  summary: string;
  is_extra: boolean;
  feedback_url: string | null;
  /** This company's vote on the update; null until someone votes, and always null for a talent viewer. */
  feedback?: UpdateFeedbackValue | null;
}

interface HumanStatusChangeItem extends HumanTimelineBase {
  kind: "status_change";
  summary: string;
  status: MarketplaceStatus;
  previous_status: MarketplaceStatus | null;
  reason: string | null;
}

interface HumanEventItem extends HumanTimelineBase {
  kind: "event";
  summary: string;
  event_type: string;
  action_url: string | null;
  text?: string;
  actor?: { id: string; name: string; avatar_url: string | null } | null;
  icon?: string;
  /** A list, not a map: `ui/src/api/case.ts` camelises object keys and would rewrite a label on screen. */
  details?: Array<{ label: string; value: string }>;
}

interface HumanDeletedItem extends HumanTimelineBase {
  kind: "deleted";
  summary: string;
}

interface HumanUnsupportedItem extends HumanTimelineBase {
  kind: "unsupported";
  summary: string;
}

export type HumanTimelineItem =
  | HumanMessageItem
  | HumanUpdateItem
  | HumanStatusChangeItem
  | HumanEventItem
  | HumanDeletedItem
  | HumanUnsupportedItem;

export interface TalentPanel {
  timezone: string | null;
  working_hours: { start: string; end: string } | null;
  vacations: Array<{ from: string; to: string }>;
  cover: { id: string; name: string; avatar_url: string | null; until: string } | null;
  state: "matched" | "matching" | "none" | "plan_blocked";
  links: { task: string };
}

export interface TaskFile {
  id: string;
  name: string;
  mime: string;
  size: number | null;
  created_at: string;
  message_id: string;
  author: TimelineAuthor;
}

export interface HumanFilesPage {
  items: TaskFile[];
  next_cursor: string | null;
}

export type HomeColumn = "on_hold" | "active" | "done";
export interface HomeParticipant {
  /** `teammate`: a member of the viewer's own team a person assigned the task to. */
  kind: "agent" | "talent" | "teammate";
  id: string;
  name: string;
  avatar_url: string | null;
  state: string;
}

export interface HomeTaskCard {
  primary_chat_id?: string | null;
  chat_count?: number;
  id: string;
  title: string;
  project_id: string | null;
  project_name: string | null;
  source: "agent" | "human";
  column: HomeColumn;
  source_status: string;
  attention_reason: string | null;
  /** True when the user is the one who has to act next. Rendered as the "Needs you" badge. */
  needs_you: boolean;
  last_activity_at: string;
  excerpt: string;
  unread: boolean;
  participants: HomeParticipant[];
  children: Array<{ id: string; name: string; state: string }>;
  /**
   * Set only on a task saved On hold by the turn gate (`tasks.hold_reason`): the board shows Plan
   * needed or Start task, and only its creator may start it (`POST /tasks/:id/start`). `planner_brief`
   * marks a Planner brief held until a trial or a plan is paid (#4973): it is sent from its task page,
   * never started.
   */
  hold: { reason: TaskHoldReason; created_by: string | null; planner_brief?: true } | null;
  /**
   * Set only while the task's brief is being planned (AWE-246): the card sits in Active, waiting
   * for answers (with how many of the asked questions are answered) or ready to build.
   */
  planning?: { state: PlanningCardState; answered: number; asked: number } | null;
  /** Set only on a Marketplace card: the task's page in the customer's Awesomic web app. */
  previous_workspace_url?: string | null;
}

export interface HumanTaskDetail {
  task: HumanTaskSummary;
  talent_panel: TalentPanel | null;
  participants: HomeParticipant[];
  trial?: {
    plan: "graphic_pack" | "all_in_one" | null;
    updates_delivered: number;
    updates_total: number;
    completed: boolean;
    account_manager: { name: string; booking_url: string | null } | null;
  } | null;
  /** The Marketplace's open questions to the client (match check, day off); `[]` for a talent viewer. */
  pending_questions?: MarketplacePendingQuestion[];
  pinned?: Array<{
    message_id: string;
    excerpt: string;
    author_name: string;
    /** The person who pinned it, object-shaped like every other person on this wire. */
    pinned_by: { id: string; name: string };
    /** Null when the Marketplace does not know when the pin was made. */
    pinned_at: string | null;
  }>;
}

/**
 * The deadlines a task type accepts, as `YYYY-MM-DD` days. `earliest` is already a weekday; with
 * `weekdays_only` a Saturday or Sunday is refused upstream.
 */
export interface MarketplaceDeadlineWindow {
  earliest: string;
  latest: string;
  weekdays_only: boolean;
}

export interface MarketplaceTaskType {
  id: string;
  /** The Marketplace's stable key for the type (labels and icons); null while it does not send one. */
  slug: string | null;
  title: string;
  /** Null when the Marketplace sends no window for the type; any calendar day is then proposed as is. */
  deadline: MarketplaceDeadlineWindow | null;
  questions: Array<{
    id: string;
    title: string;
    required: boolean;
    answer_type: "text" | "textarea" | "checkbox" | "select" | string;
    options?: string[];
  }>;
}

/** A saved brand of the acting customer's company, from `GET studio/brands`. */
export interface MarketplaceBrand {
  id: string;
  name: string;
}

/**
 * A talent the client already worked with, from `GET /studio/preferred-talents`
 * of the Marketplace API: `{ talents: [{ id: int, name, avatar_url|null }] }`, most requested
 * first. The id arrives as a JSON integer and is kept as a decimal string here, like task type ids.
 */
export interface MarketplacePreferredTalent {
  id: string;
  name: string;
  avatar_url: string | null;
  /** Done tasks this talent delivered for the client's company (#5163); absent from an older Marketplace. */
  tasks_together?: number;
  /** Matching would offer this talent a task right now (#5163); absent from an older Marketplace. */
  available_now?: boolean;
}

/** A talent the Marketplace recommends for a task type (#5163): a Match Now card who can start now. */
export interface MarketplaceRecommendedTalent {
  id: string;
  name: string;
  avatar_url: string | null;
  /** The card's rating; null for a talent with no visible review yet. */
  rating: number | null;
  /** The card's done tasks, all types. */
  tasks_done: number;
}

/**
 * `GET /studio/preferred-talents[?task_type_id=]`: the favorites (with a type, the ones matching would
 * offer a task naming them) and, with a type, matching's first 3 offers and the candidates it picks from.
 * Without a type, `recommended` is empty and `pool_size` 0.
 */
export interface MarketplacePreferredTalents {
  talents: MarketplacePreferredTalent[];
  recommended: MarketplaceRecommendedTalent[];
  pool_size: number;
  /**
   * With a type (#5165): why matching would not run for this client now, though the lists show who it
   * would offer once it can. Null when it would run; absent from an older Marketplace.
   */
  blocked_reason?: MarketplaceMatchingBlockedReason | null;
}

/** The Marketplace's `StudioMatchingPreview::BLOCKED_*`. */
export const MARKETPLACE_MATCHING_BLOCKED_REASONS = ["company_not_paid", "company_top_on_trial", "one_to_one"] as const;
export type MarketplaceMatchingBlockedReason = (typeof MARKETPLACE_MATCHING_BLOCKED_REASONS)[number];

/** What a buyer with no plan must buy before the Marketplace accepts a type (its `requires`). */
export const MARKETPLACE_TASK_TYPE_PURCHASES = ["trial", "plan"] as const;
export type MarketplaceTaskTypePurchase = (typeof MARKETPLACE_TASK_TYPE_PURCHASES)[number];

/** A type the Marketplace lists to a buyer with no plan but refuses until a trial or a plan is paid (#4973). */
export interface MarketplaceLockedTaskType {
  id: string;
  slug: string | null;
  title: string;
  requires: MarketplaceTaskTypePurchase;
}

export interface MarketplaceTaskTypeCatalog {
  /** Only the types the client can order now; a type the Marketplace marks `requires` is in `locked_task_types`. */
  task_types: MarketplaceTaskType[];
  can_submit: boolean;
  reason_code: string | null;
  /** Types listed to a buyer with no plan, unlocked by a trial or a plan; absent from an older Marketplace. */
  locked_task_types?: MarketplaceLockedTaskType[];
  /** True only when narrowed to the type the customer pinned on /new (`pinCatalogToTaskType`); never sent by the Marketplace. */
  pinned?: boolean;
}

export type MarketplaceMatchingState = "matching" | "matched" | "on_hold";
export type MarketplaceMatchingReason = "capacity_unavailable" | "payg_balance_unavailable" | null;

export interface MarketplaceHumanTaskCreateResult {
  task: HumanTaskDetail;
  matching_state: MarketplaceMatchingState;
  reason_code: MarketplaceMatchingReason;
}

export interface HumanTimelinePage {
  items: HumanTimelineItem[];
  next_cursor: string | null;
  viewer_read_at: string | null;
}

export interface FileUrlResult {
  url: string;
  expires_at: string;
}

/**
 * A re-minted recording URL. Unlike `FileUrlResult` both fields are nullable: the Marketplace
 * answers `{ url: null, expires_at: null }` for a recording whose blob it does not host.
 */
export interface MediaUrlResult {
  url: string | null;
  expires_at: string | null;
}

export interface ImportProgress {
  eligible: boolean;
  state: "idle" | "importing" | "done" | "failed";
  done: number;
  total: number;
  team_name: string;
  project_count: number;
  task_count: number;
}

export interface MarketplaceIdentity {
  user_id: string;
  company_id: string;
  name: string;
  avatar_url: string | null;
}

export interface MarketplaceProject {
  id: string;
  name: string;
  hash: string;
  is_default: boolean;
  updated_at: string;
}

export interface MarketplaceWebhookEvent {
  event_id: string;
  event: "task.updated" | "task.status_changed" | "timeline.changed" | "timeline.read";
  task_hash: string;
  item_id?: string;
  company_id: string;
  occurred_at: string;
  deleted?: boolean;
}

/**
 * The Marketplace's refusal code for a status change, a move or a finish, carried verbatim
 * beside its sentence. The frozen contract names `plan_task_type`, `payg_balance`, `no_slot`,
 * `finish_flow_required` and `already_there`, and the UI picks the no-slot modal, the
 * finish flow or a plain toast from it. It stays a plain string on purpose: the worker
 * forwards the refusal it was given, so a code the Marketplace adds later reaches the UI
 * as an unknown code — which falls back to showing `reason` — instead of failing the
 * board on a value neither side would otherwise have to ship in lockstep.
 */
export type MarketplaceRefusalCode = string;

/**
 * "The AI billing state of this Somic user changed." Carries no state on
 * purpose: the receiver re-reads the full snapshot from the marketplace, so duplicate,
 * reordered, or lost events are harmless.
 */
export interface MarketplaceBillingWebhookEvent {
  event_id: string;
  event: "billing.changed";
  /** Somic `users.id`. */
  studio_user_id: string;
  occurred_at: string;
}

/** Why a team's subscription changed. The body carries no state; `reason` is for logs and routing. */
export const TEAM_BILLING_CHANGE_REASONS = [
  "subscription_created",
  "subscription_updated",
  "subscription_canceled",
  "invoice_paid",
  "invoice_payment_failed",
  "payment_action_required",
] as const;
export type TeamBillingChangeReason = (typeof TEAM_BILLING_CHANGE_REASONS)[number];

/**
 * "The AI billing state of this Somic team changed." Same rule as the per-person
 * event — the receiver re-reads the team's snapshot, so duplicate, reordered or
 * lost events are harmless and no dedupe table is needed.
 *
 * This is a different family from the per-person event on purpose: it names a
 * `teams.id` and carries a `scope` the per-person body never does. An absent
 * `scope` means a person.
 */
export interface MarketplaceTeamBillingWebhookEvent {
  event_id: string;
  event: "billing.changed";
  scope: "team";
  /** Somic `teams.id`, lowercased by the Marketplace. */
  studio_team_id: string;
  reason: TeamBillingChangeReason;
  occurred_at: string;
}

/**
 * "Who works on this task changed". The body also lists the talents and the archived flag,
 * but the receiver re-reads the assignment from the Marketplace, so only the task is kept.
 */
export interface MarketplaceTaskAssignmentWebhookEvent {
  event_id: string;
  event: "task.assignment_changed";
  task_hash: string;
  company_id: string;
  occurred_at: string;
}

export type MarketplaceWebhookPayload =
  | MarketplaceWebhookEvent
  | MarketplaceTaskAssignmentWebhookEvent
  | MarketplaceBillingWebhookEvent
  | MarketplaceTeamBillingWebhookEvent
  | PackWebhookPayload;

/**
 * One column's answer in a move-options row. A refusal carries both the code the board branches on
 * and the sentence it shows. An allowed column keeps only its code (`already_there` for the column
 * the task sits in, otherwise `null`).
 */
export type MarketplaceMoveOption =
  | { allowed: true; reason_code: MarketplaceRefusalCode | null }
  | { allowed: false; reason_code: MarketplaceRefusalCode; reason: string };

/** Every board column's answer for one task. Keyed by the same columns as Home. */
export type MarketplaceMoveOptions = Record<HomeColumn, MarketplaceMoveOption>;

/** A move-options row. `"not_found"` covers unknown, archived and another company's ids alike. */
export type MarketplaceMoveOptionsRow = MarketplaceMoveOptions | "not_found";

/** `POST studio/tasks/move-options`, keyed upstream by task hash and back to the UI by Studio id. */
export type MarketplaceMoveOptionsResult = Record<string, MarketplaceMoveOptionsRow>;

/** A talent the finish form asks the customer to rate. `id` is the `designer_id` the finish body carries back. */
export interface MarketplaceFinishTalent {
  id: string;
  name: string;
  avatar_url: string | null;
}

/** One task the customer can start right after finishing this one; `active` is a move option. */
export interface MarketplaceFinishNextTask {
  hash: string;
  title: string;
  active: MarketplaceMoveOption;
}

/**
 * `GET studio/tasks/{hash}/finish`. `form` is a definition list the Marketplace owns, forwarded
 * element for element and never read here. `talents` and `next_tasks` are contract-named, so they
 * are parsed.
 *
 * The UI reads it with case conversion off, so the form's keys (`unavailable_reason`) and the
 * field keys it names (`communication_stars`) reach it exactly as the Marketplace wrote them.
 */
export interface HumanTaskFinishForm {
  can_finish: boolean;
  reason_code: MarketplaceRefusalCode | null;
  reason: string | null;
  /** Screen copy the Marketplace owns, so the dialog does not hardcode a heading of its own. */
  title: string;
  description: string;
  talents: MarketplaceFinishTalent[];
  form: unknown[];
  next_tasks: MarketplaceFinishNextTask[];
}

/**
 * The only `marketplace_identities.link_source` trusted for sign-in and for Marketplace authority:
 * written by the customer migration. The first-sign-in import writes `email_match` links from a
 * Marketplace email lookup, and a Marketplace email is not proof of ownership, so those never sign
 * anyone in. This link is also what stands in for `users.email_verified` on an account migrated
 * before that flag was set TRUE.
 */
export const MARKETPLACE_TRUSTED_LINK_SOURCE = "migration";

/**
 * The `link_source` a Sync and the first-sign-in import write: the Marketplace user and the Studio
 * account are connected, but nothing proved the Marketplace user holds the account's mailbox. It
 * never signs anyone in; Marketplace sign-in only tells its customer which sign-in works instead.
 */
export const MARKETPLACE_UNPROVED_LINK_SOURCE = "email_match";

/** One free 30-minute call slot. Outside the talent's working hours a booking is only a request. */
export interface MarketplaceCallSlot {
  start_at: string;
  end_at: string;
  within_working_hours: boolean;
}

export interface MarketplaceCallSlots {
  /** The talent's IANA zone, so the UI can show each slot in their time too; null when not shared. */
  talent_timezone: string | null;
  slots: MarketplaceCallSlot[];
}

/** `booked` inside the talent's working hours; `pending` waits for the talent to accept. */
export type MarketplaceCallStatus = "booked" | "pending";

export interface MarketplaceCall {
  id: string;
  status: MarketplaceCallStatus;
  start_at: string;
  end_at: string;
}

/** A client's vote on a talent update: "Looks good" is a like, "Request changes" a dislike. */
export const UPDATE_FEEDBACK_VALUES = ["like", "dislike"] as const;
export type UpdateFeedbackValue = (typeof UPDATE_FEEDBACK_VALUES)[number];

export function isUpdateFeedbackValue(value: unknown): value is UpdateFeedbackValue {
  return typeof value === "string" && (UPDATE_FEEDBACK_VALUES as readonly string[]).includes(value);
}

export interface UpdateFeedbackInput {
  value: UpdateFeedbackValue;
  /** Kept only with a dislike. */
  comment?: string;
}

export interface MarketplaceUpdateFeedback {
  update_id: string;
  value: UpdateFeedbackValue;
  /** False when the same vote was already stored. */
  changed: boolean;
}

export interface MarketplaceGift {
  id: string;
  /** Whole US dollars. */
  amount: number;
}

/** The Marketplace rematch form's reason keys, in the form's order. */
export const REMATCH_REASONS = [
  "speed",
  "communication",
  "design",
  "designer_perspective",
  "specific_designer",
  "other",
] as const;
export type RematchReason = (typeof REMATCH_REASONS)[number];

/** Admits exactly the reason keys Studio knows how to label, so a key it does not know fails closed. */
export function isRematchReason(value: unknown): value is RematchReason {
  return typeof value === "string" && (REMATCH_REASONS as readonly string[]).includes(value);
}

export interface MarketplaceRematchTalent {
  id: string;
  name: string;
  avatar_url: string | null;
  role_title: string;
}

export interface MarketplaceRematchForm {
  reasons: RematchReason[];
  /** Talents who worked with the company before; never the current or a blacklisted talent. */
  previous_talents: MarketplaceRematchTalent[];
  /** Up to three talents with free slots, under the same exclusions. */
  suggested_talents: MarketplaceRematchTalent[];
}

export interface RematchRequestInput {
  reasons: RematchReason[];
  feedback: string;
  /** `false` blacklists the current talent for the company. */
  work_again: boolean;
  mode: "auto" | "manual";
  /** A talent from the form's lists; required for `manual` and for the `specific_designer` reason. */
  preferred_talent_id: string | null;
}
