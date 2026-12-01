/**
 * The single trusted, non-HTTP path that fires an agent turn for a schedule.
 * Reused by the scheduler daemon (cron) AND the POST /scheduled-runs/:id/run-now
 * route, so manual and scheduled fires share one code path. It reuses the same
 * turn-start primitives as the chat route (AGENTS.md § Non-negotiable implementation rules and § Large-file rule) — no parallel copy.
 *
 * On first fire the schedule's persistent task is created (so every later fire
 * appends a follow-up message to the same conversation). If the task's session
 * is already running, the fire is reported as `busy` and NOT enqueued — the
 * `claimAgentSessionForTurn` lock is the second multi-replica guard after the
 * daemon's row claim.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { assertFusionPanelAllowed, assertFusionSynthesizerAllowed } from "@/agent/agent-call/fusion-model-allowlist.ts";
import { planFusionPanel } from "@/agent/agent-call/fusion-synthesis.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  AGENT_MESSAGE_BILLING_IDENTITY_FIELD,
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  AGENT_MESSAGE_ROUTING_REASON_FIELD,
  type StudioMediaPolicy,
} from "@/agent/message-execution-context.ts";
import { decisionMatchesSelection, parseStoredRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import { RouteUnavailableError, revalidateRouteDecision } from "@/agent/model-capabilities/revalidate.ts";
import {
  assertModelAllowedForTeam,
  readTeamModelAllowlist,
  readTeamModelAllowlistForTeam,
} from "@/agent/model-capabilities/team-model-allowlist.ts";
import { admitTrialEffort, readTrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import type { RouteDecisionV1, StudioEffort } from "@/agent/model-capabilities/types.ts";
import {
  isManagedCodexRoute,
  loadUserCodexRoute,
  MANAGED_CODEX_ROUTE_ID,
} from "@/agent/provider-auth/managed-codex-route.ts";
import { resolveCursorFirstExecutionRoute } from "@/agent/providers/cursor/routing.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { creationRouteFacts } from "@/agent/route-facts.ts";
import { recordSandboxLifecycle } from "@/agent/sandbox-lifecycle-log.ts";
import {
  type AgentSessionStore,
  agentSessionStopGeneration,
  claimAgentSessionForTurn,
  releaseAgentSessionTurnClaim,
} from "@/agent/session.ts";
import {
  appendAndPublishUserMessage,
  assertSupportedModel,
  DEFAULT_MODEL_BY_PROVIDER,
  publishQueuedLifecycle,
} from "@/agent/turn-start.ts";
import { resolveWorkspacePathForTask } from "@/agent/workspace.ts";
import { seedWorkspaceFromTask } from "@/agent/workspace-seed.ts";
import { authorizeStudioMediaPolicy } from "@/api/lib/studio-media-policy.ts";
import { QuotaRefusedError } from "@/api/routes/agent-compact-policy.ts";
import type { AgentMessageQueue } from "@/api/routes/agent-message.ts";
import { billingIdentityFor } from "@/api/routes/agent-message-route-admission.ts";
import type { TaskStore } from "@/api/task-db.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import { admittedPayerTeam, turnPayerTeamIdSql } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { assertCursorTurnAllowed, getCursorMonthlySpend } from "@/monitoring/cursor/cap.ts";
import { isCursorExecutionSuppressed, isTurnIsolated } from "@/monitoring/cursor/health.ts";
import { accessRoleAllows, resolveProjectAccess, teamMembershipSql } from "@/projects/collaboration.ts";
import { normalizeScheduleModelConfig } from "@/scheduling/model-config.ts";
import { scheduledFireUsesCreatorApps } from "@/scheduling/scheduled-fire-apps.ts";
import {
  bindExecutionRouteDecision,
  resolveScheduleRoute,
  type ScheduledRunRow,
  type SchedulingStore,
  scheduleModelRetired,
} from "@/scheduling/scheduling-service.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import {
  cursorMonthlyCapUsd,
  cursorProviderEnabled,
  cursorRouteInIsolatedRuntimes,
  cursorRoutingEnabled,
  loadConfigSafe,
} from "@/shared/config.ts";
import { ForbiddenError, ValidationError } from "@/shared/index.ts";
import { logEvent } from "@/shared/log-events.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("scheduled-turn");

export interface ScheduledTurnDeps {
  pool: PgPool;
  taskStore: TaskStore;
  store: AgentSessionStore;
  bus: ChatEventBus;
  queue: AgentMessageQueue;
  billingService?: Pick<BillingService, "checkQuota">;
  artifactsRoot?: string;
  // Test seams (default to the real implementations).
  seedWorkspace?: typeof seedWorkspaceFromTask;
  claimSession?: typeof claimAgentSessionForTurn;
  releaseClaim?: typeof releaseAgentSessionTurnClaim;
}

export type ScheduledTurnResult =
  | { status: "queued"; taskId: string; sessionId: string; messageId: string }
  | { status: "busy"; taskId: string; sessionId: null; messageId: null }
  /**
   * The creator has no plan in a per-member team. Nothing was created or
   * claimed; the refusal is kept so run-now can answer with it.
   */
  | { status: "no_plan"; taskId: string | null; sessionId: null; messageId: null; refusal: QuotaRefusedError };

