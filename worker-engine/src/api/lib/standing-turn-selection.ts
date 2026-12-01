/**
 * What a chat currently stands on — the route the user picked AND the reasoning
 * tier they picked with it.
 *
 * Two doors queue a turn the user never re-selects anything for: answering a
 * question resumes the paused turn, and Send-to-AI on a comment starts one from
 * a pin. Neither carries a picker, so both have to recover the standing
 * selection from the transcript instead.
 *
 * The model half already worked: the worker falls back to
 * `agent_sessions.requested_model`, and `startCommentAgentTurn` reads the last
 * user message's requested pair. The tier had neither. `AgentTurnJobPayload.reasoningEffort`
 * is the ONLY thing the worker reads a tier from, so a door that omits it does
 * not "use the default" — it turns extended thinking off entirely for
 * Sonnet/Haiku and drops `model_reasoning_effort` for Codex, at a tier the user
 * never chose and with nothing telling them.
 *
 * Absent stays absent. A chat that never chose a tier must not acquire one
 * here: inventing a default is the same substitution as dropping a choice, just
 * pointing the other way.
 */

import {
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  type AgentMessageExecutionContext,
  parseAgentMessageExecutionContext,
} from "@/agent/message-execution-context.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

/** A standing tier together with the selection it was admitted against. */
export interface StandingReasoningTier {
  effort: AgentReasoningEffort;
  /** Re-validate the tier against THIS pair — see `standingReasoningTier`. */
  provider: AgentProviderId;
  model: string | undefined;
}

/**
 * The execution context recorded on the newest user message of one session.
 *
 * Scoped to a session id, never a task: `seq` is per-session, so ordering
 * across sessions would compare two unrelated counters. An unreadable stored
 * context degrades to `undefined` rather than failing a Continue click or a
 * comment send the user can otherwise make — there is no tier to recover from a
 * corrupt row either way.
 *
 * Typed messages only: an answer to an agent question records no model or
 * tier, so the selection an answer turn ran on is still its typed message's.
 */
export async function loadStandingTurnSelection(
  pool: PgPool,
  sessionId: string,
): Promise<AgentMessageExecutionContext | undefined> {
  const { rows } = await pool.query<{ content: Record<string, unknown> }>(
    `SELECT m.content
       FROM agent_messages m
      WHERE m.session_id = $1 AND m.role = 'user' AND m.message_type = 'message'
      ORDER BY m.seq DESC
      LIMIT 1`,
    [sessionId],
  );
  const content = rows[0]?.content;
  if (!content) return undefined;
  try {
    return parseAgentMessageExecutionContext(content);
  } catch {
    return undefined;
  }
}

/**
 * The tier a chat stands on, paired with the selection to judge it by.
 *
 * The pair is the one the turn was ASKED for, not the one it ROUTED to.
 * Cursor-first routing runs `claude-opus-5` as `cursor/claude-opus-5-high`, and
 * that Cursor row encodes its own tier with nothing selectable, so re-checking a
 * native `xhigh` against the routed id would refuse a turn `admitAgentTurnRoute`
 * already accepted against `claude-opus-5`. That is the original defect wearing
 * a 400: the user's tier disappears either way.
 *
 * A transcript written before requested provenance was durable has only the
 * effective side, which for those rows is also what the turn was asked for.
 */
export function standingReasoningTier(
  context: AgentMessageExecutionContext | undefined,
): StandingReasoningTier | undefined {
  const effort = context?.reasoningEffort;
  if (!context || effort === undefined) return undefined;
  const askedProvider = context[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD];
  const askedModel = context[AGENT_MESSAGE_REQUESTED_MODEL_FIELD];
  // Both halves or neither: a lone `requestedModel` says nothing about which
  // provider it belongs to, the same rule `toAgentMessageRouteProvenance` puts
  // on the wire.
  if (askedProvider !== undefined && askedModel !== undefined) {
    return { effort, provider: askedProvider, model: askedModel };
  }
  return { effort, provider: context.provider, model: context.model };
}
