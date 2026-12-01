import type { BillingStatus, BillingTrial } from "@/api/billing";
import type { HumanMoveOption } from "@/api/human-task";
import { HOME_PATH } from "@/lib/new-task-draft";
import { trialRefillWhen } from "@/lib/trial-stop-notice";
import { TALENT_PLAN_STEP_ID } from "./plan-steps";

/**
 * The task page's banner for a task saved On hold because the turn gate refused its first
 * message (`tasks.hold_reason = "billing"`): no plan, or a plan whose budget is spent. The
 * no-plan copy is the spec's ("Studio: create tasks without a plan", section 5); the server's
 * Start task runs the saved message (`api/task-start.ts`).
 */

const MESSAGING_PAUSED_LINE = "Messaging opens once your plan is active.";
const TRIAL_PAUSED_LINE = "Messaging opens once your trial or plan is active.";
const BUDGET_PAUSED_LINE = "Messaging opens once your budget is available again.";
const USAGE_PATH = "/settings/usage";

export type TaskBillingHoldAction =
  /** Web: the plans page, back to this task after checkout. */
  | { kind: "choose_plan"; to: string }
  /** Web: something funds the account but its allowance ran out; usage says what and until when. */
  | { kind: "view_usage"; to: string }
  /**
   * Ask the owners for what only they buy: an agent plan for a Free member of a per-member team,
   * or the company's Talent plan for any member on a held Talent task.
   */
  | { kind: "ask_plan"; plan: "agent" | "talent" }
  /** A Talent task whose slots are all in use: My tasks, where another can be finished or paused, or a second plan. */
  | { kind: "view_tasks"; to: string; choosePlan: string }
  /** Pay-as-you-go balance is topped up in the previous workspace (`/plans?from=studio`), in a new tab. */
  | { kind: "top_up"; href: string }
  /**
   * Runs the saved message. A manual trial seat says Start free trial, with no plans link: its
   * `canceling` row has no payer, so buying a plan is refused until ops runs End.
   */
  | { kind: "start"; label?: string }
  /** Never used a free trial: Start free trial runs the saved message (it starts the trial), with See plans beside it on web. */
  | { kind: "start_trial"; plans: string | null }
  /** No button: the native shell sells nothing, or the viewer isn't the task's creator. */
  | { kind: "none" };

/** Where a held task stands for this viewer; My tasks shows it as a badge or Start task. */
export type TaskBillingHoldState =
  /** Not the creator: only they can start it. */
  | "waiting"
  /** The creator's account can run a turn: Start task. */
  | "ready"
  /** Nothing funds the account, and the creator has never used a free trial: Start free trial. */
  | "trial_eligible"
  /** Something funds the account but its allowance ran out. */
  | "out_of_budget"
  /** Nothing funds the account. */
  | "no_plan"
  /** A Talent task the Marketplace won't resume: every task slot of the plan is in use. */
  | "slots_full"
  /** A Talent task the Marketplace won't resume: the pay-as-you-go balance is too low. */
  | "balance_needed";

export interface TaskBillingHoldBanner {
  state: TaskBillingHoldState;
  title: string;
  body: string;
  action: TaskBillingHoldAction;
  /** Under the card, over the paused composer, while there is no plan; null once one is active. */
  pausedLine: string | null;
}

/** A funded account the gate refused: what ran out, and where the way out lives. */
interface OutOfBudget {
  title: string;
  body: string;
  /** The native shell sells nothing: the reason in neutral words, no action. */
  nativeBody: string;
  /** Raising a limit is the usage page; a personal plan's own budget is topped up on billing. */
  action: "view_usage" | "choose_plan";
}

/**
 * Null when nothing funds the account (no plan, or a per-member team's member without one):
 * that is the saved-task copy and Choose or Ask for a plan. Otherwise the refusal names what
 * ran out, so a funded user is never sold a second plan they do not need.
 */
