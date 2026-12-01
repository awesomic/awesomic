/**
 * The brief's build (AWE-242): the plan becomes the task's first agent message.
 *
 * Its own module because its concurrency rules are their own: a plan is one
 * row several requests may touch at once — a double-click on "Build my
 * version", a reload that starts the build again, an answer that lands while
 * the build is already out. The write only lands while the row still has the
 * status and the version the caller read, and a build never touches a row it
 * does not own. The plan's state machine (`service.ts`) owns everything before.
 */

import { composeBrief } from "@/agent/brief-planner/compose-brief.ts";
import { readPlanContext } from "@/agent/brief-planner/remix.ts";
import { readBriefPlannerSettings } from "@/agent/brief-planner/settings.ts";
import { noteSites } from "@/agent/brief-planner/site-intent.ts";
import {
  type BriefSubmission,
  parseBriefSubmission,
  remapSubmissionPositions,
} from "@/agent/brief-planner/submission.ts";
import type { SubmitAgentTurnResult } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { BriefPlanConflictError, readBriefPlan, saveBriefPlan } from "@/modules/planner/index.ts";
import { ConflictError, NotFoundError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { BriefExtras, BriefMessageWire, BriefOutcome, BriefPlan } from "@/shared/types/brief-plan.ts";

const log = createLogger("brief-planner");

/** What the build hands to the turn submitter. */
export interface BriefTurnInput {
  ctx: AuthContext;
  taskId: string;
  content: string;
  brief: BriefMessageWire;
  model: string | null;
  idempotencyKey: string | null;
  /** The context the client's first message carried (AWE-243). */
  submission?: BriefSubmission | null;
}
export type SubmitBriefTurn = (input: BriefTurnInput) => Promise<SubmitAgentTurnResult>;

/** The outcome of a build. */
export type BriefBuildResult =
  | { kind: "replay"; messageId: string | null; outcome: BriefOutcome | null }
  | {
      kind: "built";
      messageId: string | null;
      sessionId: string | undefined;
      queued: boolean;
      held: "billing" | undefined;
      outcome: BriefOutcome;
      /** The text the agent received, so the chat shows the very message that went out. */
      text: string;
    };

export interface BriefBuildCommand {
  taskId: string;
  ctx: AuthContext;
  outcome: BriefOutcome;
  extras?: BriefExtras | undefined;
}

/**
 * A plan that moved on since the caller read it answers with a conflict: the
 * client reloads and sees the state that won, instead of a server error.
 */
export async function writePlan<T>(next: Promise<T>): Promise<T> {
  try {
    return await next;
  } catch (error) {
    if (error instanceof BriefPlanConflictError) {
      throw new ConflictError("This brief changed while it was being written");
    }
    throw error;
  }
}

/** The build, bound to its pool and its turn submitter. */
export function createBriefBuild(deps: { pool: PgPool; submitTurn: SubmitBriefTurn }): {
  build: (command: BriefBuildCommand) => Promise<BriefBuildResult>;
} {
  const { pool } = deps;

  async function get(taskId: string): Promise<BriefPlan> {
    const planRow = await readBriefPlan(pool, taskId);
    if (!planRow) throw new NotFoundError("Brief plan", taskId);
    return planRow;
  }

  async function build(command: BriefBuildCommand): Promise<BriefBuildResult> {
    const { taskId, ctx, extras } = command;
    // The switch is read on every route. With the planner off, a plan that
    // opened while it was on can still go out, as `skip`: the request with
    // what is already known, as "Build from my request" sends it. It calls no
    // model: turning the planner off stops the planning, never the person's
    // request.
    const settings = await readBriefPlannerSettings(pool);
    const outcome: BriefOutcome = settings.enabled ? command.outcome : "skip";
    const planRow = await get(taskId);

    // A build that already happened replays: one build per plan.
    if (planRow.status === "built") {
      return { kind: "replay", messageId: planRow.buildMessageId, outcome: planRow.outcome };
    }
    // "Build" needs the plan to be ready; "skip" may be pressed mid-planning.
    // A plan already "building" may be submitted again: the turn core answers
    // a retry with the same key as a replay, and a second key as the busy 409.
    if (outcome === "build" && planRow.status !== "ready" && planRow.status !== "building") {
      throw new ConflictError("This brief is not ready to build yet");
    }
    if (
      outcome === "skip" &&
      planRow.status !== "ready" &&
      planRow.status !== "planning" &&
      planRow.status !== "building"
    ) {
      throw new ConflictError("This brief cannot be built");
    }

    // A plan already `building` carries the outcome the first build chose.
    // A second request must not record another one: the turn core replays the
    // first message, so a plan that said `skip` would name a brief the agent
    // never received.
    const effectiveOutcome: BriefOutcome = planRow.status === "building" && planRow.outcome ? planRow.outcome : outcome;

    // The brief starts with the text the first message carried, not the
    // planner's shorter prompt, so the positions in it stay where they were.
    const context = readPlanContext(planRow.submissionContext);
    const submission = parseBriefSubmission(taskId, context.submission);
    const base = submission?.content ?? planRow.prompt;
    const composed = composeBrief({
      prompt: base,
      deliverable: planRow.deliverable,
      summary: planRow.summary,
      rounds: planRow.rounds,
      brand: planRow.brand,
      // A site typed in a note at Ready was never asked about: it reaches the
      // build as context, never as the brand (#4462).
      sites: [...(planRow.brand?.sites ?? []), ...noteSites(planRow.brand?.sites ?? [], extras?.notes)],
      templateTitle: context.remix?.templateTitle ?? null,
      outcome: effectiveOutcome,
      extras,
    });
    const carried = submission ? remapSubmissionPositions(submission, base.length - base.trimStart().length) : null;

    // The plan a build works on. A plan that is ALREADY `building` belongs to
    // a build in flight, and this request must not write a new `building` row:
    // a new row moves the version the in-flight build compares its own
    // completion against, and that build — whose message may already have
    // gone out — would be told it lost. So a retry reuses the row it read.
    const buildingRow =
      planRow.status === "building"
        ? planRow
        : await writePlan(
            saveBriefPlan(
              pool,
              { ...planRow, status: "building", outcome: effectiveOutcome },
              planRow.status,
              planRow.updatedAt,
            ),
          );

    let result: SubmitAgentTurnResult;
    try {
      result = await deps.submitTurn({
        ctx,
        taskId,
        content: composed.text,
        brief: composed.wire,
        model: planRow.modelId,
        idempotencyKey: briefBuildIdempotencyKey(taskId),
        submission: carried,
      });
    } catch (error) {
      await restorePlanAfterFailedBuild(planRow, buildingRow);
      throw error;
    }

    if (result.kind === "accepted" || result.kind === "replay" || result.kind === "held") {
      const _built = await markPlanBuilt(buildingRow, result.messageId);
      log.info("brief built", {
        task_id: taskId,
        outcome: effectiveOutcome,
        message_id: result.messageId,
        kind: result.kind,
      });
      return {
        kind: "built",
        messageId: result.messageId,
        sessionId: result.sessionId,
        queued: result.kind === "accepted" ? result.queued : false,
        held: result.kind === "held" ? "billing" : undefined,
        outcome: effectiveOutcome,
        text: composed.text,
      };
    }
    // The turn was refused: the task already had a message, the quota was
    // spent, the turn core said busy. The turn core answers a refusal as a
    // result, not as a throw, so the plan is restored here as well — a plan
    // left in `building` with no message id is a state nobody can leave,
    // because the next build would refuse the same way.
    //
    // The restore is safe even when this build did not put the row in
    // `building`: it only lands while the row still says `building` and still
    // has the version it read, so a build whose message already went out
    // keeps its `built` row.
    await restorePlanAfterFailedBuild(planRow, buildingRow);
    throw result.error;
  }

  /**
   * Marks the plan built, and the plan ends up carrying the build that went
   * out.
   *
   * The task has exactly one first message and every build sends it with the
   * same key, so a build that was accepted is THE message of this task: a plan
   * that still says `building` while that message is on its way is wrong, and
   * the message is not. So when the row moved under the write — another build
   * touched it, or a failed build put the plan back — the row is read again
   * and written again. Only a plan that already says `built` stops here.
   */
  async function markPlanBuilt(buildingRow: BriefPlan, messageId: string): Promise<BriefPlan> {
    try {
      return await writePlan(
        saveBriefPlan(
          pool,
          { ...buildingRow, status: "built", buildMessageId: messageId },
          "building",
          buildingRow.updatedAt,
        ),
      );
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      const current = await readBriefPlan(pool, buildingRow.taskId);
      if (!current) throw error;
      // Somebody already wrote the outcome: it is this build's message.
      if (current.status === "built") return current;
      return writePlan(
        saveBriefPlan(
          pool,
          { ...current, status: "built", buildMessageId: messageId },
          current.status,
          current.updatedAt,
        ),
      );
    }
  }

  /**
   * Puts the plan back where it was when the turn could not be sent.
   *
   * Best effort on purpose: the caller is already throwing the real reason,
   * and a restore that lost the race to another writer must not replace it.
   * The reason is logged so a plan that stays in `building` is visible.
   */
  async function restorePlanAfterFailedBuild(previous: BriefPlan, buildingRow: BriefPlan): Promise<void> {
    try {
      // The plan never goes back to `building`: that is the state nobody can
      // leave. When two builds are refused at once, the second one reads the
      // plan the first one left in `building`, and restoring that would keep
      // the plan in the state it is trying to leave. Both attempts end in the
      // same state, whichever of them writes last.
      const status: BriefPlan["status"] = previous.status === "building" ? "ready" : previous.status;
      await writePlan(saveBriefPlan(pool, { ...buildingRow, status }, "building", buildingRow.updatedAt));
    } catch (error) {
      // The plan moved under the restore. If it says `built`, another build
      // got its message out and the plan is right: it must not be undone.
      const current = await readBriefPlan(pool, buildingRow.taskId);
      if (current?.status === "built") return;
      log.warn("brief could not be restored after a failed build", {
        task_id: previous.taskId,
        status: previous.status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { build };
}

/**
 * The planner is off.
 *
 * It is not an error: an admin who turns the planner off is rolling it back,
 * and the client has to hear that its message goes out as it always has.
 */
export class BriefPlannerDisabledError extends Error {
  constructor() {
    super("the brief planner is off");
    this.name = "BriefPlannerDisabledError";
  }
}

/**
 * The idempotency key of a task's build.
 *
 * The key comes from the task alone, never from the request: a build that
 * crashed after the turn was submitted but before the plan was saved must not
 * send the first message a second time when the client reloads. A client that
 * sends its own `Idempotency-Key` cannot widen that — a second key would let
 * a reload send the message again, which is the one thing the key is for.
 */
export function briefBuildIdempotencyKey(taskId: string): string {
  return `brief-build-${taskId}`;
}
