/**
 * The two writes on `PATCH /tasks/:id` a Free member may make:
 *
 * - marking an assigned task Done or reopening it, as its creator or its assignee. Moving a
 *   person's own task between Active and Done is talking about the work, like a note
 *   (`routes/task-notes.ts`), not changing it; any other status, an unassigned task or a third
 *   person stays behind the plan write guard.
 * - renaming a Talent task (`source = 'human'`). A Talent task is paid through the Marketplace, not
 *   an agent plan, like every `marketplace.*` write the guard already exempts; the handler still
 *   checks edit rights, as it does for those. Renaming any other task stays guarded.
 *
 * Read only after the guard would refuse, so a paying member's PATCH costs no extra query.
 */

import type { PgPool } from "@/db/pool.ts";
import { isValidUUID } from "@/shared/validation.ts";

/** The route this allowance narrows (`server-route-entries.ts`). */
export const ASSIGNED_TASK_STATUS_ROUTE_ID = "tasks.update";
/** Done and Reopen: the task's `completed` and a person's Active column (`review`). */
export const ASSIGNED_TASK_PERSON_STATUSES: ReadonlySet<string> = new Set(["completed", "review"]);

const TASK_UPDATE_PATH = /^\/tasks\/([^/]+)$/;

/** Whether the body is exactly `{ "title": <string> }`; the handler validates the title itself. Pure. */
export function isTalentTitleBody(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "title" && typeof (body as { title: unknown }).title === "string";
}

/** Whether the body is exactly `{ "status": "completed" | "review" }`. Pure. */
export function isAssignedTaskStatusBody(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "status") return false;
  const status = (body as { status: unknown }).status;
  return typeof status === "string" && ASSIGNED_TASK_PERSON_STATUSES.has(status);
}

/** The task id of a `PATCH /tasks/:id` path, or null. Pure. */
export function taskIdFromUpdatePath(pathname: string): string | null {
  const id = TASK_UPDATE_PATH.exec(pathname)?.[1];
  return id && isValidUUID(id) ? id : null;
}

/**
 * Whether this PATCH is a Done/Reopen on an assigned task by its creator or assignee, or a
 * title-only rename of a Talent task. The caller is the first live session among `tokens`, in
 * `withAuth`'s order. The body is read from a clone, so the handler still reads the original.
 */
export async function admitsFreeMemberTaskUpdate(
  pool: Pick<PgPool, "query">,
  req: Request,
  tokens: string[],
): Promise<boolean> {
  if (req.method !== "PATCH") return false;
  const taskId = taskIdFromUpdatePath(new URL(req.url).pathname);
  if (!taskId) return false;
  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return false;
  }
  const statusChange = isAssignedTaskStatusBody(body);
  if (!statusChange && !isTalentTitleBody(body)) return false;
  const result = await pool.query<{ assigned_status: boolean; talent_rename: boolean }>(
    `SELECT (t.assigned_to IS NOT NULL AND caller.user_id IN (t.assigned_to, t.created_by)) AS assigned_status,
            (t.source = 'human') AS talent_rename
       FROM tasks t
       CROSS JOIN LATERAL (
         SELECT s.user_id
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.token = ANY($2::text[]) AND s.expires_at > NOW() AND u.disabled = FALSE
          ORDER BY array_position($2::text[], s.token)
          LIMIT 1
       ) caller
      WHERE t.id = $1`,
    [taskId, tokens],
  );
  const row = result.rows[0];
  return (statusChange ? row?.assigned_status : row?.talent_rename) === true;
}
