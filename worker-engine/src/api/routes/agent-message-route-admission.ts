/**
 * Route admission for POST /agent/message: gather the dynamic facts, decide one
 * provider/model, and refuse before anything is queued.
 *
 * Extracted from the route handler, which had grown past 2,000 lines with this
 * decision inlined among quota, attachment, and persistence concerns. Keeping
 * it there meant the one place that decides what actually runs was the hardest
 * place to read. The scheduler and Fusion already reach the same policy through
 * `resolveCursorFirstExecutionRoute`; this gives the chat path an owner too.
 *
 * The probes stay caller-injected so this module performs no I/O of its own
 * beyond the ones it is handed, and so tests can drive every branch without a
 * database.
 */

import { assertFusionPanelAllowed, assertFusionSynthesizerAllowed } from "@/agent/agent-call/fusion-model-allowlist.ts";
import { planFusionPanel } from "@/agent/agent-call/fusion-synthesis.ts";
import { assertRequestedEffortSupported } from "@/agent/model-capabilities/admission.ts";
import { capabilityRow, runnableModelId } from "@/agent/model-capabilities/catalog.ts";
import { type RouteFacts, resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import { assertModelAllowedForTeam, type TeamModelAllowlist } from "@/agent/model-capabilities/team-model-allowlist.ts";
import type { BillingIdentity, RouteDecisionV1, StudioEffort } from "@/agent/model-capabilities/types.ts";
import {
  isAgentModelEnabledForUser,
  isAgentProviderEnabledForUser,
  parseStoredAgentModelToggles,
} from "@/agent/provider-auth/model-toggles.ts";
import {
  PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL,
  pickProviderAuthAccount,
  type SelectionAccountCandidate,
} from "@/agent/provider-auth/selection.ts";
import { type CursorFirstExecutionRoute, resolveCursorFirstExecutionRoute } from "@/agent/providers/cursor/routing.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { assertSelectableModel, assertSupportedModel, DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION,
  type ProviderAuthSelectionReason,
  type ProviderConnectionKind,
  type ProviderSubscriptionProvider,
  providerSubscriptionFlags,
} from "@/integrations/provider-subscription-contract.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export interface RouteAdmissionProbes {
  /**
   * Which active personal credential applies, or null. Only Claude and Codex have
   * them. The kind matters to the Fusion judge: the loop never escalates a turn on
   * the person's own subscription, but does escalate one on their custom proxy.
   */
  resolvePersonalCandidate(
    provider: "claude" | "codex",
    model: string | undefined,
  ): Promise<ProviderConnectionKind | null>;
  /** Whether this turn runs in an isolated runtime Cursor cannot be routed into. */
  isTurnIsolated(): Promise<boolean>;
  /** Operational cooldown or unavailable runtime. */
  isCursorSuppressed(): Promise<boolean>;
  /** Reconciled Cursor spend against the monthly cap. */
  isCursorBudgetExceeded(): Promise<boolean>;
  /** Studio-only MCP requirements, resolved once the Cursor candidacy is known. */
  resolveNativeMcpRequirements(cursorCanRoute: boolean):
    | {
        requiresNativeMediaTools: boolean;
      }
    | Promise<{
        requiresNativeMediaTools: boolean;
      }>;
  /** Feature-gate + spend cap guard for an effective Cursor route. */
  assertCursorTurnAllowed(): Promise<void>;
  /**
   * The team owner's model allowlist, or null when the team has not set one.
   *
   * A probe rather than a parameter because it is live DB state, and it is read
   * here rather than trusted from the caller for the same reason every other
   * authority on this boundary is: a client must not be able to tell the server
   * which models its team permits.
   */
  readTeamModelAllowlist(): Promise<TeamModelAllowlist>;
  /**
   * The dynamic facts the route decision is judged against, for the provider
   * that will actually run and with the personal-credential answer this
   * boundary already computed. Probed last, because the provider is not known
   * until routing has settled.
   */
  resolveRouteFacts(provider: AgentProviderId, personalCredentialsActive: boolean): Promise<RouteFacts>;
}

export interface RouteAdmissionInput {
  requestedProvider: AgentProviderId;
  requestedModel: string | undefined;
  reasoningEffort: AgentReasoningEffort | undefined;
  /** Retries and explicit provider/auth choices keep their recorded route. */
  bindingLocked: boolean;
  /** An inherited historical turn may keep an executable replay-only catalog model. */
  allowReplayOnlyModel: boolean;
  /** A typed Cursor failure makes the next explicit retry use the native selection. */
  cursorOperationalFallback: boolean;
  routingEnabled: boolean;
  cursorEnabled: boolean;
  cursorRouteInIsolatedRuntimes: boolean;
  /**
   * The text the turn will run, which can open with Fusion tags that start
   * child agents on models of their own. `null` only for a door whose prompt
   * the server writes (it never opens with a tag) or that runs no Fusion.
   */
  fusionPrompt: string | null;
  probes: RouteAdmissionProbes;
}

