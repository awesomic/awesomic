import { describe, expect, test } from "bun:test";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { createSiteAppProxyHandler } from "../site-app-proxy.ts";
import { signSiteAccessCookieValue, siteAccessSecret } from "../site-platform-access.ts";

/** The instance's published-site domain (`<slug>.<domain>`). */
const SITES = instanceDefaults.sitesBaseDomain;
// The older site domain; a self-host has none, so any foreign suffix stands in.
const LEGACY_SITES = instanceDefaults.legacySiteBaseDomain || "studio.example.test";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PLATFORM_SITE_ROBOTS = "noindex, nofollow, noarchive";
/**
 * False in the open-source export, whose DigitalOcean runner tunnel is a stub: a case that proxies
 * through the runner is skipped there (the other runner cases are stripped by markers).
 */
const HAS_RUNNER =
  [
  ].length > 0;

function fakePool(
  projectId: string | null = PROJECT_ID,
  domainKind: "free_subdomain" | "custom" = "free_subdomain",
  platformAccess: "project" | "public" = "public",
  searchIndexing = false,
  projectTarget: "vercel" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER = "vercel",
) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  return {
    queries,
    pool: {
      query: async (text: string, values?: unknown[]) => {
        queries.push({ text, values: values ?? [] });
        if (text.includes("FROM project_runtime_target")) {
          return { rows: projectTarget === "vercel" ? [] : [{ target: projectTarget }] } as never;
        }
        return {
          rows: projectId
            ? [
                {
                  project_id: projectId,
                  site_id: "site-1",
                  domain_kind: domainKind,
                  platform_access: platformAccess,
                  search_indexing: searchIndexing,
                },
              ]
            : [],
        } as never;
      },
    },
  };
}

function activeRuntime(overrides: { attachment?: Record<string, unknown>; server?: Record<string, unknown> } = {}) {
  return {
    attachment: {
      runtime_server_id: "srv-1",
      status: "active",
      public_port: 43123,
      dev_server_process_id: "cmd-1",
      ...overrides.attachment,
    },
    server: {
      id: "srv-1",
      team_id: "team-1",
      project_id: PROJECT_ID,
      provider: "digitalocean",
      status: "active",
      runner_url: "https://runner.example",
      runner_version: "runner-daemon-v3",
      ...overrides.server,
    },
  };
}

function tokenStore() {
  return {
    issue: async () => ({ id: "tok-1", token: "rt_host_preview", expiresAt: new Date(Date.now() + 60_000) }),
  };
}

function handler(opts: {
  projectId?: string | null;
  domainKind?: "free_subdomain" | "custom";
  platformAccess?: "project" | "public";
  searchIndexing?: boolean;
  projectTarget?: "vercel" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER;
  runtime?: ReturnType<typeof activeRuntime> | null;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}) {
  const { pool, queries } = {
    ...fakePool(
      opts.projectId === undefined ? PROJECT_ID : opts.projectId,
      opts.domainKind,
      opts.platformAccess,
      opts.searchIndexing,
      opts.projectTarget,
    ),
  };
  const handle = createSiteAppProxyHandler({
    pool: pool as never,
    serverStore: {
      getActiveProjectAttachmentWithServer: async () =>
        (opts.runtime === undefined ? activeRuntime() : opts.runtime) as never,
    } as never,
    tokenStore: tokenStore() as never,
    fetchImpl: opts.fetchImpl,
  });
  return { handle, queries };
}

