import { randomUUID } from "node:crypto";
import type { AgentModelToggles } from "@/agent/provider-auth/model-toggles.ts";
import { isAgentModelEnabledForUser, isAgentProviderEnabledForUser } from "@/agent/provider-auth/model-toggles.ts";
import type { PgPool } from "@/db/pool.ts";
import { customProxyEnabledForUserSql } from "@/integrations/custom-proxy-team-flag.ts";
import {
  PROVIDER_AUTH_SELECTION_REASONS,
  type ProviderAuthSelectionReason,
  type ProviderConnectionKind,
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionFlags,
  type ProviderSubscriptionProvider,
  type ProviderSubscriptionStatus,
  requiredProviderRiskAckVersion,
} from "@/integrations/provider-subscription-contract.ts";
import {
  normalizeLegacyProviderAccountFailures,
  normalizeLegacyProviderAccountRow,
  PROVIDER_SUBSCRIPTION_COMPATIBLE_LAST_ERROR_SQL,
  PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL,
} from "@/integrations/provider-subscription-legacy-compatibility.ts";
import type {
  ProviderAuthSelectionRow,
  ProviderSubscriptionStore,
} from "@/integrations/provider-subscription-store.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const PROVIDER_AUTH_SELECTION_SESSION_OPTION = "provider_auth_selection_id";
export const PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL = `SELECT account.id, account.user_id, account.provider, account.label,
       ${PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL} AS status, account.position, account.auth_epoch,
       account.risk_ack_version, ${PROVIDER_SUBSCRIPTION_COMPATIBLE_LAST_ERROR_SQL} AS last_error_code,
       account.cleanup_recovery_error_code, account.connection_kind
  FROM provider_subscription_accounts account
 WHERE account.user_id = $1
   AND account.provider = $2
   AND account.status <> 'revoked'
   AND (account.connection_kind <> 'custom_proxy' OR ${customProxyEnabledForUserSql("account.user_id")})
 ORDER BY account.position, account.id`;

export interface PersistedRootMessageRow {
  id: string;
  session_id: string;
  task_id: string;
  role: string;
  message_type: string;
  content: unknown;
}

export interface SelectionAccountCandidate {
  id: string;
  user_id: string;
  provider: ProviderSubscriptionProvider;
  label: string;
  status: ProviderSubscriptionStatus;
  position: number;
  auth_epoch: string;
  risk_ack_version: number;
  last_error_code: string | null;
  cleanup_recovery_error_code?: string | null;
  connection_kind: ProviderConnectionKind;
}

/** A sub-agent's request for its own proxy: the root turn's identity and eligibility, and the child's provider and model. */
export interface ChildProxyParams {
  messageId: string;
  sessionId: string;
  taskId: string;
  provider: ProviderSubscriptionProvider;
  model: string;
  personalAuthEligible: boolean;
  authSourceOverride?: "studio";
  managedCodexRoute?: boolean;
  /** Where the child's credential would materialize: the root turn's runtime. */
  runtimeBackendKind: RuntimeBackendKind;
}

