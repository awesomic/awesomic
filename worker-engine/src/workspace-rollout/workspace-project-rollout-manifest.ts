import type { PgPool } from "@/db/pool.ts";
import { sha256 } from "./workspace-project-files-projection.ts";
import type { WorkspaceRolloutPlanEntry, WorkspaceRolloutPlanSourceKind } from "./workspace-project-rollout-plan.ts";

export const WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE = 2_000;

/**
 * Durable, ordinal-keyed record of exactly what a plan contained: the real
 * source/destination relative paths, not the hashes
 * `project_workspace_rollout_receipts` stores. Written once, in the same
 * transaction as the plan and receipts (`beginProjectWorkspaceRolloutApply`),
 * so a plan row and its manifest can never disagree. This is what lets
 * `rollbackWorkspaceProjectRollout` undo exactly what it published even when
 * live source re-derivation (`reconstructPlan`) can no longer be trusted —
 * see migration 197.
 */
export interface ProjectWorkspaceRolloutManifestRow {
  ordinal: number;
  entry_kind: "directory" | "file";
  source_kind: WorkspaceRolloutPlanSourceKind;
  source_id: string;
  source_relative_path: string;
  destination_relative_path: string;
  byte_sha256: string;
  size_bytes: number | string;
  mode_bits: number;
}

/** No-op on an empty plan, matching the receipts insert's own empty-plan guard. */
export async function insertProjectWorkspaceRolloutManifest(
  client: Pick<PgPool, "query">,
  input: { projectId: string; operationId: string; entries: readonly WorkspaceRolloutPlanEntry[] },
): Promise<void> {
  if (input.entries.length === 0) return;
  for (let offset = 0; offset < input.entries.length; offset += WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE) {
    const entries = input.entries.slice(offset, offset + WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE);
    await client.query(
      `INSERT INTO project_workspace_rollout_plan_entries (
       project_id, operation_id, ordinal, entry_kind, source_kind, source_id,
       source_relative_path, destination_relative_path, byte_sha256, size_bytes, mode_bits
     )
     SELECT $1, $2, entry.*
       FROM UNNEST(
         $3::integer[], $4::text[], $5::text[], $6::uuid[],
         $7::text[], $8::text[], $9::text[], $10::bigint[], $11::integer[]
       ) AS entry(
         ordinal, entry_kind, source_kind, source_id,
         source_relative_path, destination_relative_path, byte_sha256, size_bytes, mode_bits
       )`,
      [
        input.projectId,
        input.operationId,
        entries.map((entry) => entry.ordinal),
        entries.map((entry) => entry.entryKind),
        entries.map((entry) => entry.sourceKind),
        entries.map((entry) => entry.sourceId),
        entries.map((entry) => entry.sourceRelativePath),
        entries.map((entry) => entry.destinationRelativePath),
        entries.map((entry) => entry.sha256),
        entries.map((entry) => entry.sizeBytes),
        entries.map((entry) => entry.mode),
      ],
    );
  }
}

export async function loadProjectWorkspaceRolloutManifest(
  client: Pick<PgPool, "query">,
  projectId: string,
  operationId: string,
): Promise<ProjectWorkspaceRolloutManifestRow[]> {
  const result = await client.query<ProjectWorkspaceRolloutManifestRow>(
    `SELECT ordinal, entry_kind, source_kind, source_id, source_relative_path,
            destination_relative_path, byte_sha256, size_bytes, mode_bits
       FROM project_workspace_rollout_plan_entries
      WHERE project_id = $1 AND operation_id = $2
      ORDER BY ordinal`,
    [projectId, operationId],
  );
  return result.rows;
}

/**
 * Key order MUST match `planWorkspaceProjectRollout`'s `entries` (ordinal
 * first, then the spread of the pre-ordinal entry object) exactly — this is
 * what `reconstructManifestFingerprint` hashes, and it must reproduce the
 * same `manifestFingerprint` the plan already committed.
 */
export function manifestRowToPlanEntry(row: ProjectWorkspaceRolloutManifestRow): WorkspaceRolloutPlanEntry {
  return {
    ordinal: row.ordinal,
    entryKind: row.entry_kind,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceRelativePath: row.source_relative_path,
    destinationRelativePath: row.destination_relative_path,
    sha256: row.byte_sha256,
    sizeBytes: Number(row.size_bytes),
    mode: row.mode_bits,
  };
}

/** Reproduces `planWorkspaceProjectRollout`'s `manifestFingerprint` from durable entries. */
export function reconstructManifestFingerprint(entries: readonly WorkspaceRolloutPlanEntry[]): string {
  return sha256(JSON.stringify(entries));
}
