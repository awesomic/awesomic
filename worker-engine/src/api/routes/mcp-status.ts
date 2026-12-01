import { requiredSecretKeys } from "@/secrets/mcp-secret-schema.ts";
import type { McpQueryable } from "./mcp-installation-ops.ts";

export type ComputedInstallationStatus = "configured" | "needs_config";
export type RecomputableMcpInstallationStatus = "needs_config" | "configured" | "disabled" | "quarantined" | "revoked";

/**
 * An installation is `configured` once every required secret has been stored.
 * Tools that declare no required secrets are configured immediately on install;
 * this is what lets a read-only remote tool be enabled without inventing a
 * fake secret. Other lifecycle states (disabled / revoked / quarantined) are
 * owned by explicit operator actions and are not computed here.
 */
export function computeInstallationStatus(
  secretSchema: unknown,
  storedSecretKeys: readonly string[],
): ComputedInstallationStatus {
  const stored = new Set(storedSecretKeys);
  return requiredSecretKeys(secretSchema).every((key) => stored.has(key)) ? "configured" : "needs_config";
}

/**
 * Reconcile an installation's `status` against its stored secrets. Explicit
 * lifecycle states are never rewritten by the computed secret-ready status.
 */
export async function recomputeMcpInstallationStatus(
  /** Pool or in-transaction client: custom-server registration recomputes inside its BEGIN. */
  pool: McpQueryable,
  installationId: string,
): Promise<RecomputableMcpInstallationStatus | null> {
  const result = await pool.query<{
    status: RecomputableMcpInstallationStatus;
    secret_schema: unknown;
    stored: string[];
  }>(
    `SELECT mi.status,
            msv.secret_schema,
            COALESCE(array_agg(s.secret_key) FILTER (WHERE s.secret_key IS NOT NULL), ARRAY[]::text[]) AS stored
       FROM mcp_installations mi
       JOIN mcp_server_versions msv ON msv.id = mi.version_id
       LEFT JOIN mcp_installation_secrets s ON s.installation_id = mi.id
      WHERE mi.id = $1
      GROUP BY mi.id, mi.status, msv.secret_schema`,
    [installationId],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.status !== "needs_config" && row.status !== "configured") return row.status;
  const next = computeInstallationStatus(row.secret_schema, row.stored ?? []);
  if (next === row.status) return row.status;
  await pool.query(`UPDATE mcp_installations SET status = $2, updated_at = now() WHERE id = $1`, [
    installationId,
    next,
  ]);
  return next;
}
