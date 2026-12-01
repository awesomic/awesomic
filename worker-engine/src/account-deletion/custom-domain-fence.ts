/**
 * Where account deletion and an admin's custom-domain transfer (Operations, #4376) meet. Deletion
 * removes the Cloudflare registration of every custom domain on the projects it deletes; a
 * transfer moves a domain row between projects. Without a fence the two could cross:
 *
 *   - a domain moved OUT of a deleted project after deletion listed it would lose its
 *     registration while it now serves the receiving project;
 *   - a domain moved INTO a deleted project after deletion listed it would vanish with the
 *     project while its registration stayed behind, billed and unowned.
 *
 * Three rules close both: a transfer refuses any project an admitted deletion is deleting
 * (`projectsBeingDeleted`); deletion removes a registration only while it holds the hostname's
 * lock and still finds the row on a deleted project (`api/account-deletion-composition.ts`); and
 * deletion's final transaction locks the deleted projects' sites and refuses to drop them while a
 * custom domain it has not cleaned up sits on one (`assertDeletedProjectDomainsCleaned`).
 */

import type { PgPool } from "@/db/pool.ts";

type Queryable = Pick<PgPool, "query">;

/**
 * The states of a deletion the person has confirmed and that has not finished (migration 252).
 * `preview` is not a deletion yet and `complete` has no projects left, so neither fences anything;
 * a state added later is not fenced until it is named here.
 */
export const ACTIVE_ACCOUNT_DELETION_STATES = ["admitted", "running", "verifying"] as const;

/** Which of `projectIds` an admitted, unfinished account deletion is deleting. */
export async function projectsBeingDeleted(db: Queryable, projectIds: readonly string[]): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set();
  const res = await db.query<{ id: string }>(
    `SELECT DISTINCT deleted.id
       FROM account_deletion_operations operation
      CROSS JOIN LATERAL jsonb_array_elements_text(operation.preview_inventory->'deleted_project_ids') AS deleted(id)
      WHERE operation.state = ANY($1::text[])
        AND deleted.id = ANY($2::text[])`,
    [ACTIVE_ACCOUNT_DELETION_STATES, projectIds],
  );
  return new Set(res.rows.map((row) => row.id));
}

/** The effect key deletion records once a custom domain's Cloudflare cleanup is done. */
export function customDomainCleanupEffect(domainId: string): string {
  return `custom-domain:${domainId}`;
}

/**
 * Inside deletion's final transaction, before the projects are deleted: locks their sites (lowest
 * id first, the order a transfer locks them in), so no transfer can move a domain onto one until
 * the projects are gone, then refuses while a custom domain whose cleanup this deletion never ran
 * sits on one. The thrown code makes the deletion retry, and the retry's cleanup pass takes it.
 */
export async function assertDeletedProjectDomainsCleaned(
  client: Queryable,
  deletedProjectIds: readonly string[],
  completedEffects: ReadonlySet<string>,
): Promise<void> {
  if (deletedProjectIds.length === 0) return;
  await client.query(`SELECT id FROM sites WHERE project_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [
    deletedProjectIds,
  ]);
  const domains = await client.query<{ id: string }>(
    `SELECT domain.id
       FROM site_domains domain
       JOIN sites site ON site.id = domain.site_id
      WHERE site.project_id = ANY($1::uuid[]) AND domain.kind = 'custom'`,
    [deletedProjectIds],
  );
  if (domains.rows.some((domain) => !completedEffects.has(customDomainCleanupEffect(domain.id)))) {
    throw new Error("ACCOUNT_DELETION_CUSTOM_DOMAIN_ARRIVED");
  }
}
