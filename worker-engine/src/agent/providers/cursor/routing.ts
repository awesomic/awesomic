// Not in the open-source edition. Private source: same path.
// Cursor routing is not in this edition: every turn keeps its native route, with the same durable
// reason the private resolver writes when Cursor is off.
import type { AgentProviderId } from "@/shared/types/events.ts";

const ROUTE_REASONS = new Set<string>([
  "explicit_binding",
  "cursor_operational_fallback",
  "personal_subscription",
  "cursor_suppressed",
  "cursor_unavailable",
  "cursor_budget_exhausted",
  "native_media",
  "attachment_delivery_unproven",
  "model_unmapped",
  "no_verified_equivalent",
  "cursor",
]);

export type CursorExecutionRouteReason = string;
/** The fields core reads from a route decision. */
export interface CursorFirstExecutionRoute {
  requestedProvider: AgentProviderId;
  requestedModel?: string;
  effectiveProvider: AgentProviderId;
  effectiveModel?: string;
  reason: CursorExecutionRouteReason;
}

export function isCursorExecutionRouteReason(value: unknown): value is CursorExecutionRouteReason {
  return typeof value === "string" && ROUTE_REASONS.has(value);
}

/** No queued job can carry a Cursor route here; native routes must match their request. */
export function isConsistentQueuedExecutionRoute(input: {
  requestedProvider: AgentProviderId;
  requestedModel: string;
  reason: string;
  effectiveProvider: AgentProviderId;
  effectiveModel: string;
}): boolean {
  if (input.reason === "cursor") return false;
  return input.effectiveProvider === input.requestedProvider && input.effectiveModel === input.requestedModel;
}

export function resolveNativeMcpRequirements(input: { hasImageAttachment?: boolean; [key: string]: unknown }) {
  if (!input.hasImageAttachment) return { requiresNativeMediaTools: false };
  return { requiresNativeMediaTools: true, nativeMediaReason: "attachment_delivery_unproven" as const };
}

export async function resolveCursorFirstExecutionRoute(input: {
  requestedProvider: AgentProviderId | undefined;
  requestedModel: string | undefined;
  defaultModelForProvider: (provider: AgentProviderId) => string | undefined;
  bindingLocked?: boolean;
  cursorOperationalFallback?: boolean;
  personalSubscriptionActive?: boolean;
  cursorSuppressed?: boolean;
  requiresNativeMediaTools?: boolean;
  nativeMediaReason?: string;
  [key: string]: unknown;
}): Promise<CursorFirstExecutionRoute> {
  const requestedProvider = input.requestedProvider ?? "claude";
  const requestedModel = input.requestedModel ?? input.defaultModelForProvider(requestedProvider);
  const native = {
    requestedProvider,
    ...(requestedModel ? { requestedModel } : {}),
    effectiveProvider: requestedProvider,
    ...(requestedModel ? { effectiveModel: requestedModel } : {}),
  };
  if (input.cursorOperationalFallback) return { ...native, reason: "cursor_operational_fallback" };
  if (input.bindingLocked) return { ...native, reason: "explicit_binding" };
  if (input.personalSubscriptionActive) return { ...native, reason: "personal_subscription" };
  if (input.requiresNativeMediaTools) return { ...native, reason: input.nativeMediaReason ?? "native_media" };
  if (input.cursorSuppressed) return { ...native, reason: "cursor_suppressed" };
  return { ...native, reason: "cursor_unavailable" };
}
