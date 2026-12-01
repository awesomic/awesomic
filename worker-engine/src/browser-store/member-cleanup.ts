/**
 * What happens to browsers when a shared login, a member or an account goes.
 *
 * A shared login lives on in the other members' browsers as cookies the host
 * injected at start; deleting the row alone would leave them signed in. So the
 * site is forgotten in every other running browser of the project (the service)
 * and stripped from every other member's saved state (the store). The owner
 * stays signed in in their own browser: that session is theirs.
 *
 * Every step is idempotent and rows are deleted only after the sign-outs they
 * drive succeeded, so a failed removal is finished by retrying it.
 */
import type { BrowserService } from "@/browser/service-contract.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { PgBrowserStore } from "./store.ts";

const log = createLogger("browser-member-cleanup");

/**
 * The two service calls cleanup needs. Null where this worker runs no browser
 * service (no project VMs): then no browser can be running, and only the saved
 * rows are cleaned.
 */
export type BrowserCleanupService = Pick<BrowserService, "forgetSite" | "stopUserBrowser">;

type CleanupStore = Pick<PgBrowserStore, "profileUserIds" | "forgetSiteInState">;

/** Signs everyone but `ownerUserId` out of `site` in this project, running browsers and saved states. */
export async function forgetSharedSiteForOthers(
  store: CleanupStore,
  service: Pick<BrowserService, "forgetSite"> | null,
  input: { projectId: string; site: string; ownerUserId: string | null },
): Promise<void> {
  // Running browsers first, so the next state pull cannot write the site back.
  await service?.forgetSite({ projectId: input.projectId, site: input.site, keepUserId: input.ownerUserId });
  for (const userId of await store.profileUserIds(input.projectId)) {
    if (userId === input.ownerUserId) continue;
    await store.forgetSiteInState(input.projectId, userId, input.site);
  }
}

/**
 * A member leaves a project: their browser there is stopped, the logins they
 * shared with the project are forgotten by everyone else and deleted, and their
 * saved session and history there are deleted. Their own (user-scope) logins
 * stay with them. A browser that cannot be stopped is logged and the rows go
 * anyway: the person no longer has access to open it.
 */
export async function removeMemberBrowserData(
  pool: PgPool,
  service: BrowserCleanupService | null,
  input: { projectId: string; userId: string },
  store: CleanupStore = new PgBrowserStore(pool),
): Promise<void> {
  try {
    await service?.stopUserBrowser(input);
  } catch (error) {
    log.warn("removed member's browser could not be stopped; deleting its saved data anyway", {
      project_id: input.projectId,
      user_id: input.userId,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
  const shared = await pool.query<{ id: string; site: string }>(
    `SELECT id::text, site FROM browser_logins
      WHERE scope_type = 'project' AND scope_id = $1 AND owner_user_id = $2
      ORDER BY site`,
    [input.projectId, input.userId],
  );
  for (const { id, site } of shared.rows) {
    await forgetSharedSiteForOthers(store, service, { projectId: input.projectId, site, ownerUserId: input.userId });
    await pool.query("DELETE FROM browser_logins WHERE id = $1", [id]);
  }
  await pool.query("DELETE FROM browser_profiles WHERE project_id = $1 AND user_id = $2", [
    input.projectId,
    input.userId,
  ]);
  await pool.query("DELETE FROM browser_history WHERE project_id = $1 AND user_id = $2", [
    input.projectId,
    input.userId,
  ]);
}

/** The team's projects where the person has any browser data: a saved session, history, or a shared login. */
export async function browserProjectsInTeam(
  pool: PgPool,
  input: { teamId: string; userId: string },
): Promise<string[]> {
  const result = await pool.query<{ project_id: string }>(
    `SELECT p.id::text AS project_id
       FROM projects p
      WHERE p.team_id = $1
        AND (EXISTS (SELECT 1 FROM browser_profiles bp WHERE bp.project_id = p.id AND bp.user_id = $2)
          OR EXISTS (SELECT 1 FROM browser_history bh WHERE bh.project_id = p.id AND bh.user_id = $2)
          OR EXISTS (SELECT 1 FROM browser_logins bl
                      WHERE bl.scope_type = 'project' AND bl.scope_id = p.id AND bl.owner_user_id = $2))
      ORDER BY p.id`,
    [input.teamId, input.userId],
  );
  return result.rows.map((row) => row.project_id);
}

/**
 * Account deletion deleted these projects: the logins shared with them go too
 * (`browser_logins.scope_id` has no foreign key). Runs on the deletion's own
 * transaction, after the project rows are gone; a project still present keeps its logins.
 */
export async function removeDeletedProjectBrowserLogins(
  client: Pick<PgPool, "query">,
  projectIds: readonly string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  await client.query(
    `DELETE FROM browser_logins
      WHERE scope_type = 'project' AND scope_id = ANY($1::uuid[])
        AND NOT EXISTS (SELECT 1 FROM projects WHERE projects.id = browser_logins.scope_id)`,
    [projectIds],
  );
}

/**
 * Account deletion: every browser of the person is stopped, every login they
 * shared is forgotten by the other members, and all their browser rows are
 * deleted. Idempotent, so the deletion's effect can be retried.
 */
export async function removeAccountBrowserData(
  pool: PgPool,
  service: BrowserCleanupService | null,
  userId: string,
  store: CleanupStore = new PgBrowserStore(pool),
): Promise<void> {
  const projects = await pool.query<{ project_id: string }>(
    `SELECT project_id::text FROM browser_profiles WHERE user_id = $1
     UNION
     SELECT scope_id::text FROM browser_logins WHERE scope_type = 'project' AND owner_user_id = $1
     ORDER BY 1`,
    [userId],
  );
  for (const { project_id: projectId } of projects.rows) {
    await removeMemberBrowserData(pool, service, { projectId, userId }, store);
  }
  await pool.query("DELETE FROM browser_logins WHERE owner_user_id = $1", [userId]);
  await pool.query("DELETE FROM browser_history WHERE user_id = $1", [userId]);
}
