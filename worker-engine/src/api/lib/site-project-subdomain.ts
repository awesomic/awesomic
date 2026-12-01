import { hostnameFromSiteSlug } from "@/api/lib/site-domain-helpers.ts";
import { validateSiteSlug } from "@/api/lib/site-slug-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFreeSubdomains } from "@/modules/projects/index.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";

type SiteDomainQueryable = Pick<PgPool, "query">;

export interface ProjectFreeSubdomainRow {
  id: string;
  site_id: string;
  hostname: string;
  kind: "free_subdomain" | "custom";
  status: "pending" | "active" | "disabled";
  is_primary: boolean;
  created_at: string;
  updated_at: string;
}

export async function lockProjectFreeSubdomain(queryable: SiteDomainQueryable, projectId: string): Promise<void> {
  await queryable.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [projectId]);
}

export async function findProjectFreeSubdomainSiteId(
  queryable: SiteDomainQueryable,
  projectId: string,
): Promise<string | null> {
  const res = await queryable.query<{ id: string }>(
    `SELECT s.id
       FROM site_domains sd
       JOIN sites s ON s.id = sd.site_id
       JOIN projects p ON p.id = s.project_id
      WHERE s.project_id = $1
        AND p.status = 'active'
        AND s.status <> 'archived'
        AND sd.kind = 'free_subdomain'
        AND sd.status <> 'disabled'
      ORDER BY sd.is_primary DESC, sd.created_at ASC, s.updated_at DESC, s.id DESC
      LIMIT 1`,
    [projectId],
  );
  return res.rows[0]?.id ?? null;
}

export async function insertProjectFreeSubdomainIfMissing(
  queryable: SiteDomainQueryable,
  args: { projectId: string; siteId: string; hostname: string },
): Promise<ProjectFreeSubdomainRow | null> {
  const res = await queryable.query<ProjectFreeSubdomainRow>(
    `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
     SELECT target_site.id, $2, 'free_subdomain', 'active', TRUE
       FROM sites target_site
       JOIN projects target_project ON target_project.id = target_site.project_id
      WHERE target_site.id = $1
        AND target_site.project_id = $3
        AND target_project.status = 'active'
        AND NOT EXISTS (
        SELECT 1
          FROM site_domains existing_domain
          JOIN sites existing_site ON existing_site.id = existing_domain.site_id
         WHERE existing_site.project_id = $3
           AND existing_site.status <> 'archived'
           AND existing_domain.kind = 'free_subdomain'
           AND existing_domain.status <> 'disabled'
      )
     RETURNING *`,
    [args.siteId, args.hostname, args.projectId],
  );
  return res.rows[0] ?? null;
}

export async function moveProjectFreeSubdomain(
  queryable: SiteDomainQueryable,
  args: { projectId: string; siteId: string; hostname: string },
): Promise<ProjectFreeSubdomainRow> {
  const existing = await queryable.query<ProjectFreeSubdomainRow>(
    `SELECT existing_domain.*
       FROM site_domains existing_domain
       JOIN sites existing_site ON existing_site.id = existing_domain.site_id
       JOIN projects existing_project ON existing_project.id = existing_site.project_id
      WHERE existing_site.project_id = $1
        AND existing_project.status = 'active'
        AND existing_site.status <> 'archived'
        AND existing_domain.kind = 'free_subdomain'
        AND existing_domain.status <> 'disabled'
      ORDER BY existing_domain.is_primary DESC, existing_domain.created_at ASC
      LIMIT 1
      FOR UPDATE OF existing_domain`,
    [args.projectId],
  );
  const existingDomain = existing.rows[0];
  if (!existingDomain) {
    const inserted = await insertProjectFreeSubdomainIfMissing(queryable, args);
    if (!inserted) throw new NotFoundError("domain", args.hostname);
    return inserted;
  }

  const updated = await queryable.query<ProjectFreeSubdomainRow>(
    `UPDATE site_domains
        SET site_id = $2,
            hostname = $3,
            status = 'active',
            is_primary = NOT EXISTS (
              SELECT 1
                FROM site_domains selected_domain
               WHERE selected_domain.site_id = $2
                 AND selected_domain.id <> $1
                 AND selected_domain.status = 'active'
                 AND selected_domain.is_primary = TRUE
            ),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [existingDomain.id, args.siteId, args.hostname],
  );
  const moved = updated.rows[0];
  if (!moved) throw new NotFoundError("domain", existingDomain.id);
  return moved;
}

/**
 * Rename the project's free `<slug>.<sites base domain>` link to `slug`, moving the
 * existing hostname in place: the old link stops resolving at once. Shared by
 * the Publishing settings route and the agent's `rename_site_link` tool.
 */
export async function renameProjectFreeSubdomain(
  pool: PgPool,
  args: { projectId: string; siteId: string; slug: string },
): Promise<string> {
  const slug = validateSiteSlug(args.slug);
  const hostname = hostnameFromSiteSlug(slug);
  const conflict = await pool.query(
    `SELECT 1
       WHERE EXISTS (
         SELECT 1
           FROM site_domains sd
           JOIN sites s ON s.id = sd.site_id
          WHERE lower(sd.hostname) = lower($1)
            AND NOT (s.project_id = $2 AND sd.kind = 'free_subdomain')
       ) OR EXISTS (
         SELECT 1 FROM vercel_app_domains WHERE lower(hostname) = lower($1)
       )
       LIMIT 1`,
    [hostname, args.projectId],
  );
  if (conflict.rows.length > 0) throw new ValidationError("subdomain is already taken");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectFreeSubdomain(client, args.projectId);
    await client.query(`UPDATE sites SET slug = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3`, [
      slug,
      args.siteId,
      args.projectId,
    ]);
    await moveProjectFreeSubdomain(client, { projectId: args.projectId, siteId: args.siteId, hostname });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    // Another project took the same name between the check above and this
    // write; the hostname's unique index refuses it the same way.
    if ((err as { code?: unknown }).code === "23505") throw new ValidationError("subdomain is already taken");
    throw err;
  } finally {
    client.release();
  }
  return hostname;
}

/** Retire every live Studio-owned hostname for a project during archival. */
export async function disableProjectFreeSubdomains(queryable: SiteDomainQueryable, projectId: string): Promise<void> {
  await queryable.query(
    `UPDATE site_domains sd
        SET status = 'disabled',
            is_primary = FALSE,
            updated_at = NOW()
       FROM sites s
      WHERE sd.site_id = s.id
        AND s.project_id = $1
        AND sd.kind = 'free_subdomain'
        AND sd.status <> 'disabled'`,
    [projectId],
  );
}

/** The free-subdomain rules a project archive follows, handed to the projects module's lifecycle. */
export const PROJECT_FREE_SUBDOMAINS: ProjectFreeSubdomains = {
  lock: lockProjectFreeSubdomain,
  disable: disableProjectFreeSubdomains,
};
