/**
 * The one wiring of `admitAgentTurnRoute` to real Studio state, shared by every
 * HTTP door that starts a task turn.
 *
 * `agent-message-route-admission.ts` owns the DECISION and keeps its probes
 * caller-injected so it performs no I/O of its own. That is the right shape for
 * the policy, but it left the wiring — six probes over config, personal
 * credentials, runtime isolation, Cursor health and the spend ledger — inlined
 * in the `POST /agent/message` handler, where no second door could reach it.
 *
 * The result was the gap this module closes: comment Send-to-AI (single,
 * batched, and the legacy element-comment route) claimed a session and queued a
 * turn with NO admission at all, so a provider/model/effort selection that
 * `POST /agent/message` refuses could still reach a provider — and a Cursor
 * comment turn skipped `assertCursorTurnAllowed`, which documents itself as
 * "the single gate for firing a Cursor turn — shared by EVERY turn-entry path".
 *
 * Doors differ only in what they DECLARE (a chat turn can carry an image model,
 * a video selection, attachments and Skills; a comment carries none), so that
 * is the only thing this takes as input. Everything else is derived here, once.
 */

import { runnableModelId } from "@/agent/model-capabilities/catalog.ts";
import {
  readTeamModelAllowlist,
  readTeamModelAllowlistForTeam,
} from "@/agent/model-capabilities/team-model-allowlist.ts";
import { admitTrialEffort, readTrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import { isManagedCodexRoute, loadUserCodexRoute } from "@/agent/provider-auth/managed-codex-route.ts";
import {
  type NativeTaskMcpContext,
  NO_DECLARED_NATIVE_TASK_MCP_CONTEXT,
} from "@/agent/providers/cursor/native-task-context.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { creationRouteFacts } from "@/agent/route-facts.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import {
  type AdmittedRoute,
  admitAgentTurnRoute,
  resolvePersonalRoute,
} from "@/api/routes/agent-message-route-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import { assertCursorTurnAllowed, getCursorMonthlySpend } from "@/monitoring/cursor/cap.ts";
import { isCursorExecutionSuppressed, isTurnIsolated } from "@/monitoring/cursor/health.ts";
import {
  cursorMonthlyCapUsd,
  cursorProviderEnabled,
  cursorRouteInIsolatedRuntimes,
  cursorRoutingEnabled,
  loadConfigSafe,
} from "@/shared/config.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export interface TaskTurnAdmissionInput {
  /** Whose personal Claude/Codex credentials may apply to this turn. */
  actorUserId: string;
  /** The task's team: it pays for the turn, so its model allowlist applies. */
  teamId: string | null;
  /** Decides runtime isolation; `null` for a task that owns no project. */
  projectId: string | null;
  requestedProvider: AgentProviderId;
  requestedModel?: string | undefined;
  reasoningEffort?: AgentReasoningEffort | undefined;
  /** Retries and explicit provider/auth choices keep their recorded route. */
  bindingLocked: boolean;
  /** An inherited turn may continue on an executable replay-only catalog model. */
  allowReplayOnlyModel?: boolean;
  /** A typed Cursor failure makes the next explicit retry use the native selection. */
  cursorOperationalFallback?: boolean;
  authSourceOverride?: "studio";
  /**
   * Media/Skill facts this turn DECLARES, already resolved by the caller.
   *
   * Passed as a value rather than a callback because it is a pure function of
   * the request the door received — a door with no picker (comment Send-to-AI)
   * declares none, and says so explicitly instead of omitting the input.
   */
  nativeMcpRequirements?: NativeTaskMcpContext;
  /** The text the turn will run, judged for Fusion tags; `null` for a server-written prompt. */
  prompt: string | null;
  /**
   * The server's verdict that this turn starts the person's free trial.
   *
   * The trial row is written only after every admission passed, so the first
   * turn of a trial would otherwise be admitted with no trial policy and no
   * trial-narrowed allowlist: the model and the tier it asked for would be
   * accepted, and the trial would pay for it. The verdict is the server's own
   * (`wouldStart` from the quota check), never a guess by the caller.
   */
  startsTrial?: boolean;
}

