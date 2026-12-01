import type { OpenBriefPlan, PlanningCardState } from "@/agent/brief-planner/planning-progress.ts";
import type { TaskHoldReason } from "@/agent/task-billing-hold.ts";
import type { HomeColumn, HomeTaskCard, HumanTaskSummary } from "./types.ts";

/** A task saved On hold by the turn gate, as the board needs it. Absent on every other task. */
export interface HeldTaskProjection {
  hold_reason?: TaskHoldReason | null;
  created_by?: string | null;
  /** The viewer created it: only they can start it, so only they are asked to. */
  viewer_is_creator?: boolean;
  /** A Planner brief held until a trial or a plan is paid (#4973): sent from its task page, never started. */
  planner_brief?: boolean;
}

interface AgentTaskRow {
  id: string;
  title: string | null;
  brief: string;
  status: string;
  project_id: string | null;
  project_name: string | null;
  last_activity_at: Date | string;
  /** Newest message instant; the unread marker compares this, not the touch. */
  content_at?: Date | string | null;
  read_activity_at: Date | string | null;
  last_message: string | null;
  last_message_role: string | null;
  last_message_author_name: string | null;
  agent_session: { status: string; provider: string } | null;
  latest_run?: {
    status: string;
    parent_run_id: string | null;
    revision_feedback: string | null;
  } | null;
  has_open_question?: boolean;
  /** The task's brief plan while it is still open (`planning`/`ready`, AWE-246); null or absent otherwise. */
  brief_plan?: OpenBriefPlan | null;
  /**
   * `tasks.assigned_to` (`api/routes/teammate-task.ts`): set on every task a person assigned, even
   * once the assignee left the team. Absent or null on agent-only work.
   */
  assigned_to?: string | null;
  /** The teammate it is assigned to, while they are on the team; null for a departed assignee. */
  assignee?: { id: string; name: string | null; avatar_url: string | null } | null;
  /** The viewer is that teammate: the task is theirs to pick up. */
  viewer_is_assignee?: boolean;
  /** Who assigned it, shown to the assignee ("From <name>"). */
  created_by_user?: { id: string; name: string | null; avatar_url: string | null } | null;
}

export type AgentTaskProjection = AgentTaskRow & HeldTaskProjection;

/** A failed agent turn's card: its badge and the reason behind Needs you. */
const RUN_FAILED_STATUS = "Failed";
const RUN_FAILED_ATTENTION = "Run failed";

const AGENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  accepted: "Accepted",
  queued: "Queued",
  running: "Running",
  compacting: "Compacting",
  waiting_review: "Waiting for you",
  completed: "Completed",
  failed: RUN_FAILED_STATUS,
  // The turn was stopped before it finished (usually the Stop button); nothing is asked of them.
  stopped: "Stopped",
  draft: "Draft",
  review: "Review",
  on_hold: "On hold",
};

/**
 * An agent task's My Tasks column, read from `tasks.status`: the one column both the
 * agent and a person write (`api/routes/agent-task-move.ts`). The agent's live state never
 * decides the column; it drives the badge, "Needs you" and the attention line instead.
 * `agentTaskHomeColumn` adds the brief planner's exception; read the column through it.
 */
export function agentTaskColumn(taskStatus: string): HomeColumn {
  switch (taskStatus) {
    // Parked work: never started, failed, or parked by a person.
    case "draft":
    case "failed":
    case "on_hold":
      return "on_hold";
    // In flight, a person's Active, and the legacy pipeline's pauses.
    case "running":
    case "review":
    case "waiting_selection":
    case "waiting_review":
    case "awaiting_direction":
      return "active";
    case "completed":
      return "done";
    // A status this build does not know is not silently parked as finished.
    default:
      return "active";
  }
}

/**
 * Whether a task with an open brief plan is waiting on the person's answers, by the statuses a
 * planned task holds before its build; every other status (a person's move included) fails closed:
 *   - `draft`: a new task, before its first message runs;
 *   - `completed`: a gallery remix, created `completed` (`api/routes/gallery.ts`), only when the
 *     plan is the remix's own. A stale open plan on any other completed task stays Done.
 * A person's move to On hold writes `on_hold`, which is not admitted, so it sticks.
 */