export type ProviderAuthSelectionResolution =
  | { enabled: false; selection: null; actorUserId: null; resetProviderContinuity: false }
  | {
      enabled: true;
      selection: ProviderAuthSelectionRow | null;
      actorUserId: string | null;
      resetProviderContinuity: boolean;
      /** A reused personal selection whose account lacks the acknowledgement this placement requires. */
      riskAckRequired?: true;
      /**
       * The account a terms refusal is about: the first ready account in the
       * person's order (`pickProviderAuthAccount`), or a reused selection's own.
       * The chat card names it to its owner. Absent when no refusal applies.
       */
      riskAckAccountId?: string;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseJsonb(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/**
 * Who sent this message, read from the persisted row the API wrote with the
 * authenticated author. Null for anything that is not a user's own message.
 */
export async function loadPersistedRootAuthor(
  pool: PgPool,
  expected: { messageId: string; sessionId: string; taskId: string },
): Promise<{ userId: string } | null> {
  const result = await pool.query<PersistedRootMessageRow>(
    `SELECT am.id, am.session_id, s.task_id, am.role, am.message_type, am.content
       FROM agent_messages am
       JOIN agent_sessions s ON s.id = am.session_id
      WHERE am.id = $1 AND am.session_id = $2 AND s.task_id = $3`,
    [expected.messageId, expected.sessionId, expected.taskId],
  );
  return parsePersistedRootAuthor(result.rows[0] ?? null, expected);
}

/**
 * Turn roots a person sends: a chat message, or a question answer that queues
 * its own turn. Every other root (system continuations, notices) has no author
 * and stays unattributed. The usage reconcilers' SQL admits the same pair.
 */
export function parsePersistedRootAuthor(
  row: PersistedRootMessageRow | null,
  expected: { messageId: string; sessionId: string; taskId: string },
): { userId: string } | null {
  if (
    !row ||
    row.id !== expected.messageId ||
    row.session_id !== expected.sessionId ||
    row.task_id !== expected.taskId ||
    row.role !== "user"
  ) {
    return null;
  }
  const content = asRecord(parseJsonb(row.content));
  if (!content) return null;
  const personAuthored =
    row.message_type === "message"
      ? content.type === "message" && content.role === "user"
      : row.message_type === "agent_answer" && content.type === "agent_answer";
  if (!personAuthored) return null;
  const author = asRecord(content.author);
  const userId = author?.id;
  return typeof userId === "string" && UUID_PATTERN.test(userId) ? { userId } : null;
}

/**
 * The order a person's ready accounts are tried in. A turn that hits a provider
 * limit leaves its account `ready` with a `provider_limit` hint
 * (`runtime-store.ts#recordFailure`), because the limit lifts on the provider's
 * clock. Hinted accounts rank after the rest, so the next turn moves to another
 * account of the same provider without the person reordering anything. When
 * every ready account is hinted, the first in the person's order runs, since its
 * limit may have lifted. A successful turn clears the hint (`recordSuccess`), and
 * so does moving the account up in Agent Settings (`moveAccount`). Selection does
 * not read reset times: the usage snapshot behind Agent Settings is best-effort
 * and not available for every provider.
 *
 * Agent Settings' "In use" account (`provider-subscription-accounts.ts`) uses
 * this same order, so it names the account the next turn will run on.
 */
export function compareProviderAuthCandidates(
  a: Pick<SelectionAccountCandidate, "id" | "position" | "last_error_code">,
  b: Pick<SelectionAccountCandidate, "id" | "position" | "last_error_code">,
): number {
  const limited = (account: Pick<SelectionAccountCandidate, "last_error_code">) =>
    account.last_error_code === ProviderSubscriptionErrorCode.ProviderLimit ? 1 : 0;
  return limited(a) - limited(b) || a.position - b.position || a.id.localeCompare(b.id);
}

type ProviderAuthOrderFields = Pick<
  SelectionAccountCandidate,
  "id" | "provider" | "status" | "position" | "last_error_code" | "risk_ack_version"
>;

/**
 * The account a turn of this provider is decided on: the first ready account in
 * the person's order (`compareProviderAuthCandidates`). The acknowledgement a
 * placement requires is a gate on THAT account, never a reason to pass it over:
 * `riskAckRequired` means the turn refuses with the terms card naming it, rather
 * than running on the next account. Skipping it made the same accounts run on
 * different accounts on a Vercel Sandbox (v1) and on a persistent runner (v2):
 * on 2026-11-30 a person whose v1 custom proxy came first had his Agent37 turn
 * run on his second account, a subscription his organization blocks.
 */
export function pickProviderAuthAccount<T extends ProviderAuthOrderFields>(
  accounts: readonly T[],
  provider: ProviderSubscriptionProvider,
  riskAckVersion: number,
): { account: T; riskAckRequired: boolean } | null {
  const first = accounts
    .filter((account) => account.provider === provider && account.status === "ready")
    .sort(compareProviderAuthCandidates)[0];
  return first ? { account: first, riskAckRequired: first.risk_ack_version < riskAckVersion } : null;
}

export function chooseProviderAuthCandidate(input: {
  provider: ProviderSubscriptionProvider;
  model: string;
  providerEnabled: boolean;
  modelEnabled: boolean;
  accounts: readonly SelectionAccountCandidate[];
  riskAckVersion: number;
}): SelectionAccountCandidate | null {
  if (!input.providerEnabled || !input.modelEnabled) return null;
  const pick = pickProviderAuthAccount(input.accounts, input.provider, input.riskAckVersion);
  return pick && !pick.riskAckRequired ? pick.account : null;
}

export interface ProviderAuthSelectionMetrics {
  increment(name: "provider_auth_selection_total", labels: Readonly<Record<string, string>>): void;
}

function isProviderAuthSelectionReason(value: string | null): value is ProviderAuthSelectionReason {
  return typeof value === "string" && (PROVIDER_AUTH_SELECTION_REASONS as readonly string[]).includes(value);
}

/**
 * The row is keyed by session and message, so a redelivered or queued turn
 * reuses what its first attempt persisted, possibly on another placement or
 * under older terms. A personal row whose account is still ready on the same
 * auth epoch, and lacks only this placement's acknowledgement, is the terms
 * refusal. Every other change to the account (disabled, attention, reconnected,
 * revoked, gone) stays a `selection_stale` under the lock: accepting the terms
 * cannot repair it.
 */
export function reusedSelectionNeedsRiskAck(
  selection: { auth_source: string; account_id_snapshot: string | null; auth_epoch_snapshot: string | null },
  accounts: readonly SelectionAccountCandidate[],
  riskAckVersion: number,
): boolean {
  if (selection.auth_source === "studio" || !selection.account_id_snapshot) return false;
  const account = accounts.find((candidate) => candidate.id === selection.account_id_snapshot);
  return (
    account !== undefined &&
    account.status === "ready" &&
    account.auth_epoch === selection.auth_epoch_snapshot &&
    account.risk_ack_version < riskAckVersion
  );
}

export function providerAuthSelectionReason(input: {
  provider: ProviderSubscriptionProvider;
  personalAuthEligible: boolean;
  authSourceOverride?: "studio";
  providerEnabled: boolean;
  modelEnabled: boolean;
  accounts: readonly SelectionAccountCandidate[];
  candidate: SelectionAccountCandidate | null;
  /** `requiredProviderRiskAckVersion` for this turn's placement. */
  riskAckVersion: number;
}): ProviderAuthSelectionReason | null {
  if (input.candidate) return null;
  if (input.authSourceOverride === "studio") return "explicit_studio_retry";
  if (!input.personalAuthEligible) return "personal_auth_ineligible";
  if (!input.providerEnabled) return "provider_disabled";
  if (!input.modelEnabled) return "model_disabled";
  if (pickProviderAuthAccount(input.accounts, input.provider, input.riskAckVersion)?.riskAckRequired) {
    return "risk_ack_required";
  }
  const providerAccounts = input.accounts.filter((account) => account.provider === input.provider);
  const attentionReason = providerAccounts
    .filter((account) => account.status === "attention")
    .map((account) => account.last_error_code)
    .find(isProviderAuthSelectionReason);
  if (attentionReason) return attentionReason;
  if (providerAccounts.some((account) => account.status === "disabled")) return "provider_disabled";
  return "no_eligible_account";
}

export function createProviderAuthSelectionResolver(input: {
  pool: PgPool;
  store: Pick<ProviderSubscriptionStore, "createOrLoadSelection">;
  flags: () => ProviderSubscriptionFlags;
  loadToggles: (userId: string) => Promise<AgentModelToggles>;
  metrics?: ProviderAuthSelectionMetrics;
}) {
  async function loadCandidate(
    userId: string,
    provider: ProviderSubscriptionProvider,
    model: string,
    riskAckVersion: number,
    connectionKind?: ProviderConnectionKind,
  ) {
    await normalizeLegacyProviderAccountFailures(input.pool, { userId });
    const [accountsResult, toggles] = await Promise.all([
      input.pool.query<SelectionAccountCandidate>(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL, [userId, provider]),
      input.loadToggles(userId),
    ]);
    const flags = input.flags();
    const providerFlag = provider === "claude" ? flags.claudeEnabled : flags.codexEnabled;
    const accounts = accountsResult.rows
      .map(normalizeLegacyProviderAccountRow)
      .filter((account) => connectionKind === undefined || account.connection_kind === connectionKind);
    const providerEnabled = providerFlag && isAgentProviderEnabledForUser(toggles, provider);
    const modelEnabled = isAgentModelEnabledForUser(toggles, provider, model);
    const candidate = chooseProviderAuthCandidate({
      provider,
      model,
      providerEnabled,
      modelEnabled,
      accounts,
      riskAckVersion,
    });
    const pick = providerEnabled && modelEnabled ? pickProviderAuthAccount(accounts, provider, riskAckVersion) : null;
    const riskAckAccount = pick?.riskAckRequired ? pick.account : null;
    return { accounts, providerEnabled, modelEnabled, candidate, riskAckAccount };
  }

  async function resolve(params: {
    messageId: string;
    sessionId: string;
    taskId: string;
    provider: ProviderSubscriptionProvider;
    model: string;
    personalAuthEligible: boolean;
    authSourceOverride?: "studio";
    /** Server-pinned managed routing takes precedence over personal Codex accounts. */
    managedCodexRoute?: boolean;
    /** Where a selected credential would materialize; decides the acknowledgement it needs. */
    runtimeBackendKind: RuntimeBackendKind;
  }): Promise<ProviderAuthSelectionResolution> {
    const flags = input.flags();
    if (!flags.accountsEnabled) {
      return { enabled: false, selection: null, actorUserId: null, resetProviderContinuity: false };
    }

    const actor = await loadPersistedRootAuthor(input.pool, params);
    if (!actor) {
      input.metrics?.increment("provider_auth_selection_total", {
        provider: params.provider,
        source: "studio",
        reason: "actor_ineligible",
      });
      return { enabled: true, selection: null, actorUserId: null, resetProviderContinuity: false };
    }

    let candidate: SelectionAccountCandidate | null = null;
    let riskAckAccount: SelectionAccountCandidate | null = null;
    let accounts: SelectionAccountCandidate[] = [];
    let providerEnabled = false;
    let modelEnabled = false;
    const managedCodexRoute = params.provider === "codex" && params.managedCodexRoute === true;
    const riskAckVersion = requiredProviderRiskAckVersion(params.runtimeBackendKind);
    if (params.personalAuthEligible && params.authSourceOverride !== "studio" && !managedCodexRoute) {
      ({ accounts, providerEnabled, modelEnabled, candidate, riskAckAccount } = await loadCandidate(
        actor.userId,
        params.provider,
        params.model,
        riskAckVersion,
      ));
    }
    const selection = await input.store.createOrLoadSelection({
      agent_session_id: params.sessionId,
      message_id: params.messageId,
      provider: params.provider,
      auth_source: candidate
        ? candidate.connection_kind === "custom_proxy"
          ? "custom_proxy"
          : "user_subscription"
        : "studio",
      actor_user_id_snapshot: actor.userId,
      account_id_snapshot: candidate?.id ?? null,
      account_label_snapshot: candidate?.label ?? null,
      auth_epoch_snapshot: candidate?.auth_epoch ?? null,
      funding_source: candidate ? "personal_subscription" : "studio",
      // Managed routing excludes personal credentials; Studio selections require a reason.
      selection_reason: managedCodexRoute
        ? "personal_auth_ineligible"
        : providerAuthSelectionReason({
            provider: params.provider,
            personalAuthEligible: params.personalAuthEligible,
            authSourceOverride: params.authSourceOverride,
            providerEnabled,
            modelEnabled,
            accounts,
            candidate,
            riskAckVersion,
          }),
    });
    if (managedCodexRoute && (selection.auth_source !== "studio" || selection.funding_source !== "studio")) {
      throw new Error("Managed Codex route cannot reuse a personal authentication selection");
    }
    const riskAckRequired = reusedSelectionNeedsRiskAck(selection, accounts, riskAckVersion);
    // A fresh refusal names the gated account; a reused personal selection names its own.
    const riskAckAccountId = riskAckRequired
      ? (selection.account_id_snapshot ?? undefined)
      : selection.selection_reason === "risk_ack_required"
        ? riskAckAccount?.id
        : undefined;
    input.metrics?.increment("provider_auth_selection_total", {
      provider: params.provider,
      source: selection.auth_source,
      reason: !params.personalAuthEligible
        ? "personal_ineligible"
        : params.authSourceOverride === "studio"
          ? "explicit_fallback"
          : candidate
            ? "eligible"
            : "fallback",
    });
    const prior = await input.pool.query<{
      provider_session_id: string | null;
      applied_selection_id: string | null;
      auth_source: string | null;
      account_id_snapshot: string | null;
      auth_epoch_snapshot: string | null;
    }>(
      `SELECT s.provider_session_id,
              s.provider_options->>$2 AS applied_selection_id,
              applied.auth_source,
              applied.account_id_snapshot,
              applied.auth_epoch_snapshot
         FROM agent_sessions s
         LEFT JOIN provider_auth_selections applied
           ON applied.id::text = s.provider_options->>$2
          AND applied.agent_session_id = s.id
        WHERE s.id = $1`,
      [params.sessionId, PROVIDER_AUTH_SELECTION_SESSION_OPTION],
    );
    const previous = prior.rows[0];
    const resetProviderContinuity = Boolean(
      previous?.provider_session_id &&
        previous.applied_selection_id !== selection.id &&
        (previous.auth_source !== selection.auth_source ||
          previous.account_id_snapshot !== selection.account_id_snapshot ||
          previous.auth_epoch_snapshot !== selection.auth_epoch_snapshot),
    );
    if (resetProviderContinuity) {
      await input.pool.query(
        `UPDATE agent_sessions
            SET provider_session_id = NULL,
                codex_usage_cumulative = '{}'::jsonb,
                provider_options = jsonb_set(COALESCE(provider_options, '{}'::jsonb), ARRAY[$2], to_jsonb($3::text), true),
                updated_at = NOW()
          WHERE id = $1`,
        [params.sessionId, PROVIDER_AUTH_SELECTION_SESSION_OPTION, selection.id],
      );
    } else if (previous?.applied_selection_id !== selection.id) {
      await input.pool.query(
        `UPDATE agent_sessions
            SET provider_options = jsonb_set(
                  COALESCE(provider_options, '{}'::jsonb),
                  ARRAY[$2],
                  to_jsonb($3::text),
                  true
                ),
                updated_at = NOW()
          WHERE id = $1`,
        [params.sessionId, PROVIDER_AUTH_SELECTION_SESSION_OPTION, selection.id],
      );
    }
    return {
      enabled: true,
      selection,
      actorUserId: actor.userId,
      resetProviderContinuity,
      ...(riskAckRequired ? { riskAckRequired: true as const } : {}),
      ...(riskAckAccountId ? { riskAckAccountId } : {}),
    };
  }

  /**
   * A sub-agent's own proxy (run_agent, Agent Fusion): the root message's
   * author's custom proxy for the CHILD's provider, under the same rules as a
   * root turn (person-sent, not forced to Studio, not on the managed Codex
   * route, provider and model switched on, team proxy flag). Only proxies: a
   * personal subscription never runs a child, whose spend Studio keeps
   * covering (see the personal provider connections guide).
   *
   * The child gets its own selection row, keyed by a fresh id instead of a
   * message, so the readers keyed by the root message (provenance, submit
   * inputs) and the session's applied selection stay the root's. Null — and no
   * row — when no proxy applies: the child stays Studio-funded as before.
   *
   * The proxy is the first ready one in the person's order. When it lacks the
   * acknowledgement the turn's placement requires, no proxy applies: the child
   * never moves on to the person's next proxy, the same gate a root turn has
   * (`pickProviderAuthAccount`).
   */
  async function childProxyCandidate(params: ChildProxyParams) {
    if (!input.flags().accountsEnabled || !params.personalAuthEligible || params.authSourceOverride === "studio") {
      return null;
    }
    if (params.provider === "codex" && params.managedCodexRoute === true) return null;
    const actor = await loadPersistedRootAuthor(input.pool, params);
    if (!actor) return null;
    const { candidate } = await loadCandidate(
      actor.userId,
      params.provider,
      params.model,
      requiredProviderRiskAckVersion(params.runtimeBackendKind),
      "custom_proxy",
    );
    return candidate ? { actorUserId: actor.userId, candidate } : null;
  }

  /** Whether a child would run on its own proxy; creates no selection row. The child's route reads it, as a root's admission does. */
  async function hasChildProxy(params: ChildProxyParams): Promise<boolean> {
    return (await childProxyCandidate(params)) !== null;
  }

  async function resolveChildProxy(params: ChildProxyParams): Promise<ProviderAuthSelectionRow | null> {
    const found = await childProxyCandidate(params);
    if (!found) return null;
    const { actorUserId, candidate } = found;
    const selection = await input.store.createOrLoadSelection({
      agent_session_id: params.sessionId,
      message_id: randomUUID(),
      provider: params.provider,
      auth_source: "custom_proxy",
      actor_user_id_snapshot: actorUserId,
      account_id_snapshot: candidate.id,
      account_label_snapshot: candidate.label,
      auth_epoch_snapshot: candidate.auth_epoch,
      funding_source: "personal_subscription",
      selection_reason: null,
    });
    input.metrics?.increment("provider_auth_selection_total", {
      provider: params.provider,
      source: selection.auth_source,
      reason: "sub_agent",
    });
    return selection;
  }

  async function isPersonalSelectionStillEligible(params: {
    selection: ProviderAuthSelectionRow;
    model: string;
  }): Promise<boolean> {
    if (params.selection.auth_source === "studio") return true;
    const flags = input.flags();
    if (!flags.accountsEnabled) return false;
    const providerFlag = params.selection.provider === "claude" ? flags.claudeEnabled : flags.codexEnabled;
    if (!providerFlag) return false;
    const toggles = await input.loadToggles(params.selection.actor_user_id_snapshot);
    return (
      isAgentProviderEnabledForUser(toggles, params.selection.provider) &&
      isAgentModelEnabledForUser(toggles, params.selection.provider, params.model)
    );
  }

  function isProviderFeatureEnabled(provider: ProviderSubscriptionProvider): boolean {
    const flags = input.flags();
    return flags.accountsEnabled && (provider === "claude" ? flags.claudeEnabled : flags.codexEnabled);
  }

  return { hasChildProxy, isPersonalSelectionStillEligible, isProviderFeatureEnabled, resolve, resolveChildProxy };
}

export type ProviderAuthSelectionResolver = ReturnType<typeof createProviderAuthSelectionResolver>;