/** Wire-visible in the executions list as the skipped row's reason. */
export const SCHEDULE_SKIP_REASON_NO_PLAN = "Skipped · no plan";

async function resolveScheduledExecutionRoute(
  deps: ScheduledTurnDeps,
  schedule: ScheduledRunRow,
  requestedProvider: ScheduledRunRow["provider"],
  requestedModel: string,
  reasoningEffort: AgentReasoningEffort | undefined,
  managedCodexRoute: boolean,
) {
  // Schedules never receive personal credentials. They use the exact same
  // Cursor-first policy facts as chat, including runtime/cooldown/cap/media.
  const cursorCandidate =
    !managedCodexRoute && requestedProvider !== "cursor" && cursorRoutingEnabled() && cursorProviderEnabled();
  const isolated =
    cursorCandidate && !cursorRouteInIsolatedRuntimes()
      ? await isTurnIsolated(deps.pool, {
          projectId: schedule.project_id ?? null,
          useVercelSandbox: loadConfigSafe().useVercelSandbox === true,
        })
      : false;
  const cursorSuppressed = cursorCandidate && (isolated || (await isCursorExecutionSuppressed(deps.pool)));
  const cursorSpend =
    cursorCandidate && !cursorSuppressed ? await getCursorMonthlySpend(deps.pool, cursorMonthlyCapUsd()) : null;
  const executionRoute = await resolveCursorFirstExecutionRoute({
    requestedProvider,
    requestedModel,
    reasoningEffort,
    defaultModelForProvider: (candidateProvider) => DEFAULT_MODEL_BY_PROVIDER[candidateProvider],
    routingEnabled: cursorRoutingEnabled(),
    cursorEnabled: cursorProviderEnabled(),
    cursorBudgetExceeded: cursorSpend?.exceeded ?? false,
    // A schedule declares no picker image model, attachment or canvas, so no
    // declared fact can make it native. Its prompt text used to decide this.
    requiresNativeMediaTools: false,
    bindingLocked: requestedProvider === "cursor" || managedCodexRoute,
    cursorSuppressed,
  });
  if (managedCodexRoute) {
    const resolved = resolveRoute({
      provider: requestedProvider,
      model: requestedModel,
      effort: reasoningEffort ?? null,
      facts: await creationRouteFacts(deps.pool, {
        provider: requestedProvider,
        projectId: schedule.project_id ?? null,
        managedCodexRoute,
      }),
    });
    if (resolved.outcome !== "decided")
      throw new RouteUnavailableError({
        outcome: "unavailable",
        reason: resolved.reason,
        routeId: MANAGED_CODEX_ROUTE_ID,
        requested: { provider: requestedProvider, model: requestedModel, effort: reasoningEffort ?? null },
      });
  }
  if (executionRoute.effectiveProvider === "cursor") await assertCursorTurnAllowed(deps.pool);
  assertSupportedModel(executionRoute.effectiveModel, executionRoute.effectiveProvider);
  // Schedules never receive personal credentials (see the comment above), so
  // `personalSubscriptionActive` is structurally false here — it is passed
  // explicitly rather than defaulted so the reason is visible at the call site.
  // Reusing chat's decision function keeps the two doors on one answer instead
  // of a second payer rule that can drift.
  const billingIdentity = billingIdentityFor(executionRoute.effectiveProvider, executionRoute.effectiveModel, false);
  if (billingIdentity === null) {
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: "billing_unknown",
      routeId: `unbilled:${executionRoute.effectiveProvider}:${executionRoute.effectiveModel ?? ""}`,
      requested: { provider: requestedProvider, model: requestedModel, effort: reasoningEffort ?? null },
    });
  }
  return { ...executionRoute, billingIdentity };
}

