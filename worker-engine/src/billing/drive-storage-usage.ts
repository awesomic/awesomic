// Not in the open-source edition. Private source: same path.
// Drive storage billing is not here (no Vercel Drive): a usage sample is never recorded or billed.
import type { PgPool } from "@/db/pool.ts";

export async function recordProjectDriveUsedSample(
  _pool: Pick<PgPool, "query">,
  _input: { projectId: string; usedBytes: number; sampledAt: Date; sizeBytes?: number | null },
): Promise<void> {}
