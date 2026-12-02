import type { PgPool } from "@/db/pool.ts";
import { externalTalentChatOtherAuthorSql } from "@/projects/external-talent-access.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import { decryptTeamSecret, isTeamSecretCryptoConfigured } from "@/secrets/team-secrets.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("agent-tool-credentials");

export type AgentToolCredentialScope = "team" | "project" | "task";

export interface ResolveAgentToolCredentialInput {
  teamId: string;
  projectId?: string | null;
  taskId?: string | null;
  /** The person the credential is used for; their team group may withhold the team's. */
  actorUserId?: string | null;
  slug: string;
  secretKeys: readonly string[];
}

export interface ResolvedAgentToolCredential {
  secret: string;
  secretKey: string;
  installationId: string;
  createdBy: string | null;
  settings: unknown;
  sourceScope: AgentToolCredentialScope;
}

interface AgentToolCredentialRow {
  installation_id: string;
  secret_key: string;
  ciphertext: string;
  created_by: string | null;
  settings: unknown;
  source_scope: AgentToolCredentialScope;
}

export async function resolveAgentToolCredential(
  pool: PgPool,
  input: ResolveAgentToolCredentialInput,
): Promise<ResolvedAgentToolCredential | null> {
  if (input.secretKeys.length === 0 || !isTeamSecretCryptoConfigured()) return null;

  const params: unknown[] = [input.teamId, input.actorUserId ?? null, input.projectId ?? null, input.taskId ?? null];
  // The team's credential is team shared work: not for a person whose team group
  // sees only their own work, nor in a project such a person made (the keychain rule).
  // With no person named, the chat's creator is judged. A client writing in a Marketplace
  // talent's chat never gets the talent team's credential.
  const teamCredentialPerson =
    "COALESCE($2::uuid, (SELECT withheld_task.created_by FROM tasks withheld_task WHERE withheld_task.id = $4::uuid))";
  const teamCredentialWithheld = `(
    ${viewerScopeSql("$1::uuid", teamCredentialPerson)} = 'own'
    OR ${externalTalentChatOtherAuthorSql("$4::uuid", teamCredentialPerson)}
    OR EXISTS (
      SELECT 1 FROM projects withheld_project
       WHERE withheld_project.id = $3::uuid
         AND withheld_project.created_by IS NOT NULL
         AND ${viewerScopeSql("withheld_project.team_id", "withheld_project.created_by")} = 'own'))`;
  const scopes = [`(mb.scope_type = 'team' AND mb.scope_id IS NULL AND NOT ${teamCredentialWithheld})`];
  if (input.projectId) {
    scopes.push(`(mb.scope_type = 'project' AND mb.scope_id = $3::uuid)`);
  }
  if (input.taskId) {
    scopes.push(`(mb.scope_type = 'task' AND mb.scope_id = $4::uuid)`);
  }

  params.push(input.slug);
  const slugParam = params.length;
  params.push([...input.secretKeys]);
  const secretKeysParam = params.length;

  const result = await pool.query<AgentToolCredentialRow>(
    `SELECT
        mi.id::text AS installation_id,
        s.secret_key,
        s.ciphertext,
        s.created_by::text,
        mi.settings,
        CASE mb.scope_type
          WHEN 'task' THEN 'task'
          WHEN 'project' THEN 'project'
          ELSE 'team'
        END AS source_scope
       FROM mcp_bindings mb
       JOIN mcp_installations mi ON mi.id = mb.installation_id
       JOIN mcp_servers ms ON ms.id = mb.server_id
       JOIN mcp_installation_secrets s ON s.installation_id = mi.id
      WHERE mb.team_id = $1
        AND mb.enabled = TRUE
        AND mi.status = 'configured'
        AND ms.slug = $${slugParam}
        AND s.secret_key = ANY($${secretKeysParam}::text[])
        AND (${scopes.join(" OR ")})
      ORDER BY
        CASE mb.scope_type
          WHEN 'task' THEN 3
          WHEN 'project' THEN 2
          WHEN 'team' THEN 1
          ELSE 0
        END DESC,
        s.rotated_at DESC
      LIMIT 1`,
    params,
  );

  const row = result.rows[0];
  if (!row) return null;
  try {
    return {
      secret: decryptTeamSecret(row.ciphertext),
      secretKey: row.secret_key,
      installationId: row.installation_id,
      createdBy: row.created_by,
      settings: row.settings,
      sourceScope: row.source_scope,
    };
  } catch (err) {
    log.warn("failed to decrypt Agent Tool credential", {
      installation_id: row.installation_id,
      tool_slug: input.slug,
      secret_key: row.secret_key,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
