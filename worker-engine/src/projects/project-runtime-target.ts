import type { PgPool } from "@/db/pool.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";

/** A project on the hosted cloud runner stores the runner's provider value as its target. */
export const PROJECT_RUNTIME_TARGET_CLOUD_RUNNER = RUNTIME_PROVIDER_CLOUD_RUNNER;
const PROJECT_RUNTIME_TARGETS = ["vercel", PROJECT_RUNTIME_TARGET_CLOUD_RUNNER] as const;
export type ProjectRuntimeTarget = (typeof PROJECT_RUNTIME_TARGETS)[number];

export function parseProjectRuntimeTarget(value: unknown): ProjectRuntimeTarget {
  if ((PROJECT_RUNTIME_TARGETS as readonly unknown[]).includes(value)) return value as ProjectRuntimeTarget;
  throw new Error(`Invalid project runtime target: ${String(value)}`);
}

export async function readProjectRuntimeTarget(
  pool: Pick<PgPool, "query">,
  projectId: string,
): Promise<ProjectRuntimeTarget> {
  const { rows } = await pool.query<{ target: unknown }>(
    `SELECT target FROM project_runtime_target WHERE project_id = $1`,
    [projectId],
  );
  return rows[0] ? parseProjectRuntimeTarget(rows[0].target) : "vercel";
}
