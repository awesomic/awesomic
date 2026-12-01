/**
 * Binding a queued turn's route provenance to the job that is about to run it.
 *
 * Two checks with one job between them: the receipt fields
 * (`assertQueuedExecutionRouteReceipt`) and the decision itself
 * (`assertQueuedRouteDecisionBinding`). They were split across the worker and
 * this module while asking the same question of the same payload, so they live
 * together.
 *
 * A delayed follow-up carries its admitted `RouteDecisionV1` on the queue
 * payload, and `parseStoredRouteDecision` proves that payload is structurally
 * valid and internally consistent. It cannot prove the decision belongs to THIS
 * job: a decision from another job, or from an earlier turn of this one, parses
 * exactly as cleanly.
 *
 * That matters because the persisted decision becomes the receipt the
 * pre-provider revalidation is cut against. Accepted unchecked, a Cursor
 * decision could become the recorded route of a Claude turn — and the durable
 * record whose entire purpose is proving what actually ran would name something
 * else, while revalidation dutifully confirmed the wrong route still held.
 *
 * The queued requested tuple and the claimed session are the two facts the
 * worker holds independently of the payload's decision, so they are what it is
 * bound to.
 */

import type { parseAgentMessageExecutionContext } from "@/agent/message-execution-context.ts";
import { capabilityRowForExecutionToken } from "@/agent/model-capabilities/catalog.ts";
import type { RouteDecisionV1 } from "@/agent/model-capabilities/types.ts";
import { isConsistentQueuedExecutionRoute, isCursorExecutionRouteReason } from "@/agent/providers/cursor/routing.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";

export interface QueuedRouteBindingFacts {
  /** The provider of the session the worker actually claimed. */
  sessionProvider: AgentProviderId;
  /** The model this job will run, from the payload or the claimed session. */
  effectiveModel: string | null;
  /** The requested tuple recorded on the queue payload, when it carries one. */
  requestedProvider?: AgentProviderId | undefined;
  requestedModel?: string | undefined;
}

/**
 * Whether the decision describes the queued route, field by field.
 *
 * `effective.token` is the token the ADAPTER is sent, not the Studio model id:
 * `catalog.ts` strips the `cursor/` namespace for every Cursor row, and keeps
 * id === token only for native ones. The worker's effective model is always the
 * Studio id. Comparing the two as raw strings therefore matched every native
 * turn by accident and refused every Cursor turn — the whole `cursor/...` half
 * of the catalog, admitted at the door and then killed before a provider.
 *
 * So the token is resolved back through `capabilityRowForExecutionToken`, the
 * same lookup `catalog-agreement.ts` uses on the same field, whose doc says
 * plainly that rebuilding an id from a token by hand is the second source of
 * truth to avoid. A token the catalog no longer offers has no row, and a
 * decision whose executing row is gone does not describe this turn either.
 *
 * Effort is deliberately not compared: `effective.effort` is the resolved tier
 * and the queued receipt carries no effort to compare it against, so demanding
 * agreement would refuse turns over a value the payload never claimed.
 */
export function queuedRouteDecisionMatches(decision: RouteDecisionV1, facts: QueuedRouteBindingFacts): boolean {
  if (decision.effective.provider !== facts.sessionProvider) return false;
  if (facts.effectiveModel !== null) {
    const executing = capabilityRowForExecutionToken(decision.effective.provider, decision.effective.token);
    if (executing === null || executing.id !== facts.effectiveModel) return false;
  }
  if (facts.requestedProvider !== undefined && decision.requested.provider !== facts.requestedProvider) return false;
  if (facts.requestedModel !== undefined && decision.requested.model !== facts.requestedModel) return false;
  return true;
}

/** Fail closed: a decision that does not describe this job never becomes its receipt. */
export function assertQueuedRouteDecisionBinding(decision: RouteDecisionV1, facts: QueuedRouteBindingFacts): void {
  if (!queuedRouteDecisionMatches(decision, facts)) {
    throw new Error("queued route decision contradicts the active session");
  }
}

export function assertQueuedExecutionRouteReceipt(
  payload: AgentTurnJobPayload,
  session: AgentSession,
  executionContext: ReturnType<typeof parseAgentMessageExecutionContext>,
): void {
  const fields = [payload.requestedProvider, payload.requestedModel, payload.routingReason];
  if (fields.every((field) => field === undefined)) return;
  if (fields.some((field) => field === undefined)) {
    throw new Error("queued execution route receipt must be complete");
  }
  if (
    !executionContext?.requestedProvider ||
    !executionContext.requestedModel ||
    !executionContext.routingReason ||
    !executionContext.model ||
    !isCursorExecutionRouteReason(executionContext.routingReason) ||
    !isConsistentQueuedExecutionRoute({
      requestedProvider: executionContext.requestedProvider,
      requestedModel: executionContext.requestedModel,
      reason: executionContext.routingReason,
      effectiveProvider: session.provider,
      effectiveModel: executionContext.model,
    })
  ) {
    throw new Error("queued execution route receipt contradicts the active session");
  }
}
