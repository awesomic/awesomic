/**
 * The one resolver for "run this agent / model / effort" asked by an agent on
 * a person's behalf: a chat it creates (`projects/project-chat-route.ts`) and a
 * sub-agent it starts (`run_agent`). A model names its agent; an agent alone
 * takes that agent's default model; nothing at all keeps the current agent on
 * its default model.
 *
 * Judged against the turn's author only — the team allowlist narrowed by the
 * member's own list, and, when supplied, the author's own model switches — and
 * never against an identity the caller supplies.
 */

import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import {
  type AgentModelToggles,
  isAgentModelEnabledForUser,
  parseStoredAgentModelToggles,
} from "@/agent/provider-auth/model-toggles.ts";
import { assertSelectableModel } from "@/agent/turn-start.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { assertRequestedEffortSupported } from "./admission.ts";
import { capabilityRow, runnableModelId } from "./catalog.ts";
import {
  assertModelAllowedForTeam,
  readTeamModelAllowlist,
  readTeamModelAllowlistForTeam,
  type TeamModelAllowlist,
} from "./team-model-allowlist.ts";
import { admitTrialEffort, readTrialModelPolicy, type TrialModelPolicy } from "./trial-model-policy.ts";
import type { StudioEffort } from "./types.ts";

export interface RequestedAgentRouteRequest {
  agent?: AgentProviderId;
  model?: string;
  effort?: StudioEffort;
}

export interface RequestedAgentRoute {
  provider: AgentProviderId;
  model: string;
  effort: StudioEffort | null;
}

/** What the author may run. `toggles: null` skips the author's own switches (new-chat preselection). */
export interface AgentRouteAuthority {
  allowlist: TeamModelAllowlist;
  toggles: AgentModelToggles | null;
  /** The author's free-trial policy, or null: caps the tier and fills Medium when none is asked for. */
  trial: TrialModelPolicy | null;
}

export type RequestedAgentRouteResolution = { ok: true; route: RequestedAgentRoute } | { ok: false; reason: string };

/** Pure: resolve and judge one request against an already-read authority. */
export function resolveRequestedAgentRoute(input: {
  request: RequestedAgentRouteRequest;
  currentProvider: AgentProviderId;
  authority: AgentRouteAuthority;
}): RequestedAgentRouteResolution {
  const { agent, effort } = input.request;
  let provider: AgentProviderId;
  let model: string;
  if (input.request.model !== undefined) {
    model = runnableModelId(input.request.model);
    const row = capabilityRow(model);
    if (!row) return { ok: false, reason: `Unknown model "${input.request.model}".` };
    if (agent !== undefined && agent !== row.provider) {
      return { ok: false, reason: `Model "${model}" runs on the ${row.provider} agent, not ${agent}.` };
    }
    provider = row.provider;
  } else {
    provider = agent ?? input.currentProvider;
    model = DEFAULT_MODEL_BY_PROVIDER[provider];
  }
  let admittedEffort: StudioEffort | undefined;
  try {
    assertSelectableModel(model, provider);
    assertRequestedEffortSupported(model, provider, effort);
    assertModelAllowedForTeam(input.authority.allowlist, model);
    admittedEffort = admitTrialEffort(input.authority.trial, model, effort);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    const detail = Object.values(error.fields).join("; ");
    return { ok: false, reason: detail ? `${error.message}: ${detail}` : error.message };
  }
  const toggles = input.authority.toggles;
  if (toggles && !isAgentModelEnabledForUser(toggles, provider, model)) {
    return {
      ok: false,
      reason: `The person who sent this turn has switched ${model} off in their agent settings. Pick a model they have on.`,
    };
  }
  return { ok: true, route: { provider, model, effort: admittedEffort ?? null } };
}

/**
 * Read what one author may run: their team's allowlist (by the task's team when
 * known, else the author's own team) narrowed by their member list, plus their
 * model switches when `withToggles`.
 */
export async function readAgentRouteAuthority(
  pool: Pick<PgPool, "query">,
  input: { teamId: string | null; actorUserId: string; withToggles: boolean },
): Promise<AgentRouteAuthority> {
  const [allowlist, trial, togglesResult] = await Promise.all([
    input.teamId
      ? readTeamModelAllowlistForTeam(pool, input.teamId, input.actorUserId)
      : readTeamModelAllowlist(pool, input.actorUserId),
    readTrialModelPolicy(pool, input.actorUserId),
    input.withToggles
      ? pool.query<{ agent_model_toggles: unknown }>(`SELECT agent_model_toggles FROM users WHERE id = $1`, [
          input.actorUserId,
        ])
      : null,
  ]);
  const toggles = togglesResult
    ? parseStoredAgentModelToggles(togglesResult.rows[0]?.agent_model_toggles ?? { providers: {}, models: {} })
    : null;
  return { allowlist, toggles, trial };
}
