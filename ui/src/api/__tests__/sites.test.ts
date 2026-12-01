import { afterEach, describe, expect, it, mock } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const {
  addSiteDomain,
  createSitePage,
  createProjectSite,
  deleteSiteDomain,
  listProjectSites,
  listSiteDomains,
  SITE_PLATFORM_ACCESS_VALUES,
  listSitePages,
  publishSite,
  setPrimarySiteDomain,
  updateSitePageSource,
  updateSitePlatformAccess,
  updateSiteSearchIndexing,
  updateSiteSubdomain,
  verifySiteDomain,
} = await import("../sites");
const { ApiError } = await import("../client");

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: BodyInit | null | undefined;
}

function site(overrides: Record<string, unknown> = {}) {
  return {
    id: "00000000-0000-0000-0000-000000000100",
    project_id: "00000000-0000-0000-0000-000000000aaa",
    name: "Launch Site",
    slug: "launch-site",
    status: "draft",
    default_hostname: "launch-site.studio.example.test",
    preview_url: "/sites/launch-site/preview",
    published_url: null,
    primary_domain: null,
    page_count: 2,
    domain_count: 0,
    current_user_can_publish: true,
    created_at: "2026-04-27T10:00:00Z",
    updated_at: "2026-04-27T10:00:00Z",
    last_published_at: null,
    last_publish_failure: null,
    platform_access: "project",
    search_indexing: false,
    ...overrides,
  };
}

function mockFetch(
  responseBody: unknown,
  status = 200,
): {
  capture: CapturedRequest | null;
  fetchMock: typeof fetch;
} {
  const capture: { value: CapturedRequest | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    capture.value = { url, method: init?.method, body: init?.body };
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(responseBody),
    } as unknown as Response);
  }) as unknown as typeof fetch;

  return {
    get capture() {
      return capture.value;
    },
    fetchMock: fn,
  };
}

const PROJECT_ID = "00000000-0000-0000-0000-000000000aaa";
const SITE_ID = "00000000-0000-0000-0000-000000000100";

