import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { encryptKeychainValue } from "@/secrets/keychain.ts";
import { ConflictError, ValidationError } from "@/shared/index.ts";
import { keychainMaskedTail } from "@/shared/keychain-name.ts";
import type { KeychainScopeType } from "./resolve.ts";

/** Any pool or in-transaction client. */
export type KeychainQueryable = Pick<PgPool, "query">;

/** What the API may show about an entry. The value itself never leaves. */
export interface KeychainEntryMetadata {
  id: string;
  team_id: string;
  scope_type: KeychainScopeType;
  scope_id: string;
  name: string;
  masked_tail: string | null;
  description: string | null;
  sealed: boolean;
  sealed_host: string | null;
  sealed_header: string | null;
  updated_by: string | null;
  updated_by_name: string | null;
  created_at: string;
  updated_at: string;
}

/** A row as a turn reads it: the ciphertext, and only what delivery needs besides. */
export interface KeychainTurnRow {
  id: string;
  team_id: string;
  scope_type: KeychainScopeType;
  scope_id: string;
  name: string;
  ciphertext: string;
  sealed: boolean;
  sealed_host: string | null;
  sealed_header: string | null;
}

const METADATA_COLUMNS = `k.id::text, k.team_id::text, k.scope_type, k.scope_id::text, k.name, k.masked_tail,
  k.description, k.sealed, k.sealed_host, k.sealed_header, k.updated_by::text, u.name AS updated_by_name,
  k.created_at::text, k.updated_at::text`;

export async function listKeychainEntries(
  db: KeychainQueryable,
  scopeType: KeychainScopeType,
  scopeId: string,
): Promise<KeychainEntryMetadata[]> {
  const result = await db.query<KeychainEntryMetadata>(
    `SELECT ${METADATA_COLUMNS}
       FROM keychain_entries k
       LEFT JOIN users u ON u.id = k.updated_by
      WHERE k.scope_type = $1 AND k.scope_id = $2
      ORDER BY k.name`,
    [scopeType, scopeId],
  );
  return result.rows;
}

export async function getKeychainEntry(db: KeychainQueryable, id: string): Promise<KeychainEntryMetadata | null> {
  const result = await db.query<KeychainEntryMetadata>(
    `SELECT ${METADATA_COLUMNS}
       FROM keychain_entries k
       LEFT JOIN users u ON u.id = k.updated_by
      WHERE k.id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

export interface KeychainEntryWrite {
  teamId: string;
  scopeType: KeychainScopeType;
  scopeId: string;
  name: string;
  value: string;
  description: string | null;
  sealed: boolean;
  sealedHost: string | null;
  sealedHeader: string | null;
  updatedBy: string;
}

/**
 * Create or replace the entry for (scope, name). The ciphertext is bound to the
 * row id, so a replacement keeps the existing id; an entry created by someone
 * else between the read and the write is a conflict, not an overwrite. A
 * personal key is one per name across the person's teams, so saving it from
 * another team is refused rather than moving it there.
 */
export async function upsertKeychainEntry(db: KeychainQueryable, input: KeychainEntryWrite): Promise<string> {
  const existing = await db.query<{ id: string; team_id: string }>(
    "SELECT id::text, team_id::text FROM keychain_entries WHERE scope_type = $1 AND scope_id = $2 AND name = $3",
    [input.scopeType, input.scopeId, input.name],
  );
  const current = existing.rows[0];
  if (input.scopeType === "user" && current && current.team_id !== input.teamId) {
    throw new ValidationError("This personal key belongs to your other team; delete it there first");
  }
  const id = current?.id ?? randomUUID();
  const ciphertext = encryptKeychainValue(
    { id, scopeType: input.scopeType, scopeId: input.scopeId, name: input.name },
    input.value,
  );
  const result = await db.query<{ id: string }>(
    `INSERT INTO keychain_entries
       (id, team_id, scope_type, scope_id, name, ciphertext, masked_tail, description,
        sealed, sealed_host, sealed_header, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (scope_type, scope_id, name) DO UPDATE
       SET team_id = EXCLUDED.team_id, ciphertext = EXCLUDED.ciphertext, masked_tail = EXCLUDED.masked_tail,
           description = EXCLUDED.description, sealed = EXCLUDED.sealed, sealed_host = EXCLUDED.sealed_host,
           sealed_header = EXCLUDED.sealed_header, updated_by = EXCLUDED.updated_by, updated_at = NOW()
       WHERE keychain_entries.id = EXCLUDED.id
     RETURNING id::text`,
    [
      id,
      input.teamId,
      input.scopeType,
      input.scopeId,
      input.name,
      ciphertext,
      keychainMaskedTail(input.value),
      input.description,
      input.sealed,
      input.sealedHost,
      input.sealedHeader,
      input.updatedBy,
    ],
  );
  if (!result.rows[0]) throw new ConflictError("This key was saved by someone else at the same time. Try again.");
  return id;
}

export async function deleteKeychainEntry(db: KeychainQueryable, id: string): Promise<boolean> {
  const result = await db.query("DELETE FROM keychain_entries WHERE id = $1", [id]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Sealed entries that would share one project VM's firewall policy with a new
 * sealed entry at (scope, name), not counting the entry it replaces. A team
 * entry reaches every project in the team, so it is measured against the
 * fullest project.
 */
export async function countSealedEntriesSharingPolicy(
  db: KeychainQueryable,
  target: { teamId: string; scopeType: "project" | "team"; scopeId: string; name: string },
): Promise<number> {
  const result = await db.query<{ count: number }>(
    `SELECT (
       (SELECT COUNT(*) FROM keychain_entries
         WHERE sealed AND scope_type = 'team' AND scope_id = $1
           AND NOT ($2 = 'team' AND name = $4))
       + CASE WHEN $2 = 'project' THEN
           (SELECT COUNT(*) FROM keychain_entries
             WHERE sealed AND scope_type = 'project' AND scope_id = $3 AND name <> $4)
         ELSE
           (SELECT COALESCE(MAX(per_project), 0) FROM (
              SELECT COUNT(*) AS per_project FROM keychain_entries
               WHERE sealed AND scope_type = 'project' AND team_id = $1
               GROUP BY scope_id) counts)
         END
     )::int AS count`,
    [target.teamId, target.scopeType, target.scopeId, target.name],
  );
  return result.rows[0]?.count ?? 0;
}

/**
 * Every entry that may apply to one turn: the project's, the project team's,
 * and — for a turn a person sent — that person's own entries saved in the
 * project's team. `resolveEffectiveEntries` picks the winner per name.
 */
export async function listKeychainEntriesForTurn(
  db: KeychainQueryable,
  scope: { projectId: string; teamId: string; userId: string | null },
): Promise<KeychainTurnRow[]> {
  const result = await db.query<KeychainTurnRow>(
    `SELECT id::text, team_id::text, scope_type, scope_id::text, name, ciphertext, sealed, sealed_host, sealed_header
       FROM keychain_entries
      WHERE (scope_type = 'project' AND scope_id = $1)
         OR (scope_type = 'team' AND scope_id = $2)
         OR ($3::uuid IS NOT NULL AND scope_type = 'user' AND scope_id = $3::uuid AND team_id = $2)`,
    [scope.projectId, scope.teamId, scope.userId],
  );
  return result.rows;
}
