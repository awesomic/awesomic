import type { UsageContext } from "@/monitoring/cost-aggregator.ts";
import { isValidUUID } from "@/shared/validation.ts";

/**
 * The billing actor of a queued turn, parsed once at the queue boundary. Jobs
 * enqueued by an API that predates `actorUserId` carry none; the chat creator
 * was their billing actor, so it stands in.
 */
export function resolveTurnActorUserId(payloadActorUserId: unknown, taskCreatedBy: string | null): string | null {
  if (payloadActorUserId === undefined) return taskCreatedBy;
  if (typeof payloadActorUserId === "string" && isValidUUID(payloadActorUserId)) return payloadActorUserId;
  throw new TypeError("agent turn payload actorUserId must be a UUID");
}

/**
 * The admitted paying team a queued follow-up carries (`AgentTurnJobPayload.payerTeamId`),
 * parsed once at the queue boundary; absent on every other turn, whose message recorded it.
 */
export function resolveQueuedPayerTeamId(payloadPayerTeamId: unknown): string | undefined {
  if (payloadPayerTeamId === undefined) return undefined;
  if (typeof payloadPayerTeamId === "string" && isValidUUID(payloadPayerTeamId)) return payloadPayerTeamId;
  throw new TypeError("agent turn payload payerTeamId must be a UUID");
}

/** Usage-row attribution: a provider-auth selection keeps its frozen actor; otherwise the turn actor pays. */
export function turnUsageAttribution(
  selection: { id: string; actor_user_id_snapshot: string | null } | null,
  turnActorUserId: string | null,
): Pick<UsageContext, "providerAuthSelectionId" | "actorUserId"> {
  const actorUserId = selection?.actor_user_id_snapshot ?? turnActorUserId;
  return {
    ...(selection ? { providerAuthSelectionId: selection.id } : {}),
    ...(actorUserId ? { actorUserId } : {}),
  };
}
