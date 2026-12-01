import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { ensureProjectAppHostname } from "@/api/lib/site-app-domain.ts";
import {
  disableProjectFreeSubdomains,
  insertProjectFreeSubdomainIfMissing,
  lockProjectFreeSubdomain,
} from "@/api/lib/site-project-subdomain.ts";
import { createProjectsRoutes } from "../projects.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("project archive and free-subdomain lifecycle races", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("producer first, mixed archive second: archive waits then disables the producer's winning free domain", async () => {
    const fixture = await seedProject(pool, { withFreeDomain: false });
    const producer = await pool.connect();
    try {
      await producer.query("BEGIN");
      await lockProjectFreeSubdomain(producer as never, fixture.projectId);
      const producerPid = await producer.query<{ pid: number }>(`SELECT pg_backend_pid()::int AS pid`);
      const blockerPid = producerPid.rows[0]?.pid;
      if (!blockerPid) throw new Error("producer connection has no backend pid");

      const routes = createProjectsRoutes(pool as never);
      let archiveSettled = false;
      const archive = routes
        .updateProject(
          new Request(`http://x/projects/${fixture.projectId}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "archived", workspace_model_enabled: false }),
          }),
          authContext(fixture),
        )
        .finally(() => {
          archiveSettled = true;
        });

      await waitForAdvisoryWaiter(pool, blockerPid);
      expect(archiveSettled).toBe(false);
      const siteId = randomUUID();
      await producer.query(
        `INSERT INTO sites (id, project_id, name, slug, status, created_by)
         VALUES ($1, $2, 'Producer site', $3, 'published', $4)`,
        [siteId, fixture.projectId, `producer-${siteId}`, fixture.userId],
      );
      expect(
        await insertProjectFreeSubdomainIfMissing(producer as never, {
          projectId: fixture.projectId,
          siteId,
          hostname: `producer-${siteId}.studio.example.test`,
        }),
      ).not.toBeNull();
      await producer.query("COMMIT");
      expect((await withTimeout(archive, "mixed archive PATCH")).status).toBe(200);

      const state = await readLifecycleState(pool, fixture.projectId);
      expect(state.projectStatus).toBe("archived");
      expect(state.domainStatuses).toEqual(["disabled"]);
      expect(state.activeFreeDomains).toBe(0);
    } finally {
      await producer.query("ROLLBACK").catch(() => undefined);
      producer.release();
      await cleanupFixture(pool, fixture.teamId);
    }
  });

  test("archive first, app-hostname producer second: producer rechecks after the lock and creates no orphan site", async () => {
    const fixture = await seedProject(pool, { withFreeDomain: false });
    const archiver = await pool.connect();
    try {
      await archiver.query("BEGIN");
      await lockProjectFreeSubdomain(archiver as never, fixture.projectId);
      await archiver.query(`UPDATE projects SET status = 'archived', archived_at = NOW() WHERE id = $1`, [
        fixture.projectId,
      ]);
      await disableProjectFreeSubdomains(archiver as never, fixture.projectId);

      let producerSettled = false;
      const hostname = ensureProjectAppHostname(pool as never, fixture.projectId).finally(() => {
        producerSettled = true;
      });

      const archiverPid = await archiver.query<{ pid: number }>(`SELECT pg_backend_pid()::int AS pid`);
      const blockerPid = archiverPid.rows[0]?.pid;
      if (!blockerPid) throw new Error("archiver connection has no backend pid");
      await waitForAdvisoryWaiter(pool, blockerPid);
      expect(producerSettled).toBe(false);
      await archiver.query("COMMIT");
      expect(await withTimeout(hostname, "app hostname producer")).toBeNull();

      const state = await readLifecycleState(pool, fixture.projectId);
      expect(state.projectStatus).toBe("archived");
      expect(state.activeFreeDomains).toBe(0);
      expect(state.siteCount).toBe(0);
    } finally {
      await archiver.query("ROLLBACK").catch(() => undefined);
      archiver.release();
      await cleanupFixture(pool, fixture.teamId);
    }
  });
});

interface Fixture {
  teamId: string;
  userId: string;
  projectId: string;
  siteId: string | null;
}

async function seedProject(pool: PgPool, options: { withFreeDomain: boolean }): Promise<Fixture> {
  const fixture: Fixture = {
    teamId: randomUUID(),
    userId: randomUUID(),
    projectId: randomUUID(),
    siteId: options.withFreeDomain ? randomUUID() : null,
  };
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'site lifecycle', $2)`, [
    fixture.teamId,
    `site-lifecycle-${fixture.teamId}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'Site lifecycle', $3)`,
    [fixture.userId, `site-lifecycle-${fixture.userId}@test.local`, fixture.teamId],
  );
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, status, created_by, workspace_model_enabled)
     VALUES ($1, $2, 'Lifecycle project', $3, 'active', $4, FALSE)`,
    [fixture.projectId, fixture.teamId, `lifecycle-${fixture.projectId}`, fixture.userId],
  );
  if (fixture.siteId) {
    await pool.query(
      `INSERT INTO sites (id, project_id, name, slug, status, created_by)
       VALUES ($1, $2, 'Lifecycle site', $3, 'published', $4)`,
      [fixture.siteId, fixture.projectId, `site-${fixture.siteId}`, fixture.userId],
    );
    await pool.query(
      `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
       VALUES ($1, $2, 'free_subdomain', 'active', TRUE)`,
      [fixture.siteId, `site-${fixture.siteId}.studio.example.test`],
    );
  }
  return fixture;
}

function authContext(fixture: Fixture) {
  return {
    userId: fixture.userId,
    email: `site-lifecycle-${fixture.userId}@test.local`,
    name: "Site lifecycle",
    userRole: "admin" as const,
    sessionToken: "test-session",
    teamId: fixture.teamId,
    teamName: "Site lifecycle",
    teamRole: "member" as const,
  };
}

async function readLifecycleState(pool: PgPool, projectId: string) {
  const project = await pool.query<{ status: string }>(`SELECT status FROM projects WHERE id = $1`, [projectId]);
  const domains = await pool.query<{ status: string }>(
    `SELECT sd.status
       FROM site_domains sd
       JOIN sites s ON s.id = sd.site_id
      WHERE s.project_id = $1 AND sd.kind = 'free_subdomain'
      ORDER BY sd.created_at`,
    [projectId],
  );
  const sites = await pool.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM sites WHERE project_id = $1`, [
    projectId,
  ]);
  return {
    projectStatus: project.rows[0]?.status,
    domainStatuses: domains.rows.map((row) => row.status),
    activeFreeDomains: domains.rows.filter((row) => row.status === "active").length,
    siteCount: Number(sites.rows[0]?.count ?? 0),
  };
}

async function waitForAdvisoryWaiter(pool: PgPool, blockerPid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const waiting = await pool.query<{ present: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event = 'advisory'
            AND $1 = ANY(pg_blocking_pids(pid))
       ) AS present`,
      [blockerPid],
    );
    if (waiting.rows[0]?.present) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for advisory-lock contender");
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timed out`)), 3_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function cleanupFixture(pool: PgPool, teamId: string): Promise<void> {
  await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => undefined);
}