const PAUSE_ACTIVE_SCHEDULE_SQL = `UPDATE scheduled_runs SET status = 'paused' WHERE id = $1 AND status = 'active'`;

/**
 * The team a fire bills and files its chat under: the project's team for a
 * project-bound schedule, else the schedule's own. A creator who can no longer
 * edit the project (e.g. a removed cross-team collaborator) pauses the schedule,
 * and so does a creator removed from the team of a schedule with no project.
 */
export async function resolveScheduleTeamId(pool: PgPool, schedule: ScheduledRunRow): Promise<string> {
  // An ownerless legacy row keeps answering to its own team, as before.
  if (!schedule.created_by) return schedule.team_id;
  if (!schedule.project_id) {
    const { rows } = await pool.query<{ member: boolean }>(`SELECT ${teamMembershipSql("$1", "$2")} AS member`, [
      schedule.team_id,
      schedule.created_by,
    ]);
    if (rows[0]?.member === true) return schedule.team_id;
    await pool.query(PAUSE_ACTIVE_SCHEDULE_SQL, [schedule.id]);
    throw new ForbiddenError("The schedule's creator is no longer in its team, so the schedule was paused.");
  }
  // The creator's standing in the project's team, so the shared policy sees the same
  // team role an interactive request from them would carry.
  const { rows } = await pool.query<{ user_role: string; team_id: string | null; team_role: string | null }>(
    `SELECT u.role AS user_role, m.team_id, m.role AS team_role
       FROM users u
       LEFT JOIN projects p ON p.id = $1
       LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = p.team_id
      WHERE u.id = $2`,
    [schedule.project_id, schedule.created_by],
  );
  const creator = rows[0];
  const access = creator
    ? await resolveProjectAccess(pool, schedule.project_id, {
        userId: schedule.created_by,
        userRole: creator.user_role,
        teamId: creator.team_id,
        teamRole: creator.team_role,
      })
    : null;
  if (access && accessRoleAllows(access.role, "edit")) return access.teamId;
  await pool.query(PAUSE_ACTIVE_SCHEDULE_SQL, [schedule.id]);
  throw new ForbiddenError("The schedule's creator can no longer edit its project, so the schedule was paused.");
}

/**
 * The team a fire is admitted against: the team its turn will be billed to. A fire into
 * the schedule's chat pays like any turn its creator sends there (`turn_payer_team_id`).
 * A first fire, with no chat yet, pays as its creator's work in the project does
 * (`project_payer_team_id`, migration 429): a platform admin's or a designer's own team,
 * else the project's. Migration 382's trigger files a designer's new chat under that same
 * team, so the fire answers to it from the start.
 *
 * A rule that names no team is an answer, not a miss: a platform admin with no team of their
 * own is admitted on their own account, never moved onto `billingTeamId` (#4594). Only a
 * missing row (no chat, no project) falls back to it.
 */
async function scheduleFirePayer(
  pool: PgPool,
  schedule: ScheduledRunRow,
  billingTeamId: string,
): Promise<{ teamId: string } | { teamId: null; creator: string }> {
  const creator = schedule.created_by;
  if (!creator) return { teamId: billingTeamId };
  const { rows } = schedule.task_id
    ? await pool.query<{ team_id: string | null }>(
        `SELECT ${turnPayerTeamIdSql("t", "$2::uuid")}::text AS team_id FROM tasks t WHERE t.id = $1`,
        [schedule.task_id, creator],
      )
    : schedule.project_id
      ? await pool.query<{ team_id: string | null }>(
          "SELECT project_payer_team_id($1::uuid, $2::uuid)::text AS team_id",
          [schedule.project_id, creator],
        )
      : { rows: [] };
  if (!rows[0]) return { teamId: billingTeamId };
  return rows[0].team_id ? { teamId: rows[0].team_id } : { teamId: null, creator };
}

