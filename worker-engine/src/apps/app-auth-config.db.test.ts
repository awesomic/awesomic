import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "../__tests__/setup.ts";
import { type ConnectableApp, ensureAuthConfig, upsertAppCatalogRows } from "./app-auth-config.ts";
import { createComposioClient } from "./composio-client.ts";
import { startFakeComposio } from "./testing/fake-composio.ts";

const DB_REACHABLE = await isDbReachable();

const suffix = Math.random().toString(36).slice(2, 8);
const app = (toolkit: string, extra: Partial<ConnectableApp> = {}): ConnectableApp => ({
  toolkit: `${toolkit}_${suffix}`,
  name: toolkit,
  logoUrl: `https://logos.composio.dev/api/${toolkit}`,
  connectKind: "oauth",
  ...extra,
});

describe.skipIf(!DB_REACHABLE)("Composio auth config per toolkit", async () => {
  // Bun still runs a skipped describe's body to collect its tests; connect only when the services are up.
  if (!DB_REACHABLE) return;
  const pool = await getTestPool();
  const fake = startFakeComposio({ apiKey: "fake-key", authConfigDelayMs: 40, pageSize: 2 });
  const client = createComposioClient({ apiKey: "fake-key", baseUrl: fake.url });
  afterAll(async () => {
    fake.stop();
    await pool.query("DELETE FROM app_catalog WHERE toolkit LIKE $1", [`%_${suffix}`]);
  });
  beforeEach(() => {
    fake.state.authConfigs.length = 0;
    fake.state.createdAuthConfigs = 0;
  });

  test("two people connecting the same app for the first time at once end with one config", async () => {
    const gmail = app("gmail");
    await upsertAppCatalogRows(pool, [gmail]);
    const [first, second] = await Promise.all([
      ensureAuthConfig(pool, client, gmail),
      ensureAuthConfig(pool, client, gmail),
    ]);
    expect(first).toBe(second);
    expect(fake.state.createdAuthConfigs).toBe(1);
    const stored = await pool.query("SELECT auth_config_id FROM app_catalog WHERE toolkit = $1", [gmail.toolkit]);
    expect(stored.rows[0]?.auth_config_id).toBe(first);
    // Later connects read the stored id without asking Composio.
    const before = fake.state.requests.length;
    expect(await ensureAuthConfig(pool, client, gmail)).toBe(first);
    expect(fake.state.requests.length).toBe(before);
  });

  test("adopts an existing managed config found on a later page instead of creating one", async () => {
    const slack = app("slack");
    await upsertAppCatalogRows(pool, [slack]);
    fake.state.authConfigs.push(
      {
        id: "ac_custom1",
        toolkit: slack.toolkit,
        is_composio_managed: false,
        auth_scheme: "OAUTH2",
        status: "ENABLED",
      },
      {
        id: "ac_disabled",
        toolkit: slack.toolkit,
        is_composio_managed: true,
        auth_scheme: "OAUTH2",
        status: "DISABLED",
      },
      { id: "ac_managed", toolkit: slack.toolkit, is_composio_managed: true, auth_scheme: "OAUTH2", status: "ENABLED" },
    );
    expect(await ensureAuthConfig(pool, client, slack)).toBe("ac_managed");
    expect(fake.state.createdAuthConfigs).toBe(0);
  });

  test("a key-based app gets a custom-auth config with its own scheme", async () => {
    const serp = app("serpapi", { connectKind: "api_key", apiKeyScheme: "API_KEY" });
    await upsertAppCatalogRows(pool, [serp]);
    const id = await ensureAuthConfig(pool, client, serp);
    expect(fake.state.authConfigs).toEqual([
      { id, toolkit: serp.toolkit, is_composio_managed: false, auth_scheme: "API_KEY", status: "ENABLED" },
    ]);
  });

  test("refreshing catalog display columns never touches the stored config", async () => {
    const notion = app("notion");
    await upsertAppCatalogRows(pool, [notion]);
    const id = await ensureAuthConfig(pool, client, notion);
    await upsertAppCatalogRows(pool, [{ ...notion, name: "Notion (renamed)" }]);
    const row = await pool.query("SELECT name, auth_config_id FROM app_catalog WHERE toolkit = $1", [notion.toolkit]);
    expect(row.rows[0]).toEqual({ name: "Notion (renamed)", auth_config_id: id });
  });

  test("a config Composio no longer has is replaced, but only that exact stored id", async () => {
    const docs = app("googledocs");
    await upsertAppCatalogRows(pool, [docs]);
    await pool.query("UPDATE app_catalog SET auth_config_id = 'ac_deleted_in_dashboard' WHERE toolkit = $1", [
      docs.toolkit,
    ]);
    // Without word that it is gone, the stored id stands.
    expect(await ensureAuthConfig(pool, client, docs)).toBe("ac_deleted_in_dashboard");
    // A stale report about some other id changes nothing.
    expect(await ensureAuthConfig(pool, client, docs, "ac_other")).toBe("ac_deleted_in_dashboard");
    const replaced = await ensureAuthConfig(pool, client, docs, "ac_deleted_in_dashboard");
    expect(replaced).not.toBe("ac_deleted_in_dashboard");
    expect(fake.state.createdAuthConfigs).toBe(1);
    const row = await pool.query("SELECT auth_config_id FROM app_catalog WHERE toolkit = $1", [docs.toolkit]);
    expect(row.rows[0]?.auth_config_id).toBe(replaced);
  });
});
