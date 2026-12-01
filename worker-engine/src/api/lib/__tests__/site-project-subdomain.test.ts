import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/errors.ts";
import {
  disableProjectFreeSubdomains,
  findProjectFreeSubdomainSiteId,
  insertProjectFreeSubdomainIfMissing,
  moveProjectFreeSubdomain,
  renameProjectFreeSubdomain,
} from "../site-project-subdomain.ts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const SITE_ID = "22222222-2222-4222-8222-222222222222";

function recordingPool(rows: unknown[] = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows } as never;
      },
    },
  };
}

describe("project free-subdomain lifecycle", () => {
  test("lookup admits only a free domain whose owning project is active", async () => {
    const { pool, calls } = recordingPool();

    await findProjectFreeSubdomainSiteId(pool as never, PROJECT_ID);

    expect(calls[0]?.sql).toContain("JOIN projects");
    expect(calls[0]?.sql).toMatch(/JOIN projects\s+(\w+).*?\1\.status\s*=\s*'active'/s);
    expect(calls[0]?.sql).toContain("sd.kind = 'free_subdomain'");
  });

  test("insert binds the target site to the active owning project", async () => {
    const { pool, calls } = recordingPool();

    await insertProjectFreeSubdomainIfMissing(pool as never, {
      projectId: PROJECT_ID,
      siteId: SITE_ID,
      hostname: "launch.studio.example.test",
    });

    expect(calls[0]?.sql).toContain("JOIN projects");
    expect(calls[0]?.sql).toMatch(/JOIN projects\s+(\w+).*?\1\.status\s*=\s*'active'/s);
    expect(calls[0]?.sql).toMatch(/project_id\s*=\s*\$3/s);
  });

  test("move refuses to adopt a free domain from an archived project", async () => {
    const { pool, calls } = recordingPool();

    await expect(
      moveProjectFreeSubdomain(pool as never, {
        projectId: PROJECT_ID,
        siteId: SITE_ID,
        hostname: "launch.studio.example.test",
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    expect(calls[0]?.sql).toContain("JOIN projects");
    expect(calls[0]?.sql).toMatch(/JOIN projects\s+(\w+).*?\1\.status\s*=\s*'active'/s);
  });

  test("archive retirement disables only active free subdomains for the project", async () => {
    const { pool, calls } = recordingPool([{ id: "domain-1" }]);

    await disableProjectFreeSubdomains(pool as never, PROJECT_ID);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("UPDATE site_domains");
    expect(calls[0]?.sql).toContain("status = 'disabled'");
    expect(calls[0]?.sql).toContain("kind = 'free_subdomain'");
    expect(calls[0]?.sql).not.toMatch(/kind\s*=\s*'custom'/);
    expect(calls[0]?.params).toEqual([PROJECT_ID]);
  });
});

test("a rename that loses the race for a name is refused as taken, not as an outage", async () => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql.trim().split(/\s+/)[0] ?? "");
      if (sql.includes("UPDATE sites")) throw Object.assign(new Error("duplicate key"), { code: "23505" });
      return { rows: [] };
    },
    release: () => undefined,
  };
  const pool = { query: async () => ({ rows: [] }), connect: async () => client };

  await expect(
    renameProjectFreeSubdomain(pool as never, { projectId: PROJECT_ID, siteId: SITE_ID, slug: "acme-launch" }),
  ).rejects.toBeInstanceOf(ValidationError);
  expect(statements).toContain("ROLLBACK");
});
