import { jsonResponse } from "@/api/utils.ts";
import { ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";
import type { MarketplaceStatusTransitionError } from "./provider.ts";
import type { HomeColumn, HomeTaskCard } from "./types.ts";

/**
 * SQL: the brief is held by a send an admin recorded from Operations -> Stuck tasks whose outcome is
 * not known yet (`initial_send` kept, no Marketplace task): a first send, or the replay of the client's
 * approved send. Until it resolves (the Marketplace task is stored, or a first send's own request is
 * known to have created nothing), nothing may reopen the brief or send it under another
 * key: every writer that could checks this in its own statement or under the brief's row lock.
 * Matching-first briefs record their own send and are not admin sends.
 */
export function heldByAdminSendSql(alias?: string): string {
  const c = alias ? `${alias}.` : "";
  return `(${c}initial_send IS NOT NULL AND NOT ${c}matching_first AND ${c}remote_task_id IS NULL)`;
}

/** What a staff member impersonating a customer reads when they try a customer-only action. */
export const IMPERSONATION_REFUSAL = "These actions are unavailable while impersonating a user";

/**
 * The request-boundary parsers the Human task routes share. Every id a Human task route acts
 * on arrives in the path, so it is read here once — routes never slice a pathname themselves.
 */

/** One `/tasks/<id><suffix>` segment, percent-decoded. The id is a Studio UUID or a Marketplace hash. */
export function parseHumanTaskId(pathname: string, suffix: string): string {
  const prefix = "/tasks/";
  const value =
    pathname.startsWith(prefix) && pathname.endsWith(suffix)
      ? pathname.slice(prefix.length, pathname.length - suffix.length)
      : "";
  if (!value || value.includes("/")) throw new ValidationError("talent task id is invalid");
  return decodeURIComponent(value);
}

/**
 * `/marketplace/human-tasks/<id><suffix>`: a Talent brief's Studio task id, which is always a UUID.
 * A malformed percent-escape reads as an invalid id (400), not a server error.
 */
export function parseMarketplaceHumanTaskId(
  pathname: string,
  suffix: "/brief" | "/approve" | "/form" | "/send",
): string {
  const prefix = "/marketplace/human-tasks/";
  const raw =
    pathname.startsWith(prefix) && pathname.endsWith(suffix)
      ? pathname.slice(prefix.length, pathname.length - suffix.length)
      : "";
  let value = "";
  try {
    value = decodeURIComponent(raw);
  } catch {
    // Left empty: refused below like any other id that is not a UUID.
  }
  if (!isValidUUID(value)) throw new ValidationError("taskId must be a valid UUID");
  return value;
}

/**
 * `/tasks/<id>/<resource>/<resourceId>/url` — the one shape behind both signed-url routes. The
 * patterns are spelled out per resource so a third resource has to be added here on purpose.
 */
const SUBRESOURCE_URL_PATTERNS = {
  files: /^\/tasks\/([^/]+)\/files\/([^/]+)\/url$/,
  media: /^\/tasks\/([^/]+)\/media\/([^/]+)\/url$/,
} as const;

export function parseHumanTaskSubresourceIds(
  pathname: string,
  resource: keyof typeof SUBRESOURCE_URL_PATTERNS,
): { taskId: string; resourceId: string } {
  const match = pathname.match(SUBRESOURCE_URL_PATTERNS[resource]);
  if (!match?.[1] || !match[2]) throw new ValidationError(`${resource} route is invalid`);
  return { taskId: decodeURIComponent(match[1]), resourceId: decodeURIComponent(match[2]) };
}

/** `/tasks/<id>/human-message/<messageId>`: the message a customer edits (#5219), both ids percent-decoded. */
const HUMAN_MESSAGE_EDIT_PATTERN = /^\/tasks\/([^/]+)\/human-message\/([^/]+)$/;

export function parseHumanMessageEditIds(pathname: string): { taskId: string; messageId: string } {
  const match = pathname.match(HUMAN_MESSAGE_EDIT_PATTERN);
  let taskId = "";
  let messageId = "";
  try {
    taskId = decodeURIComponent(match?.[1] ?? "");
    messageId = decodeURIComponent(match?.[2] ?? "");
  } catch {
    // A malformed percent-escape reads as an invalid route (400), not a server error.
  }
  if (!taskId.trim() || !messageId.trim()) throw new ValidationError("message route is invalid");
  return { taskId, messageId };
}

/** The new text of an edited message: what a send accepts as text, so an edit never empties a message. */
export function parseHumanMessageEditText(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError("text must be a non-empty string");
  }
  return value;
}