/**
 * The stored decision, replayed — never re-resolved.
 *
 * This is what #1797 criterion 5 asks a schedule for: the route was decided
 * once, when the user authored the selection, and a fire replays it. It
 * revalidates the dynamic facts the issue lists — provider enablement, auth,
 * runtime, filesystem authority, tools — and refuses with a typed unavailable
 * when they no longer hold. It never asks the resolver for a second answer, and
 * there is no branch in it that can produce a substitute route.
 */
async function replayStoredRoute(
  deps: ScheduledTurnDeps,
  schedule: ScheduledRunRow,
  decision: RouteDecisionV1,
  managedCodexRoute: boolean,
) {
  // Creation resolves with no alternative, so a decision whose effective
  // provider differs from the requested one carries a substitution this path
  // was never built to replay. Refuse rather than guess which side to run.
  if (decision.effective.provider !== decision.requested.provider) {
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: "no_exact_equivalent",
      routeId: decision.routeId,
      requested: decision.requested,
    });
  }
  const facts = await creationRouteFacts(deps.pool, {
    provider: decision.effective.provider,
    projectId: schedule.project_id ?? null,
    managedCodexRoute,
  });
  const revalidated = revalidateRouteDecision(decision, facts);
  if (revalidated.outcome !== "admitted") throw new RouteUnavailableError(revalidated);
  // The admitted branch used to drop `revalidated.decision` on the floor, so the
  // schedule-fire gate produced no record at all: a refusal was loud and an
  // acceptance was silent. The fire's task exists on a recurring schedule, but
  // its session and user message do not yet — those keys arrive on the worker's
  // own `route_accepted` for the same route id, which is what joins the two.
  recordSandboxLifecycle(
    "route_accepted",
    {
      sessionId: null,
      taskId: schedule.task_id,
      turnId: null,
      routeId: revalidated.decision.routeId,
      provider: decision.effective.provider,
      model: decision.requested.model,
      runtime: facts.runtime,
      runtimeBackend: null,
    },
    { gate: "schedule_fire", scheduled_run_id: schedule.id },
  );
  if (decision.effective.provider === "cursor") await assertCursorTurnAllowed(deps.pool);
  assertSupportedModel(decision.requested.model, decision.effective.provider);
  return {
    requestedProvider: decision.requested.provider,
    requestedModel: decision.requested.model,
    effectiveProvider: decision.effective.provider,
    effectiveModel: decision.requested.model,
    reason: decision.reason,
    // The payer the decision was ADMITTED with, not one re-derived now. A
    // replay that recomputed it could bill a fire to a different account than
    // the schedule was created against, which is the same class of silent
    // substitution the stored decision exists to prevent.
    billingIdentity: decision.requirements.billingIdentity,
  };
}

/**
 * The exact decision a retired schedule's successor runs on, or a typed refusal
 * when the successor cannot be routed — the fire fails with the reason instead
 * of running a route the user never chose.
 */
async function resolveSuccessorDecision(
  deps: ScheduledTurnDeps,
  schedule: ScheduledRunRow,
  selection: {
    provider: ScheduledRunRow["provider"];
    model: string;
    effort: string | null;
    managedCodexRoute: boolean;
  },
): Promise<RouteDecisionV1> {
  const resolved = await resolveScheduleRoute(deps.pool, { ...selection, projectId: schedule.project_id ?? null });
  if (resolved.outcome !== "decided") {
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: resolved.reason,
      routeId: resolved.routeId,
      requested: resolved.requested,
    });
  }
  return resolved;
}