export function outOfBudget(status: BillingStatus | null): OutOfBudget | null {
  if (!status || status.entitled !== false || status.plan === "none") return null;
  switch (status.blockReason) {
    case "no_plan":
      return null;
    // A trial is not a plan (`plan` is "none"), so it never reaches here; the trial copy is its own.
    case "trial_daily_used":
      return null;
    case "user_monthly_cap_exhausted":
      return {
        title: "You have reached your monthly limit",
        body: "Your team sets a spending cap per member. Ask a team admin to raise yours, and your task starts from here.",
        nativeBody: "Your monthly generation limit has been reached.",
        action: "view_usage",
      };
    case "personal_budget_exhausted":
      return {
        title: "You have used your spending limit",
        body: "Your team owner set a spending limit for you. Ask them to raise it, and your task starts from here.",
        nativeBody: "Your generation limit has been used.",
        action: "view_usage",
      };
    // The same reason covers a team's monthly allowance and a one-time budget a platform admin
    // set; only the first is topped up by the team, so the server says which one ran out.
    case "team_budget_exhausted":
      return {
        title: status.hasTeamBudget ? "Your team's budget is used up" : "Your team is out of budget for this month",
        body: status.hasTeamBudget
          ? "Ask your team owner to raise it, and your task starts from here."
          : "Top up or raise the team budget, and your task starts from here.",
        nativeBody: "Your team's generation budget is exhausted.",
        action: "view_usage",
      };
    case "plan_budget_used":
      return {
        title: "You've reached your plan's limit",
        body: "It resets at the start of your next billing period, or ask an owner to upgrade your plan.",
        nativeBody: "This month's plan budget has been used.",
        action: "view_usage",
      };
    // A personal subscription whose plan and credits are spent names no reason: there is no
    // team admin to ask, and the top-up and plan controls live under billing.
    case null:
      return {
        title: "You have used your plan's budget for this month",
        body: "Top up or move to a larger plan, and your task starts from here.",
        nativeBody: "Your plan's generation budget for this month has been used.",
        action: "choose_plan",
      };
  }
}

export function taskBillingHoldBanner(input: {
  taskId: string;
  source: "agent" | "human";
  /** The server's verdict: the account can run a turn now. */
  entitled: boolean;
  /** Set when a funded account's budget ran out; null for no plan. */
  outOfBudget: OutOfBudget | null;
  /** Start task is the creator's (worker `task-start.ts`). */
  isCreator: boolean;
  /** The creator's seat is a manual trial seat (`/billing/status` `manual_trial_seat`): the spec's Screen 7. */
  manualTrialSeat: boolean;
  /** A Free member of a per-member team, who can't buy a plan, only ask for one. */
  freeMember: boolean;
  isOwner: boolean;
  native: boolean;
  /** The creator's free trial (`/billing/status`); only an Agent task with nothing funding it reads it. */
  trial?: Pick<BillingTrial, "state" | "tasksCreated"> | null;
}): TaskBillingHoldBanner {
  // Start task is the creator's, and the plan that matters is theirs, not the viewer's: a
  // teammate is told who starts it, whatever their own plan.
  if (!input.isCreator) {
    return {
      state: "waiting",
      title: "Waiting to be started",
      // A Talent brief needs no plan (Studio pays for it), so only the creator's click is missing.
      body:
        input.source === "human"
          ? "Only the person who created this task can start it."
          : "Only the person who created this task can start it, once their plan is active.",
      pausedLine: null,
      action: { kind: "none" },
    };
  }
  if (input.entitled && input.manualTrialSeat) {
    return {
      state: "ready",
      title: "Nice work, your task is saved 🎉",
      body: "Start your 7-day free trial and our agents will begin right away. No card needed.",
      pausedLine: TRIAL_PAUSED_LINE,
      action: { kind: "start", label: "Start free trial" },
    };
  }
  // A Talent brief is Studio's to pay, whatever the creator's Agent plan (worker
  // `agent-turn-submit-inputs.ts`): one held for that plan before starts right away.
  if (input.entitled || input.source === "human") {
    return {
      state: "ready",
      title: "Ready to start",
      body: "Your prompt is saved. Start it whenever you're ready.",
      pausedLine: null,
      action: { kind: "start" },
    };
  }
  const spent = input.outOfBudget;
  if (spent) {
    const out = { state: "out_of_budget" as const, title: spent.title, pausedLine: BUDGET_PAUSED_LINE };
    if (input.native) return { ...out, body: spent.nativeBody, action: { kind: "none" } };
    return {
      ...out,
      body: spent.body,
      action:
        spent.action === "view_usage"
          ? { kind: "view_usage", to: USAGE_PATH }
          : { kind: "choose_plan", to: plansPathReturningTo(input.taskId) },
    };
  }
  // A trial is for Agent tasks: a person who never had one starts it here, whoever owns the team.
  if (input.source === "agent" && input.trial?.state === "eligible") {
    return {
      state: "trial_eligible",
      title: TRIAL_COPY.savedTitle,
      body: TRIAL_COPY.eligibleBody,
      pausedLine: null,
      action: { kind: "start_trial", plans: input.native ? null : plansPathReturningTo(input.taskId) },
    };
  }
  const trialEnded = input.source === "agent" && input.trial?.state === "ended";
  const saved = trialEnded
    ? {
        state: "no_plan" as const,
        title: TRIAL_COPY.endedTitle,
        body: trialEndedBody(input.trial?.tasksCreated ?? null),
        pausedLine: MESSAGING_PAUSED_LINE,
      }
    : {
        state: "no_plan" as const,
        title: TRIAL_COPY.savedTitle,
        body: "Our agents are ready to jump in. As soon as you activate a plan, we'll start working on this right away.",
        pausedLine: MESSAGING_PAUSED_LINE,
      };
  // Asking an owner is not a purchase, so the native shell keeps it.
  if (input.freeMember && !input.isOwner) return { ...saved, action: { kind: "ask_plan", plan: "agent" } };
  if (input.native) return { ...saved, action: { kind: "none" } };
  return { ...saved, action: { kind: "choose_plan", to: plansPathReturningTo(input.taskId) } };
}