export function waitsOnBriefPlanner(taskStatus: string, openPlan: Pick<OpenBriefPlan, "remix"> | null): boolean {
  if (!openPlan) return false;
  switch (taskStatus) {
    case "draft":
      return true;
    case "completed":
      return openPlan.remix;
    default:
      return false;
  }
}

/**
 * The one owner of an agent task's My Tasks column (AWE-246), for the board and the move route:
 * a task the brief planner waits on sits in Active; a billing-held task keeps its hold's column,
 * and every other task follows `tasks.status`. The build moves the plan past `ready`, so the
 * normal mapping takes over.
 */
export function agentTaskHomeColumn(task: HomeColumnInput<Pick<OpenBriefPlan, "remix">>): HomeColumn {
  return activeBriefPlan(task) ? "active" : agentTaskColumn(task.status);
}

interface HomeColumnInput<Plan> {
  status: string;
  openPlan: Plan | null;
  holdReason: string | null | undefined;
}

/** The open plan that puts the task in Active, or null; the card shows exactly this plan. */
function activeBriefPlan<Plan extends Pick<OpenBriefPlan, "remix">>(task: HomeColumnInput<Plan>): Plan | null {
  return !task.holdReason && waitsOnBriefPlanner(task.status, task.openPlan) ? task.openPlan : null;
}

/**
 * Whether the user is the one who has to act next. Independent of the column:
 * a task can be Active and still be waiting on the user (a delivery to review,
 * an open question), and `draft` is deliberately excluded — a never-started task
 * does not need to shout, and a permanent badge would spend the badge's meaning.
 */
function agentNeedsYou(status: string, hasOpenQuestion: boolean): boolean {
  if (hasOpenQuestion && (status === "running" || status === "queued")) return true;
  return status === "review" || status === "waiting_review" || status === "failed";
}

function agentAttention(status: string, hasOpenQuestion: boolean): string | null {
  if (hasOpenQuestion) return "Answer the agent's question";
  if (status === "review" || status === "waiting_review") return "Review the result";
  if (status === "failed") return RUN_FAILED_ATTENTION;
  if (status === "draft") return "Draft not started";
  if (!(status in AGENT_STATUS_LABELS)) return "Unknown status";
  return null;
}

const HELD_STATUS = "on_hold";
/** Behind the creator's Needs you; true whether the card shows Plan needed or Start task. */
const HELD_ATTENTION = "Saved: start it once your plan is active";
/** A held Planner brief (#4973) is never started: it is sent once a trial or a plan is active. */
const HELD_PLANNER_ATTENTION = "Saved: sent once your trial or plan is active";

/**
 * What a billing hold puts on a card. The saved first message has not run, so its creator owes
 * the next step (a plan, or Start task once there is one); a teammate can only wait for them.
 */
function heldCardFields(
  reason: TaskHoldReason,
  task: HeldTaskProjection,
): Pick<HomeTaskCard, "needs_you" | "attention_reason" | "hold"> {
  return {
    needs_you: task.viewer_is_creator === true,
    // A teammate is not asked anything, and the board only shows the reason behind Needs you.
    attention_reason:
      task.viewer_is_creator === true ? (task.planner_brief ? HELD_PLANNER_ATTENTION : HELD_ATTENTION) : null,
    hold: { reason, created_by: task.created_by ?? null, ...(task.planner_brief ? { planner_brief: true } : {}) },
  };
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * On an agent task, the placement statuses: a person's My Tasks column (and
 * `review` from the legacy pipeline or a stopped turn, told apart by the session status).
 * They place the card; they say nothing about the agent.
 * Only agent tasks reach this projection, so a talent task's `review` (a delivery) is not one.
 */
const PERSON_PLACEMENTS: ReadonlySet<string> = new Set(["on_hold", "review"]);

/** A turn someone stopped, on a task a person placed: it reads as stopped on any card that shows it. */
function stoppedInPersonColumn(task: AgentTaskProjection): boolean {
  return task.agent_session?.status === "interrupted" && PERSON_PLACEMENTS.has(task.status);
}

/**
 * The agent's own state, for the badge, "Needs you" and the attention line. It never reads a
 * column a person chose: a finished task moved to Active stores `review`, and reading that
 * as "waiting for your review" would ask the customer to act on nothing.
 */