export async function startScheduledTurn(
  deps: ScheduledTurnDeps,
  schedule: ScheduledRunRow,
  options: { scheduledRunExecutionId?: string } = {},
): Promise<ScheduledTurnResult> {
  const seedWorkspace = deps.seedWorkspace ?? seedWorkspaceFromTask;
  const claim = deps.claimSession ?? claimAgentSessionForTurn;
  // A schedule stored before the catalog owned admission can hold a pair the
  // catalog now refuses. Left active it would fail once per recurrence forever:
  // the daemon advances `next_run_at` before this throws, records the failed
  // execution, and comes back at the next window to fail identically.
  //
  // Pause it instead, on the status the schedule already has. The refusal still
  // throws, so the failed execution is recorded exactly as before and the user
  // sees why — but a schedule that cannot be routed stops asking.
  let scheduleModelConfig: ReturnType<typeof normalizeScheduleModelConfig>;
  try {
    scheduleModelConfig = normalizeScheduleModelConfig({
      provider: schedule.provider,
      model: schedule.model ?? undefined,
      reasoningEffort: schedule.reasoning_effort ?? undefined,
      allowReplayOnlyModel: true,
    });
  } catch (error) {
    if (error instanceof ValidationError) await deps.pool.query(PAUSE_ACTIVE_SCHEDULE_SQL, [schedule.id]);
    throw error;
  }
  const billingTeamId = await resolveScheduleTeamId(deps.pool, schedule);
  const payer = await scheduleFirePayer(deps.pool, schedule, billingTeamId);
  const payerTeamId = payer.teamId;

  // The quota is answered before the allowlist and route checks, and before
  // anything is created or claimed. A Free member of a per-member team has
  // their fire skipped, not failed: the schedule keeps its cadence and runs
  // again once the owner gives them a plan. Every other refusal still throws.
  let studioMediaPolicy: StudioMediaPolicy | undefined;
  try {
    studioMediaPolicy = await authorizeStudioMediaPolicy(
      deps.billingService,
      schedule.created_by,
      payerTeamId,
      schedule.task_id ?? null,
    );
  } catch (err) {
    if (err instanceof QuotaRefusedError && err.blockReason === "no_plan") {
      log.info("schedule fire skipped — no plan", { schedule_id: schedule.id, task_id: schedule.task_id });
      return { status: "no_plan", taskId: schedule.task_id ?? null, sessionId: null, messageId: null, refusal: err };
    }
    throw err;
  }
  const { provider: requestedProvider, model: requestedModel, reasoningEffort } = scheduleModelConfig;

  // The team's model allowlist, enforced at FIRE time and not only when the
  // schedule was created.
  //
  // This path does not go through `admitTaskTurnRoute` — it resolves its own
  // Cursor-first route below — so the chat door's check does not cover it.
  // Without this the control had a standing bypass: create a schedule on an
  // expensive model, have the owner restrict the team afterwards, and the
  // schedule keeps firing the forbidden model forever. It is checked before the
  // stored-decision replay branch for the same reason, since a replay would
  // otherwise carry the original selection straight past the allowlist.
  //
  // Judged on the REQUESTED selection, exactly as the chat door judges it, so
  // the two doors cannot disagree about what a person asked for. Keyed on the
  // team that pays for the fire (never the nullable `created_by`), so a row
  // whose creator is gone still answers to its team's policy; a creator who is
  // still there is also held to their own list in that team.
  // A payer with no team is held to their own account's list, as at the chat door.
  const modelAllowlist =
    payer.teamId === null
      ? await readTeamModelAllowlist(deps.pool, payer.creator)
      : await readTeamModelAllowlistForTeam(deps.pool, payer.teamId, schedule.created_by ?? null);
  assertModelAllowedForTeam(modelAllowlist, requestedModel);
  // A creator on a free trial runs up to its tier ceiling, checked at fire like
  // the allowlist: a schedule saved before the trial still holds its old tier.
  admitTrialEffort(
    await readTrialModelPolicy(deps.pool, schedule.created_by ?? null),
    requestedModel,
    reasoningEffort as StudioEffort | undefined,
  );
  // The schedule's prompt can open with Fusion tags, whose children run models
  // of their own — judged here exactly as the chat door judges them.
  const fusionPanel = planFusionPanel(schedule.prompt);
  assertFusionPanelAllowed(modelAllowlist, fusionPanel);

  const managedCodexRoute =
    requestedProvider === "codex" &&
    schedule.created_by !== null &&
    isManagedCodexRoute(await loadUserCodexRoute(deps.pool, schedule.created_by, payerTeamId));
  // A present-but-unreadable decision throws here, before anything is claimed
  // or enqueued. `null` is a legacy row created before the contract, and it
  // resolves exactly as it did before.
  //
  // A schedule saved on a model that has since retired fires as its successor
  // (normalizeScheduleModelConfig), so its stored decision describes a model
  // that no longer runs. The fire resolves the successor's exact decision the
  // way creation would — no Cursor-first substitution, no change of payer —
  // and replays that, and it is bound to the execution below so the worker
  // revalidates this fire against a receipt that describes it.
  const retired = scheduleModelRetired(schedule);
  const storedDecision = retired
    ? await resolveSuccessorDecision(deps, schedule, {
        provider: requestedProvider,
        model: requestedModel,
        effort: reasoningEffort ?? null,
        managedCodexRoute,
      })
    : parseStoredRouteDecision(schedule.route_decision);
  // The parser proves the decision is well FORMED. It cannot prove the decision
  // still describes THIS schedule: `route_decision` is a JSONB blob and the
  // provider/model/reasoning_effort columns beside it are a separate value, so
  // a decision that no longer matches its own row would otherwise execute its
  // own tuple — `replayStoredRoute` reads provider and model straight off it,
  // and revalidation fetches facts FOR that provider, making the check
  // self-consistent by construction.
  //
  // `scheduling-service.ts` writes columns and decision together, so no in-app
  // path produces the mismatch today; a backfill, a restore, or a second writer
  // could. Binding the replay to the row's own selection is what makes "the
  // route was decided once, when the user chose it" true of the ROW rather than
  // true of a blob that claims to be it.
  if (
    storedDecision &&
    !decisionMatchesSelection(storedDecision, {
      provider: requestedProvider,
      model: requestedModel,
      effort: (reasoningEffort ?? null) as StudioEffort | null,
    })
  ) {
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: "no_exact_equivalent",
      routeId: storedDecision.routeId,
      requested: storedDecision.requested,
    });
  }
  const executionRoute = storedDecision
    ? await replayStoredRoute(deps, schedule, storedDecision, managedCodexRoute)
    : await resolveScheduledExecutionRoute(
        deps,
        schedule,
        requestedProvider,
        requestedModel,
        reasoningEffort as AgentReasoningEffort | undefined,
        managedCodexRoute,
      );
  if (retired && storedDecision && options.scheduledRunExecutionId) {
    await bindExecutionRouteDecision(deps.pool, options.scheduledRunExecutionId, storedDecision);
  }
  const provider = executionRoute.effectiveProvider;
  const model = executionRoute.effectiveModel;
  // Schedules never run on personal credentials, so the judge may always escalate.
  assertFusionSynthesizerAllowed(modelAllowlist, fusionPanel, {
    provider,
    model,
    reasoningEffort: reasoningEffort as AgentReasoningEffort | undefined,
  });

  // First fire: create the schedule's persistent task. Attribution lives on the
  // task row (team_id + created_by); the schedule's creator owns the chat.
  const taskId =
    schedule.task_id ??
    (
      await deps.taskStore.create({
        title: schedule.title,
        description: schedule.prompt,
        teamId: billingTeamId,
        createdBy: schedule.created_by ?? undefined,
        projectId: schedule.project_id ?? undefined,
      })
    ).id;

  const artifactsRoot = deps.artifactsRoot ?? resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
  const cwdPath = await resolveWorkspacePathForTask(deps.pool, taskId, artifactsRoot);
  const turnId = randomUUID();
  const claimed = await claim(deps.pool, { taskId, provider, cwdPath, artifactsRoot, turnId });
  if (claimed.expiredCompactionEvent) {
    try {
      deps.bus.publish(claimed.expiredCompactionEvent);
    } catch {
      // Already committed with the provider switch; transcript replay repairs fan-out.
    }
  }
  if (claimed.alreadyRunning) {
    log.info("schedule fire skipped — session busy", { schedule_id: schedule.id, task_id: taskId });
    return { taskId, sessionId: null, messageId: null, status: "busy" };
  }
  const session = claimed.session;

  try {
    await seedWorkspace(deps.pool, {
      taskId,
      sessionId: session.id,
      cwdPath: session.cwd_path,
      artifactsRoot,
      fallbackBrief: schedule.prompt,
    });
    const envelope = await appendAndPublishUserMessage({
      store: deps.store,
      bus: deps.bus,
      sessionId: session.id,
      content: schedule.prompt,
      author: {
        id: schedule.created_by ?? "scheduled-run",
        email: "",
        name: "Scheduled run",
        avatarUrl: null,
      },
      skills: [],
      attachments: [],
      // Decided from the same snapshot as `schedule.prompt` above, so this fire's
      // words and its apps verdict always belong together.
      scheduledFire: { appsEnabled: scheduledFireUsesCreatorApps(schedule) },
      executionContext: {
        provider,
        ...(model ? { model } : {}),
        [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: executionRoute.requestedProvider,
        ...(executionRoute.requestedModel
          ? { [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]: executionRoute.requestedModel }
          : {}),
        [AGENT_MESSAGE_ROUTING_REASON_FIELD]: executionRoute.reason,
        [AGENT_MESSAGE_BILLING_IDENTITY_FIELD]: executionRoute.billingIdentity,
        ...(reasoningEffort ? { reasoningEffort: reasoningEffort as AgentReasoningEffort } : {}),
        ...(studioMediaPolicy ? { studioMediaPolicy } : {}),
        // The team this fire was admitted against; the turn's usage is billed there.
        ...admittedPayerTeam(payerTeamId),
      },
      messageId: turnId,
    });
    await publishQueuedLifecycle({ store: deps.store, bus: deps.bus, sessionId: session.id, afterSeq: envelope.seq });
    await deps.queue.enqueueAgentTurn({
      sessionId: session.id,
      taskId,
      messageId: envelope.id,
      // A Stop pressed while this fire waits, or that crashes it before the
      // provider runs, cancels it like any accepted message (queued-delivery-guard.ts).
      acceptedAtStopGeneration: agentSessionStopGeneration(session),
      ...(schedule.created_by ? { actorUserId: schedule.created_by } : {}),
      model,
      reasoningEffort: reasoningEffort as AgentReasoningEffort | undefined,
      scheduledRunExecutionId: options.scheduledRunExecutionId,
      scheduledRunExecutionProvider: provider,
    });
    return { taskId, sessionId: session.id, messageId: envelope.id, status: "queued" };
  } catch (err) {
    await (deps.releaseClaim ?? releaseAgentSessionTurnClaim)(deps.pool, claimed.releaseToken).catch(() => {});
    throw err;
  }
}