describe("sites API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("lists project sites and validates the response boundary", async () => {
    const h = mockFetch({ sites: [site()] });
    globalThis.fetch = h.fetchMock;

    const sites = await listProjectSites(PROJECT_ID);

    expect(sites).toHaveLength(1);
    expect(sites[0]?.projectId).toBe(PROJECT_ID);
    expect(sites[0]?.currentUserCanPublish).toBe(true);
    expect(sites[0]?.platformAccess).toBe("project");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/sites`);
  });

  it("accepts the closed platform access enum and fails unknown or missing values closed", async () => {
    const h = mockFetch({
      sites: [
        site({ platform_access: "public" }),
        site({ id: "site-unknown", platform_access: "private" }),
        site({ id: "site-missing", platform_access: undefined }),
      ],
    });
    globalThis.fetch = h.fetchMock;

    const sites = await listProjectSites(PROJECT_ID);

    expect(sites.map((item) => item.platformAccess)).toEqual(["public", "project", "project"]);
  });

  it("creates a site from a generated artifact with a camelCase request body converted by request()", async () => {
    const h = mockFetch({ site: site({ name: "Campaign Site", slug: "campaign-site" }) }, 201);
    globalThis.fetch = h.fetchMock;

    const created = await createProjectSite(PROJECT_ID, {
      name: "Campaign Site",
      rootFileId: "00000000-0000-0000-0000-000000000401",
    });

    expect(created.name).toBe("Campaign Site");
    expect(h.capture?.method).toBe("POST");
    expect(JSON.parse(String(h.capture?.body))).toEqual({
      name: "Campaign Site",
      root_file_id: "00000000-0000-0000-0000-000000000401",
    });
  });

  it("publishes a site and returns the updated published URL", async () => {
    const h = mockFetch({
      site: site({
        status: "published",
        published_url: "https://launch.example.com",
        primary_domain: "launch.example.com",
        last_published_at: "2026-04-27T11:00:00Z",
        last_publish_failure: null,
      }),
      published_url: "https://launch.example.com",
    });
    globalThis.fetch = h.fetchMock;

    const result = await publishSite(PROJECT_ID, SITE_ID);

    expect(result.site.status).toBe("published");
    expect(result.publishedUrl).toBe("https://launch.example.com");
    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/sites/${SITE_ID}/publishes`);
  });

  it("loads pages and domains for the selected site", async () => {
    const pages = mockFetch({
      pages: [
        {
          id: "00000000-0000-0000-0000-000000000201",
          site_id: SITE_ID,
          title: "Home",
          slug: "index",
          path: "/",
          status: "ready",
          source_run_id: null,
          source_phase: null,
          html_storage_path: "teams/team/projects/project/files/home/v1.html",
          updated_at: "2026-04-27T10:00:00Z",
          published_at: null,
        },
      ],
    });
    globalThis.fetch = pages.fetchMock;
    expect(await listSitePages(PROJECT_ID, SITE_ID)).toHaveLength(1);

    const domains = mockFetch({
      domains: [
        {
          id: "00000000-0000-0000-0000-000000000301",
          site_id: SITE_ID,
          hostname: "launch.example.com",
          kind: "custom",
          status: "active",
          is_primary: true,
          verification_token: null,
          dns_target: "studio.example.test",
          txt_name: "_somic.launch.example.com",
          txt_value: "somic-site=abc",
          created_at: "2026-04-27T10:00:00Z",
          verified_at: "2026-04-27T10:30:00Z",
        },
      ],
    });
    globalThis.fetch = domains.fetchMock;
    expect((await listSiteDomains(PROJECT_ID, SITE_ID))[0]?.isPrimary).toBe(true);
  });

  it("updates a page source with camelCase payload conversion", async () => {
    const pageId = "00000000-0000-0000-0000-000000000201";
    const fileId = "00000000-0000-0000-0000-000000000401";
    const h = mockFetch({
      page: {
        id: pageId,
        site_id: SITE_ID,
        title: "Home",
        slug: "index",
        path: "/",
        status: "ready",
        source_run_id: "00000000-0000-0000-0000-000000000501",
        source_phase: "ui_design",
        html_storage_path: "teams/team/projects/project/files/home/v2.html",
        updated_at: "2026-04-27T10:10:00Z",
        published_at: null,
      },
    });
    globalThis.fetch = h.fetchMock;

    const page = await updateSitePageSource(PROJECT_ID, SITE_ID, pageId, fileId);

    expect(page.htmlStoragePath).toBe("teams/team/projects/project/files/home/v2.html");
    expect(h.capture?.method).toBe("PATCH");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/sites/${SITE_ID}/pages/${pageId}/source`);
    expect(JSON.parse(String(h.capture?.body))).toEqual({ file_id: fileId });
  });

  it("creates a site page with camelCase payload conversion", async () => {
    const pageId = "00000000-0000-0000-0000-000000000202";
    const fileId = "00000000-0000-0000-0000-000000000402";
    const h = mockFetch(
      {
        page: {
          id: pageId,
          site_id: SITE_ID,
          title: "Verify Full",
          slug: "verify-full",
          path: "/verify-full",
          status: "ready",
          source_run_id: "00000000-0000-0000-0000-000000000501",
          source_phase: "ui_design",
          html_storage_path: "teams/team/projects/project/files/verify/v1.html",
          updated_at: "2026-04-27T10:10:00Z",
          published_at: null,
        },
      },
      201,
    );
    globalThis.fetch = h.fetchMock;

    const page = await createSitePage(PROJECT_ID, SITE_ID, {
      fileId,
      path: "/verify-full",
    });

    expect(page.path).toBe("/verify-full");
    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/sites/${SITE_ID}/pages`);
    expect(JSON.parse(String(h.capture?.body))).toEqual({
      file_id: fileId,
      path: "/verify-full",
    });
  });

  it("updates the free subdomain with camelCase payload conversion", async () => {
    const h = mockFetch({
      site: site({ slug: "campaign", preview_url: "https://campaign.studio.example.test" }),
      domains: [
        {
          id: "00000000-0000-0000-0000-000000000301",
          site_id: SITE_ID,
          hostname: "campaign.studio.example.test",
          kind: "free_subdomain",
          status: "active",
          is_primary: true,
          verification_token: null,
          dns_target: null,
          txt_name: null,
          txt_value: null,
          created_at: "2026-04-27T10:00:00Z",
          verified_at: "2026-04-27T10:30:00Z",
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    const result = await updateSiteSubdomain(PROJECT_ID, SITE_ID, "campaign");

    expect(result.site.slug).toBe("campaign");
    expect(JSON.parse(String(h.capture?.body))).toEqual({ slug: "campaign" });
    expect(h.capture?.method).toBe("PATCH");
  });

  it("updates platform access with camelCase payload conversion", async () => {
    const h = mockFetch({ site: site({ platform_access: "public" }) });
    globalThis.fetch = h.fetchMock;

    const updated = await updateSitePlatformAccess(PROJECT_ID, SITE_ID, "public");

    expect(updated.platformAccess).toBe("public");
    expect(h.capture?.method).toBe("PATCH");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/sites/${SITE_ID}`);
    expect(JSON.parse(String(h.capture?.body))).toEqual({ platform_access: "public" });
  });

  it("updates search indexing with camelCase payload conversion", async () => {
    const h = mockFetch({ site: site({ platform_access: "public", search_indexing: true }) });
    globalThis.fetch = h.fetchMock;

    const updated = await updateSiteSearchIndexing(PROJECT_ID, SITE_ID, true);

    expect(updated.searchIndexing).toBe(true);
    expect(h.capture?.method).toBe("PATCH");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/sites/${SITE_ID}`);
    expect(JSON.parse(String(h.capture?.body))).toEqual({ search_indexing: true });
  });

  it("manages custom domains through domain-specific endpoints", async () => {
    const domain = {
      id: "00000000-0000-0000-0000-000000000302",
      site_id: SITE_ID,
      hostname: "launch.example.com",
      kind: "custom",
      status: "pending",
      is_primary: false,
      verification_token: "somic-site=abc",
      dns_target: "studio.example.test",
      txt_name: "_somic.launch.example.com",
      txt_value: "somic-site=abc",
      created_at: "2026-04-27T10:00:00Z",
      verified_at: null,
    };
    const h = mockFetch({ domain });
    globalThis.fetch = h.fetchMock;

    const added = await addSiteDomain(PROJECT_ID, SITE_ID, "launch.example.com");
    expect(added.hostname).toBe("launch.example.com");
    expect(h.capture?.method).toBe("POST");
    expect(JSON.parse(String(h.capture?.body))).toEqual({ hostname: "launch.example.com" });

    const verify = mockFetch({ domain: { ...domain, status: "active", verified_at: "2026-04-27T10:30:00Z" } });
    globalThis.fetch = verify.fetchMock;
    expect((await verifySiteDomain(PROJECT_ID, SITE_ID, domain.id)).status).toBe("active");
    expect(verify.capture?.url).toContain(`/domains/${domain.id}/verify`);

    const primary = mockFetch({ domains: [{ ...domain, status: "active", is_primary: true }] });
    globalThis.fetch = primary.fetchMock;
    expect((await setPrimarySiteDomain(PROJECT_ID, SITE_ID, domain.id))[0]?.isPrimary).toBe(true);
    expect(primary.capture?.url).toContain(`/domains/${domain.id}/primary`);

    const deleted = mockFetch({ domains: [] });
    globalThis.fetch = deleted.fetchMock;
    expect(await deleteSiteDomain(PROJECT_ID, SITE_ID, domain.id)).toEqual([]);
    expect(deleted.capture?.method).toBe("DELETE");
  });

  it("raises ApiError on schema drift", async () => {
    const h = mockFetch({ sites: [site({ status: "live" })] });
    globalThis.fetch = h.fetchMock;

    await expect(listProjectSites(PROJECT_ID)).rejects.toBeInstanceOf(ApiError);
  });
});

const SERVER_ACCESS_MODULE = new URL(
  "../../../../worker-engine/src/api/routes/site-platform-access.ts",
  import.meta.url,
).pathname;

describe("site platform access values", () => {
  it("mirror the server's closed set exactly", async () => {
    const source = await Bun.file(SERVER_ACCESS_MODULE).text();
    // Read the server's own list and resolve each name it holds, so a value added there fails here.
    const list = source.match(/export const SITE_PLATFORM_ACCESS_VALUES = \[([^\]]*)\] as const;/)?.[1];
    if (!list) throw new Error("SITE_PLATFORM_ACCESS_VALUES not found — did the server module move?");
    const server = list
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => source.match(new RegExp(`export const ${name} = "([a-z_]+)";`))?.[1] ?? `unresolved:${name}`);
    expect([...SITE_PLATFORM_ACCESS_VALUES].sort()).toEqual(server.sort());
  });
});