function agentDisplayStatus(task: AgentTaskProjection): string {
  // A held task never ran: its idle session is a saved message, not a finished turn.
  if (task.hold_reason) return HELD_STATUS;
  const sessionStatus = task.agent_session?.status;
  if (sessionStatus === "awaiting_user") return "waiting_review";
  // A session in error failed. Reading it as finished whenever `tasks.status` happens to be
  // `completed` hid real failures: orphan-session recovery marks a stuck session on a
  // completed task, and the `unsafe_replay` settle writes `error` with no in-flight fence.
  if (sessionStatus === "error") return "failed";
  if (sessionStatus && sessionStatus in AGENT_STATUS_LABELS) return sessionStatus;

  // A stopped turn left in a person's column reads as stopped even when an older run finished.
  if (stoppedInPersonColumn(task)) return "stopped";
  const run = task.latest_run;
  const settledRevision = run?.parent_run_id && run.revision_feedback !== null;
  if (run && !(settledRevision && (run.status === "completed" || run.status === "failed"))) {
    return run.status;
  }
  if (PERSON_PLACEMENTS.has(task.status)) {
    // A settled turn's own result; the row holds the person's column, not the agent's.
    if (sessionStatus === "idle") return "completed";
    // No session left (archived): a settled revision run, skipped above, is the agent's own result.
    if (!sessionStatus && run) return run.status;
    // No session and no run: the agent never ran, so the placement is still a draft.
    if (!sessionStatus) return "draft";
  }
  if (task.status === "review") return "waiting_review";
  return task.status;
}

/**
 * A teammate task's badge follows its column while nobody has run the agent in it, since a person,
 * not the agent, owns the work. Once the agent works in the chat its own state (a running turn, a
 * question, a failure) shows as on any agent card, so nothing it asks is hidden.
 */
const TEAMMATE_COLUMN_STATUS: Readonly<Record<HomeColumn, string>> = {
  on_hold: "on_hold",
  active: "running",
  done: "completed",
};
export const TEAMMATE_ASSIGNED_ATTENTION = "Assigned to you";
/**
 * The person on a teammate card, by `state`: the assignee (`assigned`), who assigned it to the
 * viewer (`assigned_by`, the UI's "From <name>"), or nobody because the assignee left (`unassigned`).
 */
export const TEAMMATE_PARTICIPANT_STATE = {
  assigned: "assigned",
  assignedBy: "assigned_by",
  unassigned: "unassigned",
} as const;
const UNASSIGNED_PARTICIPANT = {
  kind: "teammate",
  id: "unassigned",
  name: "Unassigned",
  avatar_url: null,
  state: TEAMMATE_PARTICIPANT_STATE.unassigned,
} as const satisfies HomeTaskCard["participants"][number];
/** Session states in which the agent, not the teammate, is what the card reports. */
const AGENT_LIVE_SESSION_STATES: ReadonlySet<string> = new Set([
  "accepted",
  "queued",
  "running",
  "compacting",
  "awaiting_user",
  "error",
]);

/**
 * The other person on a teammate card: the assignee sees who assigned it, everyone else (the
 * creator) sees the assignee, and a departed assignee reads "Unassigned". Someone who assigned a
 * task to themself sees themself as the assignee.
 */
function teammateParticipant(task: AgentTaskProjection): HomeTaskCard["participants"][number] {
  const creator = task.created_by_user;
  if (task.viewer_is_assignee === true && task.viewer_is_creator !== true && creator) {
    return {
      kind: "teammate",
      id: creator.id,
      name: creator.name ?? "Teammate",
      avatar_url: creator.avatar_url,
      state: TEAMMATE_PARTICIPANT_STATE.assignedBy,
    };
  }
  if (!task.assignee) return UNASSIGNED_PARTICIPANT;
  return {
    kind: "teammate",
    id: task.assignee.id,
    name: task.assignee.name ?? "Teammate",
    avatar_url: task.assignee.avatar_url,
    state: TEAMMATE_PARTICIPANT_STATE.assigned,
  };
}

/**
 * A task a person assigned: a person's work, so a Human-tab card (`source: "human"`), with the other
 * person on it; the assignee owes the next step. Done is the task's own `completed`.
 */