/** A reserved fire: a schedule + the pending execution row id for this window. */
export interface ClaimedFireInput {
  schedule: ScheduledRunRow;
  executionId: string;
  /** True when reserving the fire bumped `run_count` (the cron claim does; run-now does not). */
  countedRun?: boolean;
}

/** Methods of the scheduling store that recording a fire outcome needs. */
type FireRecorder = Pick<
  SchedulingStore,
  "markExecutionEnqueued" | "skipExecutionAndRefund" | "attachTask" | "completeExecution"
>;

type DispatchedFire = { status: "queued" } | { status: "busy" } | { status: "no_plan"; refusal: QuotaRefusedError };

/**
 * Fire a reserved execution and record its outcome — the shared post-fire path
 * for BOTH the cron daemon and POST /scheduled-runs/:id/run-now (so the
 * enqueue/skip/attach/fail bookkeeping lives in one place, §7/§14). On a thrown
 * error it marks the execution failed and rethrows so the caller can decide
 * whether to isolate (daemon) or surface (run-now).
 */
export async function dispatchClaimedFire(
  turnDeps: ScheduledTurnDeps,
  recorder: FireRecorder,
  fire: ClaimedFireInput,
  runTurn: typeof startScheduledTurn = startScheduledTurn,
): Promise<DispatchedFire> {
  try {
    const res = await runTurn(turnDeps, fire.schedule, { scheduledRunExecutionId: fire.executionId });
    if (res.status === "no_plan") {
      // Skipped, never failed or paused, and the run the claim counted is
      // given back so a `max_runs` schedule does not run out while Free. One
      // store call, so the skip and the refund cannot land apart — and because
      // nothing follows it inside this `try`, the catch below cannot overwrite
      // a recorded skip with `failed` either.
      await recorder.skipExecutionAndRefund(
        fire.executionId,
        SCHEDULE_SKIP_REASON_NO_PLAN,
        fire.countedRun ? fire.schedule.id : null,
      );
      return { status: "no_plan", refusal: res.refusal };
    }
    if (res.status === "queued") {
      await recorder.markExecutionEnqueued(fire.executionId, {
        taskId: res.taskId,
        messageId: res.messageId,
        agentSessionId: res.sessionId,
      });
      if (!fire.schedule.task_id) await recorder.attachTask(fire.schedule.id, res.taskId);
      log.info("schedule fired", logEvent("schedule.fired", { schedule_id: fire.schedule.id, task_id: res.taskId }));
      return { status: "queued" };
    }
    await recorder.skipExecutionAndRefund(fire.executionId, "target session already running", null);
    return { status: "busy" };
  } catch (err) {
    await recorder.completeExecution(fire.executionId, { status: "failed", error: String(err) }).catch(() => {});
    throw err;
  }
}
