/**
 * The remix source of the brief planner (AWE-245).
 *
 * A remix starts from a Trend the client copied: the clone (`POST
 * /trends/:id/clone`) stores a receipt on the task's session and writes
 * "Remixed from …" as the task's first message. The planner then asks only
 * how to make the template the client's own, never what to build.
 *
 * The template title is read here, once, from that receipt and the gallery
 * item it names. It is never taken from the request body: a client could
 * otherwise make the planner name any template it likes. The plan keeps what
 * was read on its own row, so a later session with no receipt (a retry, a
 * provider change) does not stop the plan being a remix halfway through.
 */

import type { PgPool } from "@/db/pool.ts";

/** The planner's deliverable id for a remix; a row of the playbook. */
export const REMIX_DELIVERABLE = "remix";

/** The only topics a remix asks about: website/brand, main goal, what to change. */
export const REMIX_TOPICS: readonly string[] = ["website", "brand", "goal", "changes"];

/** Topics only a remix may ask: a blank task has no template to change. */
export const REMIX_ONLY_TOPICS: readonly string[] = ["changes"];

/**
 * The longest template title the planner reads. The title is the Trend
 * maker's text and travels into the planner's prompt, which is time-boxed.
 */
export const MAX_TEMPLATE_TITLE_CHARS = 120;

/** What the client says about the remix on `brief/start`: the Trend id, never a title. */
export interface RemixSource {
  kind: "remix";
  galleryItemId: string;
}

/** The remix a plan carries, read server-side on `start` and kept on the plan row. */
export interface PlanRemix {
  galleryItemId: string;
  templateTitle: string;
}

/** The key of the remix inside the plan's stored context (`submission_context`). */
const REMIX_CONTEXT_KEY = "remix";

/** The completed clone receipt's item id, or null when the value is not a completed receipt. */
export function receiptItemId(receipt: unknown): string | null {
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return null;
  const record = receipt as Record<string, unknown>;
  if (record.state !== "completed") return null;
  return typeof record.item_id === "string" && record.item_id.length > 0 ? record.item_id : null;
}

/** The title, cut to `MAX_TEMPLATE_TITLE_CHARS` at a word break when one is near, with an ellipsis. */
export function capTemplateTitle(title: string): string {
  const trimmed = title.trim().replace(/\s+/g, " ");
  if (trimmed.length <= MAX_TEMPLATE_TITLE_CHARS) return trimmed;
  const room = trimmed.slice(0, MAX_TEMPLATE_TITLE_CHARS - 1);
  const space = room.lastIndexOf(" ");
  const cut = space >= MAX_TEMPLATE_TITLE_CHARS / 2 ? room.slice(0, space) : room;
  return `${cut.trimEnd()}…`;
}

/**
 * The title of the template this task was remixed from, or null when the task
 * is not a completed remix of `galleryItemId`.
 */
export async function readRemixTemplateTitle(
  pool: PgPool,
  taskId: string,
  galleryItemId: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ receipt: unknown }>(
    `SELECT provider_options -> 'gallery_clone_receipt' AS receipt
       FROM agent_sessions
      WHERE task_id = $1 AND status <> 'archived'
      ORDER BY created_at DESC
      LIMIT 1`,
    [taskId],
  );
  const itemId = receiptItemId(rows[0]?.receipt);
  if (!itemId || itemId !== galleryItemId) return null;
  const item = await pool.query<{ title: string | null }>("SELECT title FROM gallery_items WHERE id = $1", [itemId]);
  if (item.rows.length === 0) return null;
  // The clone writes `Remixed from "Untitled"` for an untitled Trend; the planner says the same.
  return capTemplateTitle(item.rows[0]?.title ?? "") || "Untitled";
}

/**
 * The plan's stored context: the first message's submission and, for a
 * remix, the template it starts from. Both are written once, with the plan.
 */
export function planContext(
  submission: Record<string, unknown> | null,
  remix: PlanRemix | null,
): Record<string, unknown> | null {
  if (!remix) return submission;
  return { ...(submission ?? {}), [REMIX_CONTEXT_KEY]: remix };
}

/** The stored context split back into the submission and the remix. */
export function readPlanContext(stored: Record<string, unknown> | null): {
  submission: Record<string, unknown> | null;
  remix: PlanRemix | null;
} {
  if (!stored || !Object.hasOwn(stored, REMIX_CONTEXT_KEY)) return { submission: stored, remix: null };
  const { [REMIX_CONTEXT_KEY]: raw, ...rest } = stored;
  const record = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const remix =
    typeof record.galleryItemId === "string" && typeof record.templateTitle === "string" && record.templateTitle
      ? { galleryItemId: record.galleryItemId, templateTitle: record.templateTitle }
      : null;
  return { submission: Object.keys(rest).length > 0 ? rest : null, remix };
}

/**
 * The person's own words in a remix's prompt. The composer adds the Trend's
 * copy line (`Remix “<title>” from this project.` and `/showcase/<id>`); its
 * words are the template's, not the person's, so they never answer a topic and
 * never reach the planner a second time outside the template's own block.
 */
export function remixOwnWords(prompt: string): string {
  return prompt
    .replace(/^[ \t]*Remix [“"].*[”"] from this project\.[ \t]*$/gim, "")
    .replace(/(^|\s)\/showcase\/[0-9a-f-]{36}(?=\s|$)/gi, "$1")
    .trim();
}