function projectTeammateTaskToHomeCard(task: AgentTaskProjection): HomeTaskCard {
  const column = agentTaskColumn(task.status);
  const hasOpenQuestion = task.has_open_question === true;
  const agentLive = hasOpenQuestion || AGENT_LIVE_SESSION_STATES.has(task.agent_session?.status ?? "");
  // A stopped turn is the agent's own state too: without this the column answered "Running" for
  // a task the list already showed as Stopped.
  const status = agentLive
    ? agentDisplayStatus(task)
    : stoppedInPersonColumn(task)
      ? "stopped"
      : TEAMMATE_COLUMN_STATUS[column];
  const lastActivity = iso(task.last_activity_at);
  const readActivity = task.read_activity_at ? new Date(task.read_activity_at).getTime() : Number.NEGATIVE_INFINITY;
  const assigned = task.viewer_is_assignee === true && column !== "done";
  const agentAsks = agentLive && agentNeedsYou(status, hasOpenQuestion);
  return {
    id: task.id,
    title: task.title ?? (task.brief.slice(0, 72) || "Untitled task"),
    project_id: task.project_id,
    project_name: task.project_name,
    source: "human",
    column,
    source_status: AGENT_STATUS_LABELS[status] ?? "Unknown status",
    attention_reason:
      (agentLive ? agentAttention(status, hasOpenQuestion) : null) ?? (assigned ? TEAMMATE_ASSIGNED_ATTENTION : null),
    needs_you: assigned || agentAsks,
    last_activity_at: lastActivity,
    excerpt: task.last_message
      ? `${task.last_message_author_name ?? (task.last_message_role === "user" ? "You" : "AI agent")}: ${task.last_message}`
      : task.brief,
    unread: new Date(task.content_at ?? lastActivity).getTime() > readActivity,
    participants: [teammateParticipant(task)],
    children: [],
    hold: null,
  };
}

/** Whether a task is one a person assigned (`tasks.assigned_to`), departed assignee included. */
function isAssignedTask(task: AgentTaskProjection): boolean {
  return Boolean(task.assigned_to ?? task.assignee);
}

export function projectAgentTaskToHomeCard(task: AgentTaskProjection): HomeTaskCard {
  // A billing hold outranks the assignment: the card must offer its creator Start task.
  if (isAssignedTask(task) && !task.hold_reason) return projectTeammateTaskToHomeCard(task);
  const card = projectPlainAgentTaskToHomeCard(task);
  // A held assigned task keeps the hold (its column, Plan needed / Start task for the creator) and
  // stays a person's card on the Human tab, where its assigned siblings are listed.
  return isAssignedTask(task) ? { ...card, source: "human", participants: [teammateParticipant(task)] } : card;
}

/** The card's one sentence for each planning state; the UI shows it, it never writes its own. */
export const PLANNING_ATTENTION: Readonly<Record<PlanningCardState, string>> = {
  waiting: "Waiting for your answers",
  ready: "Ready to build",
};

/** The plain card's column input: its status, its open plan and its hold. */
function homeColumnInput(task: AgentTaskProjection): HomeColumnInput<OpenBriefPlan> {
  return { status: task.status, openPlan: task.brief_plan ?? null, holdReason: task.hold_reason };
}

function projectPlainAgentTaskToHomeCard(task: AgentTaskProjection): HomeTaskCard {
  const status = agentDisplayStatus(task);
  const planning = activeBriefPlan(homeColumnInput(task));
  const provider = task.agent_session?.provider;
  const agentName = provider ? `${provider[0]?.toUpperCase()}${provider.slice(1)} agent` : "AI agent";
  const lastWriter = task.last_message_author_name ?? (task.last_message_role === "user" ? "You" : agentName);
  const lastActivity = iso(task.last_activity_at);
  const readActivity = task.read_activity_at ? new Date(task.read_activity_at).getTime() : Number.NEGATIVE_INFINITY;
  return {
    id: task.id,
    title: task.title ?? (task.brief.slice(0, 72) || "Untitled task"),
    project_id: task.project_id,
    project_name: task.project_name,
    source: "agent",
    column: agentTaskHomeColumn(homeColumnInput(task)),
    source_status: AGENT_STATUS_LABELS[status] ?? "Unknown status",
    attention_reason: planning
      ? PLANNING_ATTENTION[planning.state]
      : agentAttention(status, task.has_open_question === true),
    needs_you: planning !== null || agentNeedsYou(status, task.has_open_question === true),
    last_activity_at: lastActivity,
    excerpt: task.last_message ? `${lastWriter}: ${task.last_message}` : task.brief,
    unread: new Date(task.content_at ?? lastActivity).getTime() > readActivity,
    participants: [
      {
        kind: "agent",
        id: provider ?? "ai_agent",
        name: agentName,
        avatar_url: null,
        state: status,
      },
    ],
    children: [],
    hold: null,
    planning: planning ? { state: planning.state, ...planning.progress } : null,
    ...(task.hold_reason ? heldCardFields(task.hold_reason, task) : {}),
  };
}

