import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { hostnameFromSiteSlug } from "@/api/lib/site-domain-helpers.ts";
import { ValidationError } from "@/shared/errors.ts";
import { renameProjectFreeSubdomain } from "../site-project-subdomain.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("renaming a project's free site link", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("moves the link to the new name, so the old address stops resolving", async () => {
    const fixture = await seedProjectSite(pool);
    try {
      const slug = `renamed-${fixture.siteId.slice(0, 8)}`;
      const hostname = await renameProjectFreeSubdomain(pool, {
        projectId: fixture.projectId,
        siteId: fixture.siteId,
        slug,
      });

      expect(hostname).toBe(hostnameFromSiteSlug(slug));
      expect(await siteHostnames(pool, fixture.siteId)).toEqual([hostname]);
      expect(await hostnameCount(pool, fixture.hostname)).toBe(0);
      const site = await pool.query<{ slug: string }>(`SELECT slug FROM sites WHERE id = $1`, [fixture.siteId]);
      expect(site.rows[0]?.slug).toBe(slug);
    } finally {
      await cleanup(pool, fixture.teamId);
    }
  });

  test("refuses a name another project's site already uses and changes nothing", async () => {
    const owner = await seedProjectSite(pool);
    const other = await seedProjectSite(pool);
    try {
      await expect(
        renameProjectFreeSubdomain(pool, { projectId: other.projectId, siteId: other.siteId, slug: owner.slug }),
      ).rejects.toBeInstanceOf(ValidationError);

      expect(await siteHostnames(pool, other.siteId)).toEqual([other.hostname]);
      expect(await siteHostnames(pool, owner.siteId)).toEqual([owner.hostname]);
    } finally {
      await cleanup(pool, owner.teamId);
      await cleanup(pool, other.teamId);
    }
  });
});

async function seedProjectSite(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const siteId = randomUUID();
  const slug = `link-${siteId.slice(0, 8)}`;
  const hostname = hostnameFromSiteSlug(slug);
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'site link rename', $2)`, [
    teamId,
    `site-link-${teamId}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Site link', $3)`,
    [userId, `site-link-${userId}@test.local`, teamId],
  );
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, status, created_by, workspace_model_enabled)
     VALUES ($1, $2, 'Site link project', $3, 'active', $4, FALSE)`,
    [projectId, teamId, `site-link-${projectId}`, userId],
  );
  await pool.query(
    `INSERT INTO sites (id, project_id, name, slug, status, created_by)
     VALUES ($1, $2, 'Site link', $3, 'published', $4)`,
    [siteId, projectId, slug, userId],
  );
  await pool.query(
    `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
     VALUES ($1, $2, 'free_subdomain', 'active', TRUE)`,
    [siteId, hostname],
  );
  return { teamId, projectId, siteId, slug, hostname };
}

async function siteHostnames(pool: PgPool, siteId: string): Promise<string[]> {
  const res = await pool.query<{ hostname: string }>(
    `SELECT hostname FROM site_domains WHERE site_id = $1 AND status <> 'disabled' ORDER BY hostname`,
    [siteId],
  );
  return res.rows.map((row) => row.hostname);
}

async function hostnameCount(pool: PgPool, hostname: string): Promise<number> {
  const res = await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM site_domains WHERE hostname = $1`, [
    hostname,
  ]);
  return res.rows[0]?.n ?? 0;
}

async function cleanup(pool: PgPool, teamId: string): Promise<void> {
  await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => undefined);
}