/**
 * Admit one task turn against live Studio state, or throw before anything is
 * claimed, persisted, queued, or charged.
 *
 * Returns the tier the turn runs at, which differs from the request only for a
 * free trial that named none (`admitTrialEffort` fills Medium); the caller
 * records that tier, not the request's.
 */
export async function admitTaskTurnRoute(
  pool: PgPool,
  input: TaskTurnAdmissionInput,
): Promise<AdmittedRoute & { reasoningEffort: AgentReasoningEffort | undefined }> {
  const nativeMcpRequirements = input.nativeMcpRequirements ?? NO_DECLARED_NATIVE_TASK_MCP_CONTEXT;
  // A free trial runs up to Medium: a higher tier is refused here, before any
  // other probe, and an omitted one runs at Medium. Judged on the model the
  // turn will request, resolved through the provider default like the allowlist.
  // A turn that STARTS the trial is judged by the policy too: its row does not
  // exist yet, and the row is what the policy reads.
  const reasoningEffort = admitTrialEffort(
    await readTrialModelPolicy(pool, input.actorUserId, input.startsTrial === true),
    runnableModelId(input.requestedModel ?? DEFAULT_MODEL_BY_PROVIDER[input.requestedProvider]),
    input.reasoningEffort,
  );
  const managedCodexRoute =
    input.requestedProvider === "codex" &&
    isManagedCodexRoute(await loadUserCodexRoute(pool, input.actorUserId, input.teamId));
  const route = await admitAgentTurnRoute({
    requestedProvider: input.requestedProvider,
    requestedModel: input.requestedModel,
    reasoningEffort,
    bindingLocked: input.bindingLocked || managedCodexRoute,
    allowReplayOnlyModel: input.allowReplayOnlyModel ?? false,
    cursorOperationalFallback: input.cursorOperationalFallback ?? false,
    routingEnabled: cursorRoutingEnabled(),
    cursorEnabled: cursorProviderEnabled(),
    cursorRouteInIsolatedRuntimes: cursorRouteInIsolatedRuntimes(),
    fusionPrompt: input.prompt,
    probes: {
      // Read here, never taken from the caller: a client must not be able to
      // tell the server which models its own team permits. A turn that starts
      // the trial is narrowed by the trial's models too, for the same reason
      // the policy above applies: the row does not exist yet.
      readTeamModelAllowlist: () =>
        input.teamId
          ? readTeamModelAllowlistForTeam(pool, input.teamId, input.actorUserId, input.startsTrial === true)
          : readTeamModelAllowlist(pool, input.actorUserId, input.startsTrial === true),
      // Personal credentials take precedence only for an interactive root. A
      // disabled/unavailable personal account returns no candidate and must
      // fall through to Cursor rather than forcing the native Studio key.
      resolvePersonalCandidate: async (candidateProvider, candidateModel) =>
        managedCodexRoute && candidateProvider === "codex"
          ? null
          : ((
              await resolvePersonalRoute(pool, {
                actorUserId: input.actorUserId,
                provider: candidateProvider,
                model: candidateModel ?? DEFAULT_MODEL_BY_PROVIDER[candidateProvider],
                ...(input.authSourceOverride ? { authSourceOverride: input.authSourceOverride } : {}),
              })
            ).candidate?.connection_kind ?? null),
      // The facts a decision is cut against. This boundary owns it for the same
      // reason it owns the other probes: every turn-entry door must judge a
      // route on the same evidence, or two doors admit differently.
      resolveRouteFacts: (candidateProvider, personalCredentialsActive) =>
        creationRouteFacts(pool, {
          provider: candidateProvider,
          projectId: input.projectId,
          personalCredentialsActive,
          managedCodexRoute,
        }),
      isTurnIsolated: () =>
        isTurnIsolated(pool, {
          projectId: input.projectId,
          useVercelSandbox: loadConfigSafe().useVercelSandbox === true,
        }),
      isCursorSuppressed: () => isCursorExecutionSuppressed(pool),
      isCursorBudgetExceeded: async () => (await getCursorMonthlySpend(pool, cursorMonthlyCapUsd())).exceeded,
      resolveNativeMcpRequirements: () => nativeMcpRequirements,
      assertCursorTurnAllowed: () => assertCursorTurnAllowed(pool),
    },
  });
  return { ...route, reasoningEffort };
}
