import type { PgPool } from "@/db/pool.ts";
import { isValidUUID } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { PromptAppPayload } from "@/shared/types/events.ts";

const log = createLogger("agent-turn-author");

interface TurnAuthorRow {
  task_created_by: string | null;
  message_content: unknown;
}

export interface AgentTurnContext {
  /**
   * The user whose personal scope this turn runs under.
   *
   * The authority is the server-set `author` object the API writes into
   * `agent_messages.content` (`authorFromContext` in `api/routes/agent-message.ts`),
   * not the `author_id` column `agent/session.ts` exposes — that one is joined from
   * `tasks.created_by` and would attribute every collaborator's turn to the task
   * creator. A detached message carries no author, so the task creator is the
   * documented fallback; when neither exists this is null and personal bindings
   * simply do not resolve.
   */
  authorId: string | null;
  /** Apps the user picked from the `/` menu on this message (already admitted by the API). */
  mentionedApps: PromptAppPayload[];
}

/**
 * One read of the turn's user message for everything the runtime derives from
 * it: the acting user and the apps mentioned with `/`. Both live in the same
 * server-written `content` envelope, so this is the single boundary where that
 * JSON is parsed; callers receive validated UUIDs or null.
 */
export async function resolveAgentTurnContext(
  pool: PgPool,
  input: { taskId: string; messageId?: string | null },
): Promise<AgentTurnContext> {
  const empty: AgentTurnContext = { authorId: null, mentionedApps: [] };
  const messageId = input.messageId && isValidUUID(input.messageId) ? input.messageId : null;
  let row: TurnAuthorRow | undefined;
  try {
    const result = await pool.query<TurnAuthorRow>(
      `SELECT
         t.created_by::text AS task_created_by,
         (SELECT am.content FROM agent_messages am WHERE am.id = $2::uuid) AS message_content
       FROM tasks t
       WHERE t.id = $1`,
      [input.taskId, messageId],
    );
    row = result.rows[0];
  } catch (err) {
    log.warn("failed to resolve agent turn author", {
      task_id: input.taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    return empty;
  }
  if (!row) return empty;
  const content = asObject(row.message_content);
  return {
    authorId: hasExternalVia(content) ? null : (authorIdFromContent(content) ?? normalizeUserId(row.task_created_by)),
    mentionedApps: mentionedAppsFromContent(content),
  };
}

function hasExternalVia(content: Record<string, unknown> | null): boolean {
  const author = asObject(content?.author);
  return asObject(author?.via) !== null;
}

function mentionedAppsFromContent(content: Record<string, unknown> | null): PromptAppPayload[] {
  const raw = content?.apps;
  if (!Array.isArray(raw)) return [];
  const apps: PromptAppPayload[] = [];
  for (const entry of raw) {
    const app = asObject(entry);
    if (!app) continue;
    const installationId = normalizeUserId(app.installationId);
    const slug = typeof app.slug === "string" ? app.slug : null;
    const displayName = typeof app.displayName === "string" ? app.displayName : null;
    if (!installationId || !slug || !displayName) continue;
    apps.push({ installationId, slug, displayName });
  }
  return apps;
}

function authorIdFromContent(content: Record<string, unknown> | null): string | null {
  if (!content) return null;
  const author = asObject(content.author);
  if (!author) return null;
  return normalizeUserId(author.id);
}

function normalizeUserId(value: unknown): string | null {
  return typeof value === "string" && isValidUUID(value) ? value : null;
}

/** `content` is JSONB: pg may hand back a parsed object or a JSON string. */
function asObject(raw: unknown): Record<string, unknown> | null {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