/**
 * The free trial's chat copy (AWE-227, spec screens 1, 4, 6 and 7). Every time
 * comes from a server ISO and is written in the reader's own time zone.
 */
const TRIAL_COPY = {
  savedTitle: "Nice work, your task is saved 🎉",
  eligibleBody: "Start your 7-day free trial and our agents will begin right away. No card needed.",
  endedTitle: "Your free trial has ended",
  endedBody: "Choose a plan and we'll start on this task right away. Everything you made stays here.",
};

function trialEndedBody(tasksCreated: number | null): string {
  if (tasksCreated === null || tasksCreated <= 0) return TRIAL_COPY.endedBody;
  const things = `${tasksCreated.toLocaleString()} ${tasksCreated === 1 ? "thing" : "things"}`;
  return `You made ${things} in 7 days. ${TRIAL_COPY.endedBody}`;
}

/** Screen 1: under the first message of the task that started the trial. */
export function trialStartedNoticeText(endsAt: string, timeZone?: string): string | null {
  const end = new Date(endsAt);
  if (!Number.isFinite(end.getTime())) return null;
  const date = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", timeZone }).format(end);
  return `Your 7-day free trial has started. You get a fresh allowance every day until ${date}.`;
}

/** Screen 4: what the paused composer says once today's allowance is used up. */
export interface TrialDailyUsed {
  /** "You've used today's free trial. It refills at {time} {today|tomorrow}." */
  line: string;
  /** "Day {n} of 7 · {7−n} days left in your trial", for a new task. */
  dayLine: string | null;
  /** When the composer opens again by itself. */
  refillsAtMs: number;
}

/**
 * The composer stays shut while the server says today's trial allowance is used
 * up, and only until it refills: past `refills_at` the next status read decides.
 * Null for everyone else, paid people included.
 */
export function trialDailyUsed(
  status: Pick<BillingStatus, "blockReason" | "trial"> | null,
  now: Date,
  timeZone?: string,
): TrialDailyUsed | null {
  const trial = status?.trial;
  if (status?.blockReason !== "trial_daily_used" || !trial?.refillsAt) return null;
  const when = trialRefillWhen(trial.refillsAt, now, timeZone);
  if (!when) return null;
  const left = trial.day === null ? null : Math.max(0, trial.daysTotal - trial.day);
  return {
    line: `You've used today's free trial. It refills at ${when}.`,
    dayLine:
      trial.day === null || left === null
        ? null
        : `Day ${trial.day} of ${trial.daysTotal} · ${left} ${left === 1 ? "day" : "days"} left in your trial`,
    refillsAtMs: Date.parse(trial.refillsAt),
  };
}

/** Where a trial user goes from the paused composer: the plans page, back to this task when there is one. */
export function trialPlansPath(taskId: string | null): string {
  return taskId ? plansPathReturningTo(taskId) : "/settings/billing";
}

const RESUME_PAUSED_LINE = "Messaging opens once the task is resumed.";

/** The Marketplace refuses Active because the plan does not include this task's type (move-options and the 422). */
export const PLAN_TASK_TYPE_REFUSAL = "plan_task_type";

/**
 * The Marketplace's refusals of Active (move-options) that a plan or a balance clears, and so get the
 * resume card. Any other code, or one it adds later, gets no card: the status strip shows its sentence.
 */
const TALENT_RESUME_REFUSALS = ["no_slot", PLAN_TASK_TYPE_REFUSAL, "payg_balance"] as const;
type TalentResumeRefusal = (typeof TALENT_RESUME_REFUSALS)[number];

function isTalentResumeRefusal(code: string | null): code is TalentResumeRefusal {
  return (TALENT_RESUME_REFUSALS as readonly (string | null)[]).includes(code);
}

/** A refused Active that gets the resume card: one of the refusals above. */
export function isTalentResumeHold(option: HumanMoveOption | null | undefined): boolean {
  return option?.allowed === false && isTalentResumeRefusal(option.reasonCode);
}

/** The refusals whose card depends on the company's plans: a Talent plan for `no_slot`, the top-up link for `payg_balance`. */
const ACCOUNT_REFUSALS: readonly TalentResumeRefusal[] = ["no_slot", "payg_balance"];

export function resumeRefusalNeedsAccount(refusal: string): boolean {
  return (ACCOUNT_REFUSALS as readonly string[]).includes(refusal);
}

