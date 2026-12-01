/**
 * What every project lifecycle write shares, for the customer routes and Operations alike: the
 * row write with its archive side effect, the transaction it runs in, and the dependencies the
 * caller hands in.
 *
 * Archiving follows the product's site rule: under the project's free-subdomain lock (taken
 * before the project row, the order every free-subdomain writer uses), the row is archived and
 * its free subdomains are turned off in the same transaction; after the commit the project's
 * shared VM is retired if idle. Restoring does not turn the subdomains back on. Tasks,
 * collaborators, sites, custom domains and the Marketplace link are never touched.
 */

import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import type { RuntimeTurnLockClient } from "@/queue/runtime-turn-lock.ts";
import { CLOUD_RUNNER_NAME } from "@/runtime/runtime-wire.ts";
import type { CloudRunnerProjectRunnersRetirer } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import { retireProjectVmIfFree } from "@/sandbox/project-vm-reaper.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { NotFoundError } from "@/shared/errors.ts";
import { createLogger, formatErrorChain } from "@/shared/logger.ts";
import type { ProjectActivityActor, ProjectLifecycleFacts } from "../domain/lifecycle.ts";
import {
  findProjectLifecycleRow,
  type ProjectQueryable,
  type ProjectRowPatch,
  updateProjectRow,
} from "../infra/project-repository.ts";

const log = createLogger("project-lifecycle");

/**
 * The site-domain rules an archive follows. They live with the site routes
 * (`api/lib/site-project-subdomain.ts`), so the caller hands them in.
 */
export interface ProjectFreeSubdomains {
  lock(db: ProjectQueryable, projectId: string): Promise<void>;
  disable(db: ProjectQueryable, projectId: string): Promise<void>;
}

export interface ProjectLifecycle {
  pool: PgPool;
  freeSubdomains: ProjectFreeSubdomains;
  /** Destroys the project's shared VM when no turn holds it; fire-and-forget after an archive. */
  retireProjectVm(projectId: string): Promise<unknown>;
}

export function createProjectLifecycle(input: {
  pool: PgPool;
  freeSubdomains: ProjectFreeSubdomains;
  /** The dedicated turn-lock pool: an archive never takes a lifecycle lock on the API pool. */
  lockPool?: Pick<PgPool, "connect">;
  retireCloudRunnerProjectRunners?: CloudRunnerProjectRunnersRetirer;
  retireProjectVm?: (projectId: string) => Promise<unknown>;
}): ProjectLifecycle {
  const lockPool = input.lockPool ?? input.pool;
  const retireProjectVm =
    input.retireProjectVm ??
    (async (projectId: string) => {
      let handledByCloudRunner = false;
      try {
        handledByCloudRunner = (await input.retireCloudRunnerProjectRunners?.(projectId)) ?? false;
      } catch (error) {
        log.warn(`archived project ${CLOUD_RUNNER_NAME} retirement failed; the lifecycle sweep retries`, {
          project_id: projectId,
          error: formatErrorChain(error),
        });
        return;
      }
      if (!handledByCloudRunner && loadConfigSafe().useVercelSandbox === true) {
        await retireProjectVmIfFree(
          { connect: async () => (await lockPool.connect()) as unknown as RuntimeTurnLockClient },
          projectId,
        );
      }
    });
  return { pool: input.pool, freeSubdomains: input.freeSubdomains, retireProjectVm };
}

/**
 * The one write of a project row: the patch, and when it archives, the free subdomains turned
 * off in the same transaction. The caller holds the free-subdomain lock when it archives.
 */
export async function writeProjectUpdate(
  db: ProjectQueryable,
  lifecycle: ProjectLifecycle,
  projectId: string,
  patch: ProjectRowPatch,
): Promise<void> {
  await updateProjectRow(db, projectId, patch);
  if (patch.status === "archived") await lifecycle.freeSubdomains.disable(db, projectId);
}

/** Runs `work` in one transaction, first taking the project's free-subdomain lock when asked. */
export async function inProjectTransaction<T>(
  lifecycle: ProjectLifecycle,
  input: { projectId: string; lockFreeSubdomains: boolean },
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await lifecycle.pool.connect();
  try {
    await client.query("BEGIN");
    if (input.lockFreeSubdomains) await lifecycle.freeSubdomains.lock(client, input.projectId);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The project's lifecycle facts, or null when it does not exist. `forUpdate` (inside a
 * transaction) holds the row so the action decides on the state it writes over.
 */
export async function readLifecycleFacts(
  db: ProjectQueryable,
  projectId: string,
  options: { forUpdate: boolean },
): Promise<ProjectLifecycleFacts | null> {
  const row = await findProjectLifecycleRow(db, projectId, options);
  return row ? { id: row.id, teamId: row.team_id, name: row.name, kind: row.kind, status: row.status } : null;
}

export async function lockLifecycleFacts(db: ProjectQueryable, projectId: string): Promise<ProjectLifecycleFacts> {
  const facts = await readLifecycleFacts(db, projectId, { forUpdate: true });
  if (!facts) throw new NotFoundError("project", projectId);
  return facts;
}

/**
 * One entry in the team's project activity feed, the same shape the product writes. It is written
 * in the change's own transaction: a change is never committed without its entry, and a failed
 * entry rolls the change back instead of answering an error for a change that was made.
 */
export async function recordLifecycleActivity(
  db: ProjectQueryable,
  projectId: string,
  actor: ProjectActivityActor,
  event: { action: "created" | "renamed" | "updated" | "deleted"; summary: string; metadata: Record<string, unknown> },
): Promise<void> {
  await recordProjectActivity(db, {
    projectId,
    actorUserId: actor.actorUserId,
    entityKind: "project",
    entityId: projectId,
    action: event.action,
    summary: event.summary,
    metadata: actor.source ? { ...event.metadata, source: actor.source } : event.metadata,
  });
}