describe("site app proxy", () => {

  test.skipIf(!HAS_RUNNER)("proxies a matching domain request to the runner with port + bearer token", async () => {
    const seen: Array<{ url: string; auth: string | null; port: string | null; method: string }> = [];
    const { handle, queries } = handler({
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(url),
          auth: headers.get("authorization"),
          port: headers.get("x-somic-preview-port"),
          method: init?.method ?? "GET",
        });
        return new Response("<html>app</html>", { headers: { "content-type": "text/html" } });
      },
    });

    const res = await handle(
      new Request(`http://acme.${SITES}/products/1?x=1`, {
        headers: { host: `acme.${SITES}` },
      }),
    );

    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe("<html>app</html>");
    expect(seen).toEqual([
      {
        url: "https://runner.example/preview/products/1?x=1",
        auth: "Bearer rt_host_preview",
        port: "43123",
        method: "GET",
      },
    ]);
    expect(queries[0]?.values).toEqual([`acme.${SITES}`, "acme", `acme.${SITES}`]);
    expect(queries[0]?.text).toContain("lower(sd.hostname) = lower($3)");
    expect(queries[0]?.text).toContain("ORDER BY (lower(sd.hostname) = lower($1)) DESC");
  });

  test(`falls through to a static publish when an ${CLOUD_RUNNER_NAME} project has no computer`, async () => {
    const { handle } = handler({ projectTarget: RUNTIME_PROVIDER_CLOUD_RUNNER, runtime: null });

    const response = await handle(
      new Request(`https://acme.${SITES}/`, {
        headers: { host: `acme.${SITES}` },
      }),
    );

    expect(response).toBeNull();
  });

  test(`falls through to a static publish while an ${CLOUD_RUNNER_NAME} app-tracked computer is provisioning`, async () => {
    const runtime = activeRuntime({
      attachment: { dev_server_process_id: "cmd-starting" },
      server: { provider: RUNTIME_PROVIDER_CLOUD_RUNNER, status: "provisioning", runner_url: null },
    });
    const { handle } = handler({ projectTarget: RUNTIME_PROVIDER_CLOUD_RUNNER, runtime });

    const response = await handle(
      new Request(`https://acme.${SITES}/`, {
        headers: { host: `acme.${SITES}` },
      }),
    );

    expect(response).toBeNull();
  });



  test("keeps platform app-proxy error responses out of search indexes", async () => {
    const outdated = activeRuntime({ server: { runner_version: "runner-daemon-v2" } });
    const { handle } = handler({ runtime: outdated });

    const res = await handle(
      new Request(`http://acme.${SITES}/api/items`, {
        method: "POST",
        headers: { host: `acme.${SITES}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      }),
    );

    expect(res?.status).toBe(501);
    expect(res?.headers.get("X-Robots-Tag")).toBe(PLATFORM_SITE_ROBOTS);
    expect(res?.headers.get("Cache-Control")).toBe("no-cache");

    const custom = handler({ runtime: outdated, domainKind: "custom" });
    const customResponse = await custom.handle(
      new Request("https://launch.example.com/api/items", {
        method: "POST",
        headers: { host: "launch.example.com", "content-type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      }),
    );
    expect(customResponse?.status).toBe(501);
    expect(customResponse?.headers.get("X-Robots-Tag")).toBeNull();
    expect(customResponse?.headers.get("Cache-Control")).toBe("no-cache");
  });




  test.skipIf(!HAS_RUNNER)("forwards POST bodies to the runner", async () => {
    const forwarded: Array<{ method: string; body: string }> = [];
    const { handle } = handler({
      fetchImpl: async (_url, init) => {
        forwarded.push({
          method: init?.method ?? "GET",
          body: init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "",
        });
        return Response.json({ ok: true });
      },
    });

    const res = await handle(
      new Request(`http://acme.${SITES}/api/items`, {
        method: "POST",
        headers: { host: `acme.${SITES}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      }),
    );

    expect(res?.status).toBe(200);
    expect(forwarded).toEqual([{ method: "POST", body: '{"name":"x"}' }]);
  });

  test("never resolves a host on the legacy site domain by its slug", async () => {
    const { handle, queries } = handler({ projectId: null });
    await handle(new Request(`http://acme.${LEGACY_SITES}/`, { headers: { host: `acme.${LEGACY_SITES}` } }));
    // Only an exact hostname match could resolve it, and no Site row carries that suffix;
    // the server redirects the suffix before this proxy runs.
    expect(queries[0]?.values).toEqual([`acme.${LEGACY_SITES}`, "", ""]);
  });

  test("returns null when the hostname matches no active site domain", async () => {
    const { handle } = handler({ projectId: null });
    const res = await handle(new Request(`http://unknown.${SITES}/`, { headers: { host: `unknown.${SITES}` } }));
    expect(res).toBeNull();
  });

  test("returns null for archived-project free-domain residue before runtime lookup", async () => {
    const { handle, queries } = handler({ projectId: null });

    const res = await handle(
      new Request(`http://archived.${SITES}/`, {
        headers: { host: `archived.${SITES}` },
      }),
    );

    expect(res).toBeNull();
    expect(queries[0]?.text).toContain("JOIN projects");
    expect(queries[0]?.text).toMatch(/\(sd\.kind\s*=\s*'custom'\s+OR\s+p\.status\s*=\s*'active'\)/);
    expect(queries[0]?.text).toMatch(/JOIN projects\s+(\w+).*?\1\.status\s*=\s*'active'/s);
  });


  test("returns null (static fallback) when no app is running on the runtime", async () => {
    const stopped = activeRuntime({ attachment: { dev_server_process_id: null } });
    const { handle } = handler({ runtime: stopped });
    const res = await handle(new Request(`http://acme.${SITES}/`, { headers: { host: `acme.${SITES}` } }));
    expect(res).toBeNull();
  });

  test("returns null when the project has no active DigitalOcean runtime", async () => {
    const { handle } = handler({ runtime: null });
    const res = await handle(new Request(`http://acme.${SITES}/`, { headers: { host: `acme.${SITES}` } }));
    expect(res).toBeNull();
  });

  test("returns null (static fallback) for a non-DigitalOcean runtime — Vercel workspaces never host-route", async () => {
    const vercel = activeRuntime({ server: { provider: "vercel" } });
    const { handle } = handler({ runtime: vercel });
    const res = await handle(new Request(`http://acme.${SITES}/`, { headers: { host: `acme.${SITES}` } }));
    expect(res).toBeNull();
  });
});
