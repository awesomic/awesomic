import type { PgPool } from "@/db/pool.ts";
import { projectFileIdFromSeedSource } from "./prompt-attachments.ts";
import type { WorkspaceSeedProvenance } from "./workspace.ts";

export interface RecordAgentSeedFileUsageInput {
  taskId: string;
  sessionId: string;
  provenance: readonly WorkspaceSeedProvenance[];
}

/**
 * Persist project files copied into a v2 task workspace. This is deliberately
 * sourced from workspace-seed.json provenance so the read API reflects what the
 * agent actually saw in cwd, not just what belongs to the project.
 */
export async function recordAgentSeedFileUsage(pool: PgPool, input: RecordAgentSeedFileUsageInput): Promise<void> {
  const sources = collectProjectFileSources(input.provenance);
  if (sources.length === 0) return;

  await pool.query(
    `WITH input(file_id, path) AS (
       SELECT * FROM unnest($3::uuid[], $4::text[])
     )
     INSERT INTO agent_file_usage (
       task_id,
       session_id,
       file_id,
       file_version_id,
       path,
       phase,
       role,
       usage_type
     )
     SELECT
       $1::uuid,
       $2::uuid,
       pf.id,
       pf.current_version_id,
       input.path,
       'workspace_seed',
       'agent',
       'reference_only'
     FROM input
     JOIN project_files pf ON pf.id = input.file_id
     ON CONFLICT DO NOTHING`,
    [input.taskId, input.sessionId, sources.map((source) => source.fileId), sources.map((source) => source.path)],
  );
}

function collectProjectFileSources(
  provenance: readonly WorkspaceSeedProvenance[],
): Array<{ fileId: string; path: string }> {
  const seen = new Map<string, string>();
  for (const file of provenance) {
    if (file.skippedReason) continue;
    const fileId = projectFileIdFromSeedSource(file.source);
    if (!fileId || seen.has(fileId)) continue;
    seen.set(fileId, file.path);
  }
  return [...seen.entries()].map(([fileId, path]) => ({ fileId, path }));
}
