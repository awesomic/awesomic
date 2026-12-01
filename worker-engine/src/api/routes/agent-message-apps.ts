import { personalAppAuthorSql } from "@/agent/mcp-bindings.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, ValidationError } from "@/shared/index.ts";
import type { PromptAppPayload } from "@/shared/types/events.ts";

const MAX_SELECTED_APPS = 10;

interface PromptAppRow {
  installation_id: string;
  slug: string;
  display_name: string;
}

/**
 * Installed-app ids the user picked from the `/` menu. Untrusted request data:
 * parsed once here, never re-derived from prompt text downstream.
 */
export function parseAppIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ValidationError("app_ids must be an array", { app_ids: "must be an array" });
  }
  if (raw.length > MAX_SELECTED_APPS) {
    throw new ValidationError(`too many apps selected (max ${MAX_SELECTED_APPS})`, {
      app_ids: `max ${MAX_SELECTED_APPS}`,
    });
  }
  const appIds: string[] = [];
  const seen = new Set<string>();
  for (const appId of raw) {
    if (typeof appId !== "string" || !isValidUUID(appId)) {
      throw new ValidationError("app_ids must contain valid UUIDs", { app_ids: "must contain valid UUIDs" });
    }
    if (!seen.has(appId)) {
      seen.add(appId);
      appIds.push(appId);
    }
  }
  return appIds;
}

/**
 * Confirm every picked app is still installed for this team and still bound to
 * this task's scope chain. Existence only — no secret decryption happens here;
 * the runtime binding resolver owns credentials at mount time. Scope matching
 * mirrors `resolveRuntimeMcpState` so the `/` menu cannot admit an app the turn
 * would not be able to mount.
 */
export async function resolvePromptApps(
  pool: PgPool,
  input: {
    appIds: readonly string[];
    taskId: string;
    teamId: string | null;
    userId: string;
  },
): Promise<PromptAppPayload[]> {
  if (input.appIds.length === 0) return [];
  if (!input.teamId) {
    throw new ValidationError("apps can only be used in team chats", { app_ids: "team chat required" });
  }

  const result = await pool.query<PromptAppRow>(
    `SELECT DISTINCT
            mi.id::text AS installation_id,
            ms.slug,
            ms.display_name
       FROM tasks t
       JOIN mcp_installations mi ON mi.id = ANY($1::uuid[])
       JOIN mcp_servers ms ON ms.id = mi.server_id
       JOIN mcp_bindings mb ON mb.installation_id = mi.id
      WHERE t.id = $2
        AND mi.team_id = $3
        AND mb.team_id = $3
        AND mb.enabled = TRUE
        AND mi.status = 'configured'
        AND ms.status = 'active'
        AND ${personalAppAuthorSql("ms", "$4")}
        AND (
          (mb.scope_type = 'team' AND mb.scope_id IS NULL)
          OR (mb.scope_type = 'project' AND mb.scope_id = t.project_id)
          OR (mb.scope_type = 'task' AND mb.scope_id = t.id)
          OR (mb.scope_type = 'user' AND mb.scope_id = $4)
        )`,
    [input.appIds, input.taskId, input.teamId, input.userId],
  );

  const rowByInstallationId = new Map(result.rows.map((row) => [row.installation_id, row]));
  return input.appIds.map((installationId) => {
    const row = rowByInstallationId.get(installationId);
    if (!row) {
      throw new ValidationError("App no longer available", { app_ids: installationId });
    }
    return { installationId: row.installation_id, slug: row.slug, displayName: row.display_name };
  });
}