export interface AdmittedRoute {
  provider: AgentProviderId;
  effectiveModel: string | undefined;
  executionRoute: CursorFirstExecutionRoute;
  /**
   * Which account pays for this turn, decided here rather than inferred later.
   *
   * It cannot be read back off the effective model alone: the same native model
   * bills to Studio's key or to the user's own subscription depending on a fact
   * — whether personal credentials applied — that only this boundary knows. A
   * reader that guessed from the model id would report Studio as the payer for
   * every personally-funded turn.
   */
  billingIdentity: BillingIdentity;
  /**
   * The immutable decision this turn is admitted with, to be persisted on the
   * message before it is enqueued and replayed — never re-resolved — after.
   */
  decision: RouteDecisionV1;
}

/**
 * The payer for an admitted turn.
 *
 * Order matters and is not arbitrary. The user's own provider account wins
 * outright: the turn runs on that account, so neither Studio's key nor Cursor's
 * team plan is charged, whatever the model is. A Cursor route bills to the
 * Cursor team plan. Everything else takes the catalog's declared payer for the
 * token that actually ran, so this never becomes a second hand-kept list — and
 * falls back to Studio's own key only when the effective model is absent, which
 * is the same default the turn itself runs under.
 *
 * The last argument is deliberately the CREDENTIAL fact, not the routing one. A
 * locked binding — a retry, an explicit Studio auth override, an explicit Cursor
 * selection — forecloses Cursor-first routing and nothing else; `agent-worker.ts`
 * still offers a locked retry to personal auth and resolves it onto
 * `user_subscription`. Handed the routing answer instead, this wrote
 * `studio_native_key` onto the transcript of every retry Studio's key never paid
 * for. (A locked binding also keeps the route native, so `provider === "cursor"`
 * and an active personal credential cannot co-occur.)
 *
 * `null` means the payer is genuinely unknown: a model IS running and the
 * catalog has no row declaring who pays for it. That used to coalesce to
 * `studio_native_key`, which quietly asserted Studio was charged for a token
 * the contract does not know — the exact kind of invented fact this contract
 * exists to eliminate, and the one state `billing_unknown` was reserved for.
 * Every currently supported model has a row, so this is a guard against a
 * future model reaching dispatch before its catalog row does, not a live bug.
 */
export function billingIdentityFor(
  provider: AgentProviderId,
  effectiveModel: string | undefined,
  personalCredentialsActive: boolean,
): BillingIdentity | null {
  if (personalCredentialsActive) return "personal_subscription";
  if (provider === "cursor") return "cursor_team";
  if (effectiveModel === undefined) return "studio_native_key";
  return capabilityRow(effectiveModel)?.billingIdentity ?? null;
}

/**
 * Resolve and admit one route, or throw before the turn is queued.
 *
 * Order matters: the effort/model pair is rejected FIRST, so an inadmissible
 * selection never reaches a personal-credential lookup, an isolation probe, or
 * a spend query. A request that cannot run should not cost anything to refuse.
 */
