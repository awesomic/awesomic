/**
 * The last gate before a provider runs: does the route this turn was admitted
 * with still hold on the runtime it actually got?
 *
 * A decision is resolved against a runtime CLASS — can a host, or an isolated
 * sandbox, carry this at all — because no instance exists yet at the boundary
 * that accepts the user's selection (`agent/route-facts.ts`). That assertion is
 * only honest because this check genuinely runs and genuinely fails closed:
 * here the runtime is acquired, the MCP set and filesystem policy are settled,
 * and nothing has reached a provider.
 *
 * Both durable homes for a decision are read, and both are read FROM THE
 * DATABASE rather than from the queue payload. Routing authority is
 * worker-derived; a decision that travelled through Redis would be
 * caller-supplied input dressed as a server fact.
 *
 * - A reserved scheduled fire keeps its own frozen snapshot on
 *   `scheduled_run_executions`, so an edit to the schedule between reservation
 *   and execution cannot change what this window replays.
 * - Every turn — chat and scheduled alike — carries the decision on its own
 *   message. For a chat turn this is the only durable copy there is.
 *
 * A turn with neither is a legacy row from before the decision was durable, and
 * it runs exactly as it did then. A schedule saved on a since-retired model is
 * not one: its fire binds the successor's decision to the execution
 * (`bindExecutionRouteDecision`) before the turn is queued.
 */

import { agentMessageRouteDecision, parseAgentMessageExecutionContext } from "@/agent/message-execution-context.ts";
import type { RouteFacts } from "@/agent/model-capabilities/resolve-route.ts";
import { RouteUnavailableError, revalidateRouteDecision } from "@/agent/model-capabilities/revalidate.ts";
import type { RouteDecisionV1 } from "@/agent/model-capabilities/types.ts";
import type { PgPool } from "@/db/pool.ts";
import { routeDecisionForExecution } from "@/scheduling/scheduling-service.ts";
import { type QueuedRouteBindingFacts, queuedRouteDecisionMatches } from "./queued-route-decision-binding.ts";

/**
 * The decision recorded on a user message, or null when it carries none.
 *
 * Reads through `parseAgentMessageExecutionContext`, which throws on a
 * present-but-malformed context, so a corrupted decision stops the turn instead
 * of being read as "no decision recorded" and running unchecked.
 */
export async function routeDecisionForMessage(pool: PgPool, messageId: string): Promise<RouteDecisionV1 | null> {
  const { rows } = await pool.query<{ content: unknown }>(`SELECT content FROM agent_messages WHERE id = $1`, [
    messageId,
  ]);
  const raw = rows[0]?.content;
  if (raw === undefined || raw === null) return null;
  const content = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  return agentMessageRouteDecision(parseAgentMessageExecutionContext(content as Record<string, unknown>));
}

/**
 * Refuse before provider execution when a stored decision no longer holds.
 *
 * There is deliberately no branch here that can produce a substitute: the only
 * outcomes are "return the accepted routeId" and "throw a typed
 * `RouteUnavailableError`".
 *
 * The routeId is returned rather than discarded because acceptance is itself a
 * fact someone has to be able to observe: `route_accepted`
 * (`agent/sandbox-lifecycle-log.ts`) stamps it on the turn, and a refusal that
 * throws loudly while an acceptance leaves no trace is how "was the route
 * accepted?" became unanswerable after the incident behind #1797. A scheduled
 * decision wins the id when a turn carries both, matching what the scheduled
 * path recorded before chat turns persisted a decision at all.
 */
export async function assertStoredRoutesStillHold(
  pool: PgPool,
  input: {
    scheduledRunExecutionId?: string | undefined;
    messageId: string;
    facts: RouteFacts;
    /**
     * The turn the worker actually claimed.
     *
     * `facts` says what this runtime CAN carry; it does not say WHICH turn is
     * running, so on its own it cannot tell a decision about this turn from a
     * structurally perfect decision about another one. Both would pass the
     * catalog and runtime checks, and the second would then be stamped on
     * `route_accepted` as the route this turn ran — a false receipt on the
     * record that exists to answer exactly that question.
     *
     * The queued follow-up path binds its decision for the same reason
     * (`queued-route-decision-binding.ts`); this is the other half, so both
     * durable homes are held to one rule instead of the guard living on
     * whichever path was fixed last.
     */
    session: QueuedRouteBindingFacts;
  },
): Promise<string | null> {
  const decisions = [
    input.scheduledRunExecutionId ? await routeDecisionForExecution(pool, input.scheduledRunExecutionId) : null,
    await routeDecisionForMessage(pool, input.messageId),
  ];
  let acceptedRouteId: string | null = null;
  for (const decision of decisions) {
    if (!decision) continue;
    // Identity first: a decision that is not about this turn is refused before
    // its catalog and runtime agreement is even asked about, because a "yes"
    // there would be an answer to the wrong question.
    if (!queuedRouteDecisionMatches(decision, input.session)) {
      throw new RouteUnavailableError({
        outcome: "unavailable",
        // Not `provider_unavailable`: its copy says the provider is switched
        // off, which would send a designer to check a toggle that is fine
        // while the real fault is a record that does not belong to this turn.
        reason: "route_receipt_mismatch",
        routeId: decision.routeId,
        requested: decision.requested,
      });
    }
    const revalidated = revalidateRouteDecision(decision, input.facts);
    if (revalidated.outcome !== "admitted") throw new RouteUnavailableError(revalidated);
    acceptedRouteId ??= revalidated.decision.routeId;
  }
  return acceptedRouteId;
}