/** A Talent task saved On hold before its brief reached the Marketplace: it lives only in Studio. */
export interface HeldHumanTaskProjection extends HeldTaskProjection {
  hold_reason: TaskHoldReason;
  id: string;
  title: string | null;
  brief: string;
  project_id: string | null;
  project_name: string | null;
  last_activity_at: Date | string;
  content_at?: Date | string | null;
  read_activity_at: Date | string | null;
  last_message: string | null;
}

/**
 * The Marketplace lists only tasks whose brief it received, so a Talent task held for billing
 * would be on no board. It is parked On hold with its saved request. Its brief never reached the
 * Marketplace, so no talent was asked for one and the card carries no participant at all.
 */
export function projectHeldHumanTaskToHomeCard(task: HeldHumanTaskProjection): HomeTaskCard {
  const lastActivity = iso(task.last_activity_at);
  const readActivity = task.read_activity_at ? new Date(task.read_activity_at).getTime() : Number.NEGATIVE_INFINITY;
  return {
    id: task.id,
    title: task.title ?? (task.brief.slice(0, 72) || "Untitled task"),
    project_id: task.project_id,
    project_name: task.project_name,
    source: "human",
    column: "on_hold",
    source_status: "On hold",
    last_activity_at: lastActivity,
    excerpt: task.last_message ?? task.brief,
    unread: new Date(task.content_at ?? lastActivity).getTime() > readActivity,
    participants: [],
    children: [],
    ...heldCardFields(task.hold_reason, task),
  };
}

/** Brief states before the Marketplace has the task (`marketplace_human_briefs.state`). */
export type OpenHumanBriefState = "needs_input" | "briefing" | "ready" | "submitting" | "failed";

/** A Talent task whose brief is still being prepared: like a held one, it lives only in Studio. */
export interface BriefingHumanTaskProjection {
  id: string;
  title: string | null;
  brief: string;
  project_id: string | null;
  project_name: string | null;
  last_activity_at: Date | string;
  content_at?: Date | string | null;
  read_activity_at: Date | string | null;
  last_message: string | null;
  brief_state: OpenHumanBriefState;
  /** Its client put it On hold (`draft-brief.ts`): no turn runs until they resume it. */
  held: boolean;
  /** The brief agent is mid-turn, so the customer has nothing to answer yet. */
  session_running: boolean;
  /**
   * The brief agent's last turn failed (a provider refusal, any terminal error): it asked nothing,
   * so the customer has no answer to give.
   */
  turn_failed: boolean;
}

const BRIEF_PREPARING = "Preparing brief";
const BRIEF_NEEDS_ANSWER = "Needs your answer";
const BRIEF_READY = "Ready to approve";
const BRIEF_SENDING = "Sending…";
const BRIEF_SEND_FAILED = "Couldn't send";
const BRIEF_FORM_ATTENTION = "Finish your brief in the form";

/** The status of a brief the Marketplace does not have yet. The My tasks card and the brief page both read it. */
export function briefingStatus(
  task: Pick<BriefingHumanTaskProjection, "brief_state" | "session_running" | "turn_failed">,
): {
  source_status: string;
  needs_you: boolean;
  attention_reason: string | null;
} {
  switch (task.brief_state) {
    case "needs_input":
    case "briefing":
      // A new turn after a failure is the agent working again; the failure is no longer the news.
      if (task.session_running) return { source_status: BRIEF_PREPARING, needs_you: false, attention_reason: null };
      // A failed turn writes no brief state: the turn's own write is its settled reply
      // (`brief-settlement.ts`), so the state still reads as it did before the turn. Read alone, it
      // would ask for an answer to a question nobody asked. The brief offers its form instead
      // (`brief-form.ts`, #4707): the customer finishes the brief there, so it is theirs, not a dead end.
      if (task.turn_failed)
        return { source_status: BRIEF_NEEDS_ANSWER, needs_you: true, attention_reason: BRIEF_FORM_ATTENTION };
      return { source_status: BRIEF_NEEDS_ANSWER, needs_you: true, attention_reason: "Answer the brief questions" };
    case "ready":
      return { source_status: BRIEF_READY, needs_you: true, attention_reason: "Review and send your brief" };
    case "submitting":
      return { source_status: BRIEF_SENDING, needs_you: false, attention_reason: null };
    case "failed":
      return { source_status: BRIEF_SEND_FAILED, needs_you: true, attention_reason: "Sending failed, try again" };
  }
}