export async function admitAgentTurnRoute(request: RouteAdmissionInput): Promise<AdmittedRoute> {
  // A stored, inherited or stale-client pick of a retired model runs as its
  // successor, so every check below judges the model that will actually run.
  const input: RouteAdmissionInput =
    request.requestedModel === undefined
      ? request
      : { ...request, requestedModel: runnableModelId(request.requestedModel) };
  if (input.allowReplayOnlyModel) {
    assertSupportedModel(input.requestedModel, input.requestedProvider);
  } else {
    assertSelectableModel(input.requestedModel, input.requestedProvider);
  }
  assertRequestedEffortSupported(input.requestedModel, input.requestedProvider, input.reasoningEffort);

  // The team's own ceiling on which models may run, checked here so it lands in
  // the same place as every other reason a turn is refused before it costs
  // anything: after the catalog says the selection is real, and before a
  // credential lookup, an isolation probe or a spend query.
  //
  // The REQUESTED selection is what is judged, resolved through the provider
  // default when the turn named no model — otherwise omitting the field would
  // bypass the allowlist entirely. It is deliberately NOT the post-routing
  // effective model: Cursor-first routing can move a permitted native selection
  // onto a Cursor lane, and refusing a person for a decision the server made on
  // their behalf would be unexplainable to them.
  const teamModelAllowlist = await input.probes.readTeamModelAllowlist();
  assertModelAllowedForTeam(
    teamModelAllowlist,
    input.requestedModel ?? DEFAULT_MODEL_BY_PROVIDER[input.requestedProvider],
  );
  // Fusion children run models of their own, so they answer to the same list.
  const fusionPanel = input.fusionPrompt === null ? null : planFusionPanel(input.fusionPrompt);
  assertFusionPanelAllowed(teamModelAllowlist, fusionPanel);

  // Two different questions, and collapsing them is a bug.
  //
  // "Can the user's own provider account take this turn?" is a fact about
  // CREDENTIALS. "Should this turn go native rather than to Cursor because a
  // personal account took it?" is a ROUTING choice, and a locked binding — a
  // retry, an explicit Studio auth override, an explicit Cursor selection —
  // forecloses that choice. A locked binding does not make the credential
  // vanish: `agent-worker.ts` still offers a retry to personal auth
  // (`personalAuthEligible` has no bindingLocked term). Asking only the routing
  // question and reusing its answer as the credential fact refused every retry
  // of a personally funded turn on a deployment holding no Studio key.
  const personalConnection =
    input.requestedProvider === "claude" || input.requestedProvider === "codex"
      ? await input.probes.resolvePersonalCandidate(input.requestedProvider, input.requestedModel)
      : null;
  const personalCredentialsEligible = personalConnection !== null;
  const personalSubscriptionActive = !input.bindingLocked && personalCredentialsEligible;

  const cursorCandidate =
    !input.bindingLocked && !personalSubscriptionActive && input.routingEnabled && input.cursorEnabled;
  const isolated =
    cursorCandidate && !input.cursorRouteInIsolatedRuntimes ? await input.probes.isTurnIsolated() : false;
  const cursorSuppressed = cursorCandidate && (isolated || (await input.probes.isCursorSuppressed()));
  const cursorBudgetExceeded =
    cursorCandidate && !cursorSuppressed ? await input.probes.isCursorBudgetExceeded() : false;
  const cursorCanRoute = cursorCandidate && !cursorSuppressed && !cursorBudgetExceeded;

  const executionRoute = await resolveCursorFirstExecutionRoute({
    requestedProvider: input.requestedProvider,
    requestedModel: input.requestedModel,
    reasoningEffort: input.reasoningEffort,
    defaultModelForProvider: (candidate) => DEFAULT_MODEL_BY_PROVIDER[candidate],
    routingEnabled: input.routingEnabled,
    cursorEnabled: input.cursorEnabled,
    cursorBudgetExceeded,
    ...(await input.probes.resolveNativeMcpRequirements(cursorCanRoute)),
    bindingLocked: input.bindingLocked,
    cursorOperationalFallback: input.cursorOperationalFallback,
    personalSubscriptionActive,
    cursorSuppressed,
  });

  const provider = executionRoute.effectiveProvider;
  const effectiveModel = executionRoute.effectiveModel;
  if (provider === "cursor") await input.probes.assertCursorTurnAllowed();
  assertSupportedModel(effectiveModel, provider);
  // The judge escalates from the root that will actually run; a turn on the
  // person's own subscription never escalates (`loop.ts` skips only
  // `user_subscription`), while one on their custom proxy does.
  if (personalConnection !== "subscription") {
    assertFusionSynthesizerAllowed(teamModelAllowlist, fusionPanel, {
      provider,
      model: effectiveModel,
      reasoningEffort: input.reasoningEffort,
    });
  }

  // The CREDENTIAL fact again, not the routing one. `personalSubscriptionActive`
  // answers "should this turn stay native rather than go to Cursor?", which a
  // locked binding answers on its own — it never moves who pays.
  const billingIdentity = billingIdentityFor(provider, effectiveModel, personalCredentialsEligible);
  if (billingIdentity === null) {
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: "billing_unknown",
      routeId: `unbilled:${provider}:${effectiveModel ?? ""}`,
      requested: {
        provider: input.requestedProvider,
        model: input.requestedModel ?? "",
        effort: input.reasoningEffort ?? null,
      },
    });
  }

  const decision = await admitRouteDecision(input, {
    provider,
    effectiveModel,
    // The CREDENTIAL fact, not the routing one: a locked binding still reaches
    // the user's own account at the worker, so refusing it here for want of a
    // Studio key would refuse a route that is genuinely available.
    personalCredentialsEligible,
    requested: {
      provider: executionRoute.requestedProvider,
      model: executionRoute.requestedModel ?? DEFAULT_MODEL_BY_PROVIDER[executionRoute.requestedProvider],
      effort: (input.reasoningEffort ?? null) as StudioEffort | null,
    },
  });

  return { provider, effectiveModel, executionRoute, billingIdentity, decision };
}

