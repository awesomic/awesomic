/**
 * POST /trends/detect {url} — suggest the models and agents behind a chat link
 * for the Trends submit form (auth).
 *
 * The link resolves to a task (a `/showcase/:id` link first follows that
 * item's submitted link, one hop); the caller must be able to view that chat
 * (`requireTaskViewer`). Every miss — a link that is not a chat, a bad
 * id, an unknown task, session or showcase item, or a task the caller cannot see — returns
 * the same empty suggestion, so the response never confirms that a task exists.
 * Suggestions are author-editable; nothing here marks them verified.
 */

import {
  extractSharedSessionIdFromUrl,
  extractShowcaseIdFromUrl,
  extractTaskIdFromUrl,
} from "@/api/lib/gallery-run-authority.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { detectedTrendModels, trendCategoryHint } from "@/gallery-catalog/models.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

export type ChatLinkTarget =
  | { kind: "task"; id: string }
  | { kind: "session"; id: string }
  | { kind: "showcase"; id: string };

/**
 * The task, shared session or showcase item a submitted link names, or null
 * for any other link. The paths are the ones the submit form accepts
 * (ui/src/lib/trend-submission-link.ts): `/tasks/:id`, `/showcase/:id` and
 * `/share/agent/:id/preview`, parsed by the same helpers the run authority uses.
 */
export function parseChatLinkTarget(raw: string): ChatLinkTarget | null {
  const link = raw.trim();
  const target: ChatLinkTarget | null = (() => {
    const taskId = extractTaskIdFromUrl(link);
    if (taskId) return { kind: "task", id: taskId };
    const sessionId = extractSharedSessionIdFromUrl(link);
    if (sessionId) return { kind: "session", id: sessionId };
    const showcaseId = extractShowcaseIdFromUrl(link);
    return showcaseId ? { kind: "showcase", id: showcaseId } : null;
  })();
  return target && isValidUUID(target.id) ? target : null;
}

/** Every model spelling the task's chats recorded: harness, admitted models, provider-reported usage. */
const TASK_MODEL_SPELLINGS_SQL = `
  SELECT s.provider AS model FROM agent_sessions s WHERE s.task_id = $1
  UNION
  SELECT m.content->'executionContext'->>field.name
    FROM agent_sessions s
    JOIN agent_messages m ON m.session_id = s.id AND m.role = 'user'
   CROSS JOIN unnest(ARRAY['model', 'imageModel', 'videoModel']) AS field (name)
   WHERE s.task_id = $1
  UNION
  SELECT u.model
    FROM agent_sessions s
    JOIN usage_records u ON u.session_id = s.id AND u.type IN ('token', 'image_gen', 'video_gen')
   WHERE s.task_id = $1`;

function emptyDetection(): Response {
  return jsonResponse({ models: [], category_hint: null });
}

export function createGalleryDetectHandler(pool: PgPool) {
  async function resolveTaskId(target: ChatLinkTarget): Promise<string | null> {
    if (target.kind === "task") return target.id;
    if (target.kind === "showcase") {
      // One hop: a showcase item's own link, read as a task or session link only,
      // so a showcase pointing at another showcase stops here.
      const item = await pool.query<{ submitted_url: string | null }>(
        `SELECT submitted_url FROM gallery_items WHERE id = $1`,
        [target.id],
      );
      const next = parseChatLinkTarget(item.rows[0]?.submitted_url ?? "");
      return next && next.kind !== "showcase" ? resolveTaskId(next) : null;
    }
    const session = await pool.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [
      target.id,
    ]);
    return session.rows[0]?.task_id ?? null;
  }

  return async function handleDetectTrendModels(req: Request, ctx: AuthContext): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }
    const url = body && typeof body === "object" ? (body as { url?: unknown }).url : undefined;
    if (typeof url !== "string") throw new ValidationError("A chat link is required", { url: "required" });

    const target = parseChatLinkTarget(url);
    const taskId = target ? await resolveTaskId(target) : null;
    if (!taskId) return emptyDetection();
    try {
      await requireTaskViewer(pool, taskId, ctx);
    } catch (err) {
      if (err instanceof NotFoundError || err instanceof ForbiddenError) return emptyDetection();
      throw err;
    }

    const spellings = await pool.query<{ model: string | null }>(TASK_MODEL_SPELLINGS_SQL, [taskId]);
    const models = detectedTrendModels(spellings.rows.map((row) => row.model));
    if (models.length === 0) return emptyDetection();
    return jsonResponse({ models, category_hint: trendCategoryHint(models) });
  };
}