const BRIEF_ON_HOLD = "On hold";

/**
 * A Talent task stays on My tasks while its brief agent works with the customer: Active, with no
 * talent yet, and "Needs you" whenever the next step is the customer's. A draft its client held
 * sits in On hold and asks nothing of them until they resume it.
 */
export function projectBriefingHumanTaskToHomeCard(task: BriefingHumanTaskProjection): HomeTaskCard {
  const lastActivity = iso(task.last_activity_at);
  const readActivity = task.read_activity_at ? new Date(task.read_activity_at).getTime() : Number.NEGATIVE_INFINITY;
  return {
    id: task.id,
    title: task.title ?? (task.brief.slice(0, 72) || "Untitled task"),
    project_id: task.project_id,
    project_name: task.project_name,
    source: "human",
    column: task.held ? "on_hold" : "active",
    ...(task.held ? { source_status: BRIEF_ON_HOLD, needs_you: false, attention_reason: null } : briefingStatus(task)),
    last_activity_at: lastActivity,
    excerpt: task.last_message ?? task.brief,
    unread: new Date(task.content_at ?? lastActivity).getTime() > readActivity,
    participants: [],
    children: [],
    hold: null,
  };
}

/** Marketplace task status ids, as served by the Studio API. */
const MP_STATUS = { inQueue: 1, inProgress: 2, done: 3, onReview: 10, onHold: 11 } as const;
const MP_KNOWN_STATUS_IDS: ReadonlyArray<number> = Object.values(MP_STATUS);

function humanColumn(statusId: number): HomeColumn {
  if (statusId === MP_STATUS.onHold) return "on_hold";
  if (statusId === MP_STATUS.done) return "done";
  // In queue, In progress and On review are all "Active" in the Marketplace board.
  // An unknown id stays Active rather than being parked as finished.
  return "active";
}

export function projectHumanTaskToHomeCard(task: HumanTaskSummary): HomeTaskCard {
  const statusId = Number(task.status.id);
  const column = humanColumn(statusId);
  // The talent delivered and the turn is the user's, even though the task is still Active.
  const needsYou = statusId === MP_STATUS.onReview;
  const known = MP_KNOWN_STATUS_IDS.includes(statusId);
  const talentName = task.talent?.name ?? "Matching";
  const attentionReason = !known
    ? "Unknown status"
    : statusId === MP_STATUS.onReview
      ? `Review ${task.talent?.name ?? "your talent"}'s update`
      : statusId === MP_STATUS.onHold
        ? "Task is on hold"
        : null;
  const excerpt =
    statusId === MP_STATUS.inQueue
      ? "Matching your talent…"
      : statusId === MP_STATUS.done
        ? `${talentName}: delivered the final files`
        : `${talentName}: shared a task update`;
  return {
    id: task.id,
    title: task.title,
    project_id: task.project_id,
    project_name: task.project_name,
    source: "human",
    column,
    source_status: known ? task.status.title : "Unknown status",
    attention_reason: attentionReason,
    needs_you: needsYou,
    last_activity_at: task.last_activity_at,
    excerpt,
    unread: task.unread_count > 0,
    // A held task is not being matched (#5019): with no talent yet it names no participant, as a
    // billing-held card does, instead of "Matching a talent" beside the On hold column.
    participants: task.talent
      ? [
          {
            kind: "talent",
            id: task.talent.id,
            name: task.talent.name,
            avatar_url: task.talent.avatar_url,
            state: "matched",
          },
        ]
      : column === "on_hold"
        ? []
        : [{ kind: "talent", id: "matching_talent", name: "Matching…", avatar_url: null, state: "matching" }],
    children: [],
    hold: null,
  };
}
