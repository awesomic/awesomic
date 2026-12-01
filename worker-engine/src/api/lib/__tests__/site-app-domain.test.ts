import { describe, expect, test } from "bun:test";
import { ensureProjectAppHostname, findProjectAppHostname, projectAppPublicUrl } from "../site-app-domain.ts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

interface ScriptedResult {
  match: RegExp;
  rows: unknown[];
}

/** Fake pool: answers each query by first matching script entry, records all SQL. */
function scriptedPool(script: ScriptedResult[]) {
  const executed: Array<{ text: string; values: unknown[] }> = [];
  const query = async (text: string, values?: unknown[]) => {
    executed.push({ text, values: values ?? [] });
    const hit = script.find((entry) => entry.match.test(text));
    return { rows: hit?.rows ?? [] } as never;
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  };
  return { pool: pool as never, executed };
}

describe("projectAppPublicUrl", () => {
  test("uses the same https scheme as site serializers", () => {
    expect(projectAppPublicUrl("demo.studio.example.test")).toBe("https://demo.studio.example.test/");
  });
});

describe("findProjectAppHostname", () => {
  test("returns the resolved hostname", async () => {
    const { pool } = scriptedPool([{ match: /SELECT sd\.hostname/, rows: [{ hostname: "shop.example.com" }] }]);
    expect(await findProjectAppHostname(pool, PROJECT_ID)).toBe("shop.example.com");
  });

  test("prefers custom domains over the free subdomain in the query ordering", async () => {
    const { pool, executed } = scriptedPool([{ match: /SELECT sd\.hostname/, rows: [] }]);
    await findProjectAppHostname(pool, PROJECT_ID);
    expect(executed[0]?.text).toContain("(sd.kind = 'custom') DESC");
    expect(executed[0]?.text).toContain("sd.status = 'active'");
  });

  test("rejects an archived project's free hostname but preserves its active custom hostname", async () => {
    const { pool, executed } = scriptedPool([{ match: /SELECT sd\.hostname/, rows: [] }]);

    await findProjectAppHostname(pool, PROJECT_ID);

    expect(executed[0]?.text).toContain("JOIN projects");
    expect(executed[0]?.text).toMatch(/\(sd\.kind\s*=\s*'custom'\s+OR\s+p\.status\s*=\s*'active'\)/);
    expect(executed[0]?.text).toMatch(/JOIN projects\s+(\w+).*?\1\.status\s*=\s*'active'/s);
  });
});

describe("ensureProjectAppHostname", () => {
  test("reuses an existing active domain without creating anything", async () => {
    const { pool, executed } = scriptedPool([
      { match: /SELECT sd\.hostname/, rows: [{ hostname: "demo.studio.example.test" }] },
    ]);
    const hostname = await ensureProjectAppHostname(pool, PROJECT_ID);
    expect(hostname).toBe("demo.studio.example.test");
    expect(executed.some((q) => q.text.includes("INSERT INTO sites"))).toBe(false);
  });

  test("creates a draft site + free subdomain when the project has none", async () => {
    const { pool, executed } = scriptedPool([
      { match: /SELECT sd\.hostname/, rows: [] },
      { match: /SELECT name FROM projects/, rows: [{ name: "Acme Launch" }] },
      { match: /SELECT 1 FROM site_domains/, rows: [] },
      { match: /INSERT INTO sites/, rows: [{ id: "site-1" }] },
      { match: /INSERT INTO site_domains/, rows: [{ hostname: "demo.studio.example.test" }] },
    ]);
    const hostname = await ensureProjectAppHostname(pool, PROJECT_ID);
    expect(hostname).toBe("demo.studio.example.test");
    const texts = executed.map((q) => q.text);
    expect(texts.some((t) => t.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(texts.some((t) => t.includes("INSERT INTO sites"))).toBe(true);
    expect(texts.some((t) => t.includes("INSERT INTO site_domains"))).toBe(true);
    expect(texts).toContain("COMMIT");
  });

  test("returns null for an unknown project", async () => {
    const { pool } = scriptedPool([
      { match: /SELECT sd\.hostname/, rows: [] },
      { match: /SELECT name FROM projects/, rows: [] },
    ]);
    expect(await ensureProjectAppHostname(pool, PROJECT_ID)).toBeNull();
  });

  test("returns null after archive without creating an unattached site or hostname", async () => {
    const { pool, executed } = scriptedPool([
      { match: /SELECT sd\.hostname/, rows: [] },
      { match: /SELECT name FROM projects/, rows: [] },
    ]);

    expect(await ensureProjectAppHostname(pool, PROJECT_ID)).toBeNull();
    expect(executed.some((query) => query.text.includes("INSERT INTO sites"))).toBe(false);
    expect(executed.some((query) => query.text.includes("INSERT INTO site_domains"))).toBe(false);
    expect(executed.find((query) => query.text.includes("SELECT name FROM projects"))?.text).toContain(
      "status = 'active'",
    );
  });

  test("rolls back when archive wins after the advisory lock instead of returning an unattached hostname", async () => {
    const { pool, executed } = scriptedPool([
      { match: /SELECT sd\.hostname/, rows: [] },
      { match: /SELECT name FROM projects/, rows: [{ name: "Acme Launch" }] },
      { match: /SELECT 1 FROM site_domains/, rows: [] },
      { match: /INSERT INTO sites/, rows: [{ id: "site-1" }] },
      { match: /INSERT INTO site_domains/, rows: [] },
    ]);

    expect(await ensureProjectAppHostname(pool, PROJECT_ID)).toBeNull();
    const texts = executed.map((query) => query.text);
    expect(texts).toContain("ROLLBACK");
    expect(texts).not.toContain("COMMIT");
  });
});
