/**
 * The first-Send decision: before a new chat's first message goes out, may it run as picked,
 * on another ready model, or does the Studio first need a model connected? Pure, so the
 * choice is tested without a composer; `hooks/use-connect-before-send.ts` acts on it.
 */

import { ApiError } from "../api/client";
import type { ModelAccess } from "../api/model-access";

export type BeforeSendDecision =
  /** Send as picked (also the answer whenever access is unknown: the server still decides). */
  | { kind: "send" }
  /** The pick can't run but another offered model can: switch the composer to it and send. */
  | { kind: "switch"; model: string }
  /** Nothing runs and this person can connect a model: open the sheet, prompt pinned. */
  | { kind: "connect" }
  /** Nothing runs and only an admin can fix it: say who to ask. */
  | { kind: "ask_admin" };

export function decideBeforeSend(input: {
  access: ModelAccess | null;
  selectedModel: string;
  /** The composer's offered models, most preferred first. */
  candidateModels: readonly string[];
}): BeforeSendDecision {
  const { access } = input;
  if (!access) return { kind: "send" };
  if (access.status === "none") return access.canManage ? { kind: "connect" } : { kind: "ask_admin" };
  // Only an admin's answer lists models; a member's "ready" is enough to send.
  if (!access.models) return { kind: "send" };
  const runnable = new Map(access.models.map((model) => [model.id, model.runnable]));
  if (runnable.get(input.selectedModel) !== false) return { kind: "send" };
  const next = input.candidateModels.find((id) => id !== input.selectedModel && runnable.get(id) === true);
  if (next) return { kind: "switch", model: next };
  // Something runs on the server, but nothing this composer offers (an OpenRouter key alone powers
  // images, video and models this edition does not offer): sending would only be refused.
  return access.canManage ? { kind: "connect" } : { kind: "ask_admin" };
}

/**
 * Whether a model this edition's composer offers can run: an admin's answer lists models, so only
 * offered ones count; a member's answer is the server's word.
 */
export function canRunOfferedModel(access: ModelAccess | null, offeredModelIds: readonly string[]): boolean {
  if (!access) return false;
  if (!access.models) return access.status === "ready";
  return access.models.some((model) => model.runnable && offeredModelIds.includes(model.id));
}

/**
 * The composer's offered models in switch order: each provider's default first (a fallback
 * never lands on a premium model), then the rest in picker order. Locked trial rows never run.
 */
export function switchCandidates(
  groups: readonly { provider: string; rows: readonly { option: { id: string }; locked: boolean }[] }[],
  defaultForProvider: (provider: string) => string,
): string[] {
  const open = groups.map((group) => ({
    provider: group.provider,
    ids: group.rows.filter((row) => !row.locked).map((row) => row.option.id),
  }));
  const defaults = open
    .map((group) => defaultForProvider(group.provider))
    .filter((id) => open.some((group) => group.ids.includes(id)));
  const rest = open.flatMap((group) => group.ids).filter((id) => !defaults.includes(id));
  return [...defaults, ...rest];
}

/** The worker's refusal before any provider ran (`RouteUnavailableError`, HTTP 503). */
export const ROUTE_UNAVAILABLE_CODE = "ROUTE_UNAVAILABLE";

export function isRouteRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    typeof error.body === "object" &&
    error.body !== null &&
    (error.body as { code?: unknown }).code === ROUTE_UNAVAILABLE_CODE
  );
}
