// Not in the open-source edition. Private source: same path.
// Task-mode chat sandboxes are Vercel sandboxes, which this edition never creates. The agent worker
// builds this guard at boot, so it must not throw; with no sandboxes it is never asked, and if it
// were it would keep the sandbox.
import type { PgPool } from "@/db/pool.ts";

export const IDLE_DESTROY_FENCE_CONCURRENCY = 2;

export function createWarmLeaseIdleDestroyGuard(_input: {
  lockPool: Pick<PgPool, "connect">;
  queryPool: Pick<PgPool, "query">;
}): (input: { taskId: string; idleSinceMs: number }) => Promise<{ action: "keep"; reason: "task_busy" }> {
  return async () => ({ action: "keep", reason: "task_busy" });
}