/**
 * The immutable decision behind an admitted chat turn, resolved once for the
 * route that is actually about to execute, or refused before anything is
 * queued.
 *
 * ## Why a retry does not replay its source's decision here
 *
 * #1797 also asks that a retry retain its decision rather than re-resolve, and
 * that is deliberately NOT done in this change. A retry sets `bindingLocked`,
 * which makes the router return the native requested route — while a retained
 * decision is matched on the REQUESTED tuple alone. A source turn that had been
 * transparently routed to Cursor therefore matches a retry that runs natively,
 * and its decision would be copied onto a turn that ran somewhere else: a
 * durable record asserting Cursor for a Claude turn. That is worse than having
 * no record, and it is the exact lie this contract exists to prevent.
 *
 * Retry identity is its own problem — the retry path keeps a separate notion of
 * provider, model and credential from admission's — and it gets its own change
 * with its own proof. Until then a retry resolves for the route it will really
 * run, so the record it persists is true even though it is freshly cut.
 */
async function admitRouteDecision(
  input: RouteAdmissionInput,
  settled: {
    provider: AgentProviderId;
    effectiveModel: string | undefined;
    /** Whether the user's own provider account can supply this turn's credential. */
    personalCredentialsEligible: boolean;
    requested: { provider: AgentProviderId; model: string; effort: StudioEffort | null };
  },
): Promise<RouteDecisionV1> {
  const facts = await input.probes.resolveRouteFacts(settled.provider, settled.personalCredentialsEligible);
  // A transparent Cursor route executes a DIFFERENT token than the one the user
  // selected, so it is offered to the resolver as an alternative and passes the
  // evidence gate or is refused. A native route offers none.
  const alternativeId = settled.provider !== settled.requested.provider ? (settled.effectiveModel ?? null) : null;
  const resolution = resolveRoute({ ...settled.requested, alternativeId, facts });
  if (resolution.outcome !== "decided") {
    throw new RouteUnavailableError({
      outcome: "unavailable",
      reason: resolution.reason,
      routeId: resolution.routeId,
      requested: resolution.requested,
    });
  }
  return resolution;
}

/* ---------------------------------------------------------------------------
 * Personal provider credentials
 *
 * Moved here from the route handler: whether a user's own Claude/Codex account
 * takes the turn is a route-admission question, and it was the largest single
 * block of admission logic still living in a 2,000-line request handler.
 * ------------------------------------------------------------------------ */

type NativeStudioFallbackReason = Extract<ProviderAuthSelectionReason, "provider_disabled" | "model_disabled">;

interface PersonalRouteResolution {
  candidate: SelectionAccountCandidate | null;
  nativeStudioFallbackReason: NativeStudioFallbackReason | null;
}

export async function resolvePersonalRoute(
  pool: PgPool,
  input: {
    actorUserId: string;
    provider: ProviderSubscriptionProvider;
    model: string;
    authSourceOverride?: "studio";
  },
): Promise<PersonalRouteResolution> {
  const flags = providerSubscriptionFlags();
  if (!flags.accountsEnabled || input.authSourceOverride === "studio") {
    return { candidate: null, nativeStudioFallbackReason: null };
  }

  const [accountsResult, togglesResult] = await Promise.all([
    pool.query<SelectionAccountCandidate>(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL, [input.actorUserId, input.provider]),
    pool.query<{ agent_model_toggles: unknown }>(`SELECT agent_model_toggles FROM users WHERE id = $1`, [
      input.actorUserId,
    ]),
  ]);
  const toggles = parseStoredAgentModelToggles(
    togglesResult.rows[0]?.agent_model_toggles ?? { providers: {}, models: {} },
  );
  const providerFeatureEnabled = input.provider === "claude" ? flags.claudeEnabled : flags.codexEnabled;
  const userProviderEnabled = isAgentProviderEnabledForUser(toggles, input.provider);
  const userModelEnabled = isAgentModelEnabledForUser(toggles, input.provider, input.model);
  // The account the worker decides this turn on: the first ready account in the
  // person's order, whatever placement the turn lands on. Admission does not
  // know the placement (the runtime is chosen when the worker picks the turn
  // up), and it does not need to: the acknowledgement only gates that account,
  // so a turn whose account lacks it keeps its native route and the worker
  // refuses it with the terms card naming the account, on any placement. Passing
  // over it here would route the turn by an account the worker never runs.
  const pick =
    providerFeatureEnabled && userProviderEnabled && userModelEnabled
      ? pickProviderAuthAccount(accountsResult.rows, input.provider, PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION)
      : null;
  return {
    candidate: pick?.account ?? null,
    nativeStudioFallbackReason: !userProviderEnabled
      ? "provider_disabled"
      : !userModelEnabled
        ? "model_disabled"
        : null,
  };
}
