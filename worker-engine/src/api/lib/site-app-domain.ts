/**
 * Project app domains: which public hostname a RUNNING project app is served
 * on, and on-demand provisioning of the project's free subdomain when a server
 * project has never created a site. Reuses the exact site/domain rows that
 * static-site publishing manages in project settings — a custom domain
 * connected there automatically becomes the app's public URL.
 */

import { nextAvailableSlug } from "@/api/lib/site-auto-publish.ts";
import { hostnameFromSiteSlug } from "@/api/lib/site-domain-helpers.ts";
import { insertProjectFreeSubdomainIfMissing, lockProjectFreeSubdomain } from "@/api/lib/site-project-subdomain.ts";
import type { PgPool } from "@/db/pool.ts";

type Queryable = Pick<PgPool, "query">;

/** Fallback slug source when a project name can't be slugified (emoji-only, reserved). */
const FALLBACK_APP_SITE_NAME = "project-app";

/**
 * The hostname a project's app should be served on: an active custom domain
 * first (that is the point of connecting one), then the primary/free
 * subdomain. Null when the project has no site or no active domain.
 */
export async function findProjectAppHostname(queryable: Queryable, projectId: string): Promise<string | null> {
  const res = await queryable.query<{ hostname: string }>(
    `SELECT sd.hostname
       FROM site_domains sd
       JOIN sites s ON s.id = sd.site_id
       JOIN projects p ON p.id = s.project_id
      WHERE s.project_id = $1
        AND s.status <> 'archived'
        AND sd.status = 'active'
        AND (sd.kind = 'custom' OR p.status = 'active')
      ORDER BY (sd.kind = 'custom') DESC, sd.is_primary DESC, sd.created_at ASC
      LIMIT 1`,
    [projectId],
  );
  return res.rows[0]?.hostname ?? null;
}

/** Same https scheme every site serializer uses for public domains. */
export function projectAppPublicUrl(hostname: string): string {
  return `https://${hostname}/`;
}

/**
 * Ensure the project has a public hostname for its app: reuse the existing
 * active domain when present, otherwise create a draft site named after the
 * project and attach the project's free subdomain to it (same transaction +
 * advisory lock shape as site-auto-publish). Returns the hostname.
 */
export async function ensureProjectAppHostname(pool: PgPool, projectId: string): Promise<string | null> {
  const existing = await findProjectAppHostname(pool, projectId);
  if (existing) return existing;

  const project = await pool.query<{ name: string | null }>(
    `SELECT name FROM projects WHERE id = $1 AND status = 'active'`,
    [projectId],
  );
  if (!project.rows[0]) return null;
  const siteName = project.rows[0].name?.trim() || FALLBACK_APP_SITE_NAME;
  let slug: string;
  try {
    slug = await nextAvailableSlug(pool, siteName);
  } catch {
    // Name yielded no valid/available slug (e.g. reserved or non-latin) — fall
    // back to a generic stem; nextAvailableSlug appends uniqueness suffixes.
    slug = await nextAvailableSlug(pool, FALLBACK_APP_SITE_NAME);
  }
  const hostname = hostnameFromSiteSlug(slug);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectFreeSubdomain(client, projectId);
    // Re-check inside the lock: a concurrent starter may have provisioned it.
    const raced = await findProjectAppHostname(client, projectId);
    if (raced) {
      await client.query("COMMIT");
      return raced;
    }
    const siteRes = await client.query<{ id: string }>(
      `INSERT INTO sites (project_id, name, slug) VALUES ($1, $2, $3) RETURNING id`,
      [projectId, siteName, slug],
    );
    const siteId = siteRes.rows[0]?.id;
    if (!siteId) throw new Error("site insert returned no id");
    const domain = await insertProjectFreeSubdomainIfMissing(client, { projectId, siteId, hostname });
    if (!domain) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return domain.hostname;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