/** A Marketplace task type id as the wire carries it: a decimal string that fits a Postgres BIGINT. */
const TASK_TYPE_ID = /^[1-9]\d{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;

/**
 * The task type a Talent brief is pinned to, from the create body. Absent or null is not pinned;
 * anything else must be a positive decimal string within BIGINT, so a bad value is a 400 here
 * instead of a database error later.
 */
export function parseHumanBriefTaskTypeId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !TASK_TYPE_ID.test(value) || BigInt(value) > BIGINT_MAX) {
    throw new ValidationError("task_type_id must be a positive decimal string");
  }
  return value;
}

/** The longest description the Marketplace accepts on a task (`payload.description`, max 50000). */
export const PLANNER_DESCRIPTION_MAX_LENGTH = 50_000;

/**
 * The description a client confirmed in Planner mode (#5162), from the create body. Absent or null
 * is no Planner; anything else must be text the Marketplace accepts as a task description.
 */
export function parseHumanBriefPlannerDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > PLANNER_DESCRIPTION_MAX_LENGTH) {
    throw new ValidationError(
      `planner_description must be non-empty text of at most ${PLANNER_DESCRIPTION_MAX_LENGTH} characters`,
    );
  }
  return value;
}

/** A Marketplace talent id as the wire carries it: a decimal string the Marketplace's JSON integer can hold. */
const TALENT_ID = /^[1-9]\d{0,15}$/;

/**
 * The past talent a Talent brief is addressed to, from the create body. Absent or null is Best match;
 * anything else must be a positive decimal string within `Number.MAX_SAFE_INTEGER`, because approval
 * sends it to the Marketplace as a JSON integer.
 */
export function parseHumanBriefPreferredTalentId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !TALENT_ID.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ValidationError("preferred_talent_id must be a positive decimal string");
  }
  return value;
}

/**
 * The board's three columns, named so that a fourth one fails closed here instead of reaching
 * the Marketplace. `done` is admitted deliberately: the Marketplace refuses a move to Done
 * with `finish_flow_required`, and that refusal is the signal that opens the finish flow — the
 * rule lives upstream, so the worker has to be able to ask the question.
 */
export function parseHomeColumn(value: unknown): HomeColumn {
  if (value === "on_hold" || value === "active" || value === "done") return value;
  throw new ValidationError("column must be one of: on_hold, active, done");
}

/** The longest `Idempotency-Key` the Marketplace stores; a longer one it refuses. */
const IDEMPOTENCY_KEY_MAX = 128;

/**
 * The `Idempotency-Key` a Human task write forwards to the Marketplace, which answers a repeat
 * key with the first result. Required: a write without one could act twice on a retry.
 */
export function parseIdempotencyKey(headers: Headers): string {
  const key = headers.get("Idempotency-Key")?.trim() ?? "";
  if (!key || key.length > IDEMPOTENCY_KEY_MAX) throw new ValidationError("A valid Idempotency-Key header is required");
  return key;
}

/** The board's Agent / Human switch. Absent means both sources, as before the switch existed. */
export function parseHomeSource(value: string | null): HomeTaskCard["source"] | null {
  if (value === null) return null;
  if (value === "agent" || value === "human") return value;
  throw new ValidationError("source must be agent or human");
}

/**
 * The 422 the UI needs whole: `reason` is the sentence the customer reads and `reason_code` is
 * what the board decides with — the no-slot modal, the finish flow, or a plain toast. The code
 * is `null` when the Marketplace sent none, so the pair is always shaped the same. It lives
 * beside the request parsers because every Human task route that can be refused writes its
 * refusal through this one function.
 */
export function refusalResponse(error: Pick<MarketplaceStatusTransitionError, "reason" | "reasonCode">): Response {
  return jsonResponse({ reason_code: error.reasonCode, reason: error.reason }, 422);
}
