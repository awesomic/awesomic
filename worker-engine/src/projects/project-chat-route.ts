/**
 * The agent, model and effort a chat an agent creates starts with. The person
 * opening that chat sees them preselected in the composer and may change them;
 * every turn a person sends there is still admitted by the ordinary turn
 * admission. This only refuses a choice that admission would refuse anyway, so
 * the agent hears about it while it can still pick something else.
 *
 * A post from another chat starts a turn there without that admission, so it is
 * judged here instead (`postedTurnModelRefusal`).
 */

import { assertFusionPanelAllowed, assertFusionSynthesizerAllowed } from "@/agent/agent-call/fusion-model-allowlist.ts";
import { planFusionPanel } from "@/agent/agent-call/fusion-synthesis.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { CAPABILITY_ROWS, runnableModelId } from "@/agent/model-capabilities/catalog.ts";
import {
  type RequestedAgentRouteRequest,
  resolveRequestedAgentRoute,
} from "@/agent/model-capabilities/requested-agent-route.ts";
import {
  assertModelAllowedForTeam,
  readTeamModelAllowlist,
  readTeamModelAllowlistForTeam,
} from "@/agent/model-capabilities/team-model-allowlist.ts";
import { readTrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import type { StudioEffort } from "@/agent/model-capabilities/types.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

/** Models a person can pick in the composer today: the only ones a new chat may start with. */
export const NEW_CHAT_MODEL_IDS: readonly string[] = CAPABILITY_ROWS.filter((row) => row.selectable).map(
  (row) => row.id,
);

export type NewChatRouteRequest = RequestedAgentRouteRequest;

interface NewChatRoute {
  provider: AgentProviderId;
  /** Null when the agent named neither agent, model nor effort: the composer's own default applies. */
  model: string | null;
  effort: StudioEffort | null;
}

type NewChatRouteResolution = { ok: true; route: NewChatRoute } | { ok: false; reason: string };

/**
 * Resolve what the agent asked for (`resolveRequestedAgentRoute`). Nothing at
 * all keeps the current chat's agent and leaves the model to the composer.
 */
export async function resolveNewChatRoute(
  pool: PgPool,
  input: { teamId: string; actorUserId: string; currentProvider: AgentProviderId; request: NewChatRouteRequest },
): Promise<NewChatRouteResolution> {
  const { agent, model, effort } = input.request;
  if (model === undefined && agent === undefined && effort === undefined) {
    return { ok: true, route: { provider: input.currentProvider, model: null, effort: null } };
  }
  return resolveRequestedAgentRoute({
    request: input.request,
    currentProvider: input.currentProvider,
    authority: {
      allowlist: await readTeamModelAllowlistForTeam(pool, input.teamId, input.actorUserId),
      toggles: null,
      trial: await readTrialModelPolicy(pool, input.actorUserId),
    },
  });
}

/**
 * Why a post may not start a turn in its target chat, or null when it may. The
 * turn runs that chat's model (a retired id runs as its successor), any Fusion
 * tags the post opens with, and the judge those tags may escalate to, so the
 * person behind the post is held to the models they may run in that chat's
 * team — what a message they typed there would be held to. The posted turn
 * carries no effort of its own and runs on Studio's or the chat creator's
 * credentials, never the poster's subscription, so the judge is always judged.
 */
export async function postedTurnModelRefusal(
  pool: Pick<PgPool, "query">,
  input: { teamId: string | null; actorUserId: string; provider: AgentProviderId; model: string | null; text: string },
): Promise<string | null> {
  const allowlist = input.teamId
    ? await readTeamModelAllowlistForTeam(pool, input.teamId, input.actorUserId)
    : await readTeamModelAllowlist(pool, input.actorUserId);
  const model = runnableModelId(input.model ?? DEFAULT_MODEL_BY_PROVIDER[input.provider]);
  const panel = planFusionPanel(input.text);
  try {
    assertModelAllowedForTeam(allowlist, model);
    assertFusionPanelAllowed(allowlist, panel);
    assertFusionSynthesizerAllowed(allowlist, panel, { provider: input.provider, model, reasoningEffort: undefined });
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return error.message;
  }
  return null;
}