/**
 * The card on an On hold Talent task, from the Marketplace's answer for Active: why it won't resume
 * and the way out, or Ready to resume once it would. Null for a refusal no plan or balance clears.
 */
export function talentResumeHoldBanner(input: {
  taskId: string;
  /** The refusal code for Active, or null when the Marketplace allows it. */
  refusal: string | null;
  /** The company holds a Talent plan (`/billing/account`); unknown reads as held, so no plan is pushed on a full one. */
  hasTalentPlan: boolean | null;
  /** The previous workspace's plans page, where a balance is topped up; null when it wasn't read. */
  topUpUrl: string | null;
  freeMember: boolean;
  isOwner: boolean;
  /** Plan requests reach an owner only on a per-member team (`teams.plan_per_member`). */
  planPerMember: boolean;
  native: boolean;
}): TaskBillingHoldBanner | null {
  const pausedLine = RESUME_PAUSED_LINE;
  if (input.refusal === null) {
    return {
      state: "ready",
      title: "Ready to resume",
      body: "Your plan is active. Resume whenever you're ready.",
      action: { kind: "start" },
      pausedLine,
    };
  }
  if (!isTalentResumeRefusal(input.refusal)) return null;
  const plans = talentPlansPathReturningTo(input.taskId);
  const card = talentResumeCard(input.refusal, input.hasTalentPlan !== false, plans, input.topUpUrl);
  const { nativeBody, ...shown } = card;
  // Asking an owner is not a purchase, so the native shell keeps it. Only an owner buys the company's
  // Talent plan, so any member asks for one while the company has none; past that, a Free member asks
  // for the agent plan they lack, as before. A Talent request is only made with no Talent plan, so the
  // plan turning on is what grants it (`team-billing-reconcile.ts`).
  if (input.planPerMember && !input.isOwner && input.refusal === "no_slot" && input.hasTalentPlan === false) {
    return { ...shown, action: { kind: "ask_plan", plan: "talent" }, pausedLine };
  }
  if (input.freeMember && !input.isOwner) return { ...shown, action: { kind: "ask_plan", plan: "agent" }, pausedLine };
  if (input.native) return { ...shown, body: nativeBody, action: { kind: "none" }, pausedLine };
  // No top-up link was read: the reason without a call to action it can't offer.
  if (shown.action.kind === "none") return { ...shown, body: nativeBody, pausedLine };
  return { ...shown, pausedLine };
}

function talentResumeCard(
  refusal: TalentResumeRefusal,
  hasTalentPlan: boolean,
  plans: string,
  topUpUrl: string | null,
): Omit<TaskBillingHoldBanner, "pausedLine"> & { nativeBody: string } {
  switch (refusal) {
    case "no_slot":
      return hasTalentPlan
        ? {
            state: "slots_full",
            title: "All your task slots are in use",
            body: "Finish or pause another task, or add a Talent plan, then resume this one.",
            nativeBody: "Finish or pause another task, then resume this one.",
            action: { kind: "view_tasks", to: HOME_PATH, choosePlan: plans },
          }
        : {
            state: "no_plan",
            title: "Your task is on hold",
            body: "Activate a Talent plan to resume it. Your talent picks up where they left off.",
            nativeBody: "This task is on hold until a Talent plan is active.",
            action: { kind: "choose_plan", to: plans },
          };
    case PLAN_TASK_TYPE_REFUSAL:
      return {
        state: "no_plan",
        title: "This task type isn't on your plan",
        body: "Move to a Talent plan that includes it, and resume from here.",
        nativeBody: "This task type isn't included in your plan.",
        action: { kind: "choose_plan", to: plans },
      };
    case "payg_balance":
      return {
        state: "balance_needed",
        title: "Your balance is too low to resume",
        body: "Top up your balance, and resume from here.",
        nativeBody: "Your balance is too low to resume this task.",
        action: topUpUrl ? { kind: "top_up", href: topUpUrl } : { kind: "none" },
      };
  }
}

/** The plans page opened on its Talent step, returning to this task once a plan is bought. */
export function talentPlansPathReturningTo(taskId: string): string {
  return `${plansPathReturningTo(taskId)}#${TALENT_PLAN_STEP_ID}`;
}

const TASK_PATH = /^\/tasks\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function plansPathReturningTo(taskId: string): string {
  return `/settings/billing?returnTo=${encodeURIComponent(`/tasks/${taskId}`)}`;
}

/**
 * The held task the plans page should send the person back to, or null. Only an in-app task
 * path is honoured, so `returnTo` can never become an open redirect.
 */
export function heldTaskReturnPath(returnTo: string | null | undefined): string | null {
  return returnTo && TASK_PATH.test(returnTo) ? returnTo : null;
}
