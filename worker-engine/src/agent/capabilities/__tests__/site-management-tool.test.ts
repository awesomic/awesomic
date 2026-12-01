import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  SITE_MANAGEMENT_ACCESS_VALUES,
  SITE_MANAGEMENT_TOOL_NAMES,
} from "@/agent/capabilities/site-management-broker-contract.ts";
import {
  createSiteManagementService,
  SITE_PUBLISH_FOLDER_INCOMPLETE_CODE,
  type SiteManagementDeps,
  type SiteManagementOperations,
} from "@/agent/capabilities/site-management-tool.ts";
import { AmbiguousSitePublishAssetsError } from "@/api/lib/site-auto-publish.ts";
import { SITE_PLATFORM_ACCESS_VALUES } from "@/api/routes/site-platform-access.ts";
import {
  SITE_CUSTOM_DOMAIN_REFUSAL,
  type SitePageRow,
  type SiteRow,
  type SourceFileRow,
} from "@/api/routes/sites-helpers.ts";
import { DriveFolderCopyIncompleteError } from "@/project-files/drive-write-through.ts";
import type { ProjectAccessRole } from "@/projects/collaboration.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";

let restoreLogLevel: () => void;
beforeEach(() => {
  restoreLogLevel = overrideLogLevelForTest("warn");
});
afterEach(() => restoreLogLevel());

const projectId = "00000000-0000-4000-8000-000000000001";
const fileId = "00000000-0000-4000-8000-000000000003";
const deps: SiteManagementDeps = {
  pool: {} as SiteManagementDeps["pool"],
  scope: {
    projectId,
    taskId: "00000000-0000-4000-8000-000000000004",
    sessionId: "00000000-0000-4000-8000-000000000005",
    teamId: "team",
    actorUserId: "user",
  } as SiteManagementDeps["scope"],
};
const site = (overrides: Partial<SiteRow> = {}): SiteRow => ({
  id: "site",
  project_id: projectId,
  root_file_id: fileId,
  name: "Site",
  slug: "site",
  description: null,
  status: "published",
  homepage_path: "/",
  publish_root: null,
  search_indexing: true,
  platform_access: "project",
  active_publish_id: "old",
  created_by: "user",
  created_at: "now",
  updated_at: "now",
  default_hostname: "site.studio.example.test",
  primary_domain: "site.studio.example.test",
  page_count: 1,
  domain_count: 1,
  last_published_at: "now",
  last_attempt_status: null,
  last_attempt_error: null,
  ...overrides,
});
const page = (overrides: Partial<SitePageRow> = {}): SitePageRow => ({
  id: "page",
  site_id: "site",
  slug: "index",
  path: "/",
  title: "Home",
  source_run_id: null,
  source_phase: null,
  html_storage_path: "html",
  status: "ready",
  sort_order: 0,
  metadata: { source_file_id: fileId },
  created_at: "now",
  updated_at: "now",
  ...overrides,
});
const file = (overrides: Partial<SourceFileRow> = {}): SourceFileRow => ({
  id: fileId,
  project_id: projectId,
  kind: "generated_artifact",
  name: "index.html",
  mime_type: "text/html",
  storage_path: "html",
  size_bytes: 1,
  source_run_id: null,
  metadata: {},
  current_version_id: null,
  ...overrides,
});

function fakeOperations(overrides: Partial<SiteManagementOperations> = {}): SiteManagementOperations {
  return {
    authorizeProject: async () => "owner",
    listSites: async () => [site()],
    listPages: async () => [page()],
    assertFile: async (_pool, scopedProjectId, requestedFileId) => {
      if (scopedProjectId !== projectId || requestedFileId !== fileId) throw new NotFoundError("file", requestedFileId);
      return file();
    },
    resolveFile: async (_pool, scopedProjectId, requestedPath) => {
      if (scopedProjectId !== projectId || requestedPath !== "index.html") return null;
      return file();
    },
    resolvePublishSources: async (_pool, scopedProjectId, requestedFileIds) => {
      if (scopedProjectId !== projectId) return new Map();
      return new Map(requestedFileIds.map((requestedFileId) => [requestedFileId, file({ id: requestedFileId })]));
    },
    resolveHomepageSource: async (_pool, scopedProjectId, args) => {
      if (scopedProjectId !== projectId) throw new NotFoundError("project", scopedProjectId);
      const sourceFileId =
        args.pages.flatMap((configuredPage) => {
          const metadata =
            configuredPage.metadata && typeof configuredPage.metadata === "object"
              ? (configuredPage.metadata as Record<string, unknown>)
              : {};
          return typeof metadata.source_file_id === "string" ? [metadata.source_file_id] : [];
        })[0] ?? args.rootFileId;
      if (!sourceFileId) throw new ValidationError("site has no source file to publish");
      return { file: file({ id: sourceFileId }), requestedFileId: sourceFileId, mode: "live" };
    },
    resolveFilePaths: async (_pool, scopedProjectId, files) => {
      if (scopedProjectId !== projectId) return new Map();
      return new Map(
        files.map((source) => {
          const metadata =
            source.metadata && typeof source.metadata === "object" ? (source.metadata as Record<string, unknown>) : {};
          return [source.id, typeof metadata.source_path === "string" ? metadata.source_path : source.name];
        }),
      );
    },
    assertNoCustomDomain: async () => undefined,
    hasCustomDomain: async () => false,
    createSite: async () => "site",
    upsertPage: async (_pool, args) => page({ path: args.path }),
    setPublishRoot: async () => undefined,
    setPlatformAccess: async () => undefined,
    renameFreeSubdomain: async (_pool, args) => `${args.slug}.sites.example.test`,
    publish: async () => ({
      status: "published",
      publishId: "new",
      siteId: "site",
      url: "https://site.studio.example.test/",
    }),
    ...overrides,
  };
}

test("site_status reports the current viewer permission honestly", async () => {
  const result = await createSiteManagementService(
    deps,
    fakeOperations({ authorizeProject: async () => "viewer" }),
  ).siteStatus();

  expect(result.site?.current_user_can_publish).toBe(false);
});

test("every mutation rechecks current edit access after a downgrade", async () => {
  let role: ProjectAccessRole = "owner";
  const calls: string[] = [];
  const service = createSiteManagementService(
    deps,
    fakeOperations({
      authorizeProject: async (_pool, _scope, capability) => {
        calls.push(`${capability}:${role}`);
        return role;
      },
      upsertPage: async (_pool, args) => {
        calls.push(`write:${args.path}`);
        return page({ path: args.path });
      },
      publish: async () => {
        calls.push("publish");
        return { status: "published", publishId: "new", siteId: "site", url: "https://site.studio.example.test/" };
      },
    }),
  );

  await service.addOrUpdatePage({ filePath: "index.html" });
  role = "viewer";
  await expect(service.addOrUpdatePage({ filePath: "index.html" })).rejects.toMatchObject({
    code: "FORBIDDEN",
    statusCode: 403,
  });
  await expect(service.setPageSource({ pagePath: "/", filePath: "index.html" })).rejects.toMatchObject({
    code: "FORBIDDEN",
    statusCode: 403,
  });
  await expect(service.publishSite()).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  await expect(service.setSiteAccess({ access: "public" })).rejects.toMatchObject({
    code: "FORBIDDEN",
    statusCode: 403,
  });
  await expect(service.renameSiteLink({ slug: "acme-launch" })).rejects.toMatchObject({
    code: "FORBIDDEN",
    statusCode: 403,
  });
  expect(calls).toEqual([
    "edit:owner",
    "write:/",
    "edit:viewer",
    "edit:viewer",
    "edit:viewer",
    "edit:viewer",
    "edit:viewer",
  ]);
});

test("site_status returns only task-project state", async () => {
  const result = await createSiteManagementService(deps, fakeOperations()).siteStatus();
  expect(result.has_site).toBe(true);
  expect(result.site?.project_id).toBe(projectId);
  expect(result.pages.map((item) => item.path)).toEqual(["/"]);
});

test("site_status honestly reports a custom-only site while marking it non-mutable", async () => {
  const result = await createSiteManagementService(
    deps,
    fakeOperations({ listSites: async () => [site({ default_hostname: null, primary_domain: "example.com" })] }),
  ).siteStatus();
  expect(result.has_site).toBe(true);
  expect(result.site).toMatchObject({
    published_url: "https://example.com",
    agent_manageable: false,
    mutation_status: "refused_custom_domain",
  });
  expect(result.pages.map((item) => item.path)).toEqual(["/"]);
});

test("site_status does not call a free site agent-manageable when it also has a custom domain", async () => {
  const result = await createSiteManagementService(
    deps,
    fakeOperations({ hasCustomDomain: async () => true }),
  ).siteStatus();
  expect(result.site).toMatchObject({ agent_manageable: false, mutation_status: "refused_custom_domain" });
});

test("add_or_update_page resolves a workspace-relative path and is idempotent", async () => {
  const writes: string[] = [];
  const service = createSiteManagementService(
    deps,
    fakeOperations({
      upsertPage: async (_pool, args) => {
        writes.push(args.fileId);
        return page({ path: args.path });
      },
    }),
  );
  await service.addOrUpdatePage({ filePath: "index.html", pagePath: "/about" });
  await service.addOrUpdatePage({ filePath: "index.html", pagePath: "/about" });
  expect(writes).toEqual([fileId, fileId]);
  await expect(service.addOrUpdatePage({ filePath: "foreign.html" })).rejects.toBeInstanceOf(NotFoundError);
});

test("set_page_source retains the generated-HTML guard after path resolution", async () => {
  let writes = 0;
  const nonHtml = createSiteManagementService(
    deps,
    fakeOperations({
      resolveFile: async () => file({ name: "notes.txt", mime_type: "text/plain" }),
      assertFile: async () => {
        throw new ValidationError("only generated HTML artifacts can be published as sites");
      },
      upsertPage: async () => {
        writes++;
        return page();
      },
    }),
  );
  await expect(nonHtml.setPageSource({ pagePath: "/", filePath: "notes.txt" })).rejects.toBeInstanceOf(ValidationError);
  const foreign = createSiteManagementService(
    deps,
    fakeOperations({
      resolveFile: async (_pool, scopedProjectId) => {
        expect(scopedProjectId).toBe(projectId);
        return null;
      },
      upsertPage: async () => {
        writes++;
        return page();
      },
    }),
  );
  await expect(foreign.setPageSource({ pagePath: "/", filePath: "foreign.html" })).rejects.toBeInstanceOf(
    NotFoundError,
  );
  expect(writes).toBe(0);
});

test("projects exactly one same-turn file, then resolves and asserts its durable identity", async () => {
  const order: string[] = [];
  let durable = false;
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        order.push(`project:${path}`);
        durable = true;
      },
    },
    fakeOperations({
      resolveFile: async (_pool, _projectId, path) => {
        order.push(`resolve:${path}:${durable}`);
        return durable ? file() : null;
      },
      assertFile: async (_pool, _projectId, id) => {
        order.push(`assert:${id}`);
        return file();
      },
    }),
  );

  await service.addOrUpdatePage({ filePath: "site/index.html" });
  expect(order).toEqual(["project:site/index.html", "resolve:site/index.html:true", `assert:${fileId}`]);
});

test("refreshes an existing durable path from the active workspace before reusing the same opaque id", async () => {
  const order: string[] = [];
  let durableBytes = Buffer.from("old");
  const latestBytes = Buffer.from("latest bytes");
  const writtenFileIds: string[] = [];
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        order.push(`project:${path}:${durableBytes.toString()}`);
        durableBytes = latestBytes;
      },
    },
    fakeOperations({
      resolveFile: async (_pool, _projectId, path) => {
        order.push(`resolve:${path}:${durableBytes.toString()}`);
        return file({ size_bytes: durableBytes.byteLength });
      },
      assertFile: async (_pool, _projectId, id) => {
        order.push(`assert:${id}:${durableBytes.toString()}`);
        return file({ id, size_bytes: durableBytes.byteLength });
      },
      upsertPage: async (_pool, args) => {
        writtenFileIds.push(args.fileId);
        return page();
      },
    }),
  );

  await service.setPageSource({ pagePath: "/", filePath: "index.html" });

  expect(order).toEqual(["project:index.html:old", "resolve:index.html:latest bytes", `assert:${fileId}:latest bytes`]);
  expect(durableBytes).toEqual(latestBytes);
  expect(writtenFileIds).toEqual([fileId]);
});

test("does not silently reuse stale durable content when active-workspace projection fails", async () => {
  let resolved = false;
  let written = false;
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async () => {
        throw new NotFoundError("workspace file", "index.html");
      },
    },
    fakeOperations({
      resolveFile: async () => {
        resolved = true;
        return file({ size_bytes: 3 });
      },
      upsertPage: async () => {
        written = true;
        return page();
      },
    }),
  );

  await expect(service.setPageSource({ pagePath: "/", filePath: "index.html" })).rejects.toBeInstanceOf(NotFoundError);
  expect(resolved).toBe(false);
  expect(written).toBe(false);
});

test.each([
  "../index.html",
  "site/../index.html",
  "/index.html",
  "site\\index.html",
  "site//index.html",
  "site/\0index.html",
])("rejects unsafe workspace source path %s before resolution or projection", async (filePath) => {
  let touched = false;
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async () => {
        touched = true;
      },
    },
    fakeOperations({
      resolveFile: async () => {
        touched = true;
        return null;
      },
    }),
  );
  await expect(service.addOrUpdatePage({ filePath })).rejects.toBeInstanceOf(ValidationError);
  expect(touched).toBe(false);
});

test("allows dot-prefixed workspace source paths", async () => {
  const seen: string[] = [];
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        seen.push(`project:${path}`);
        return new Uint8Array([1]);
      },
    },
    fakeOperations({
      resolveFile: async (_pool, _projectId, path) => {
        seen.push(`resolve:${path}`);
        return file({ name: "x.html" });
      },
    }),
  );

  await service.addOrUpdatePage({ filePath: ".next/static/x.html" });

  expect(seen).toEqual(["project:.next/static/x.html", "resolve:.next/static/x.html"]);
});

test("both page mutations refuse custom-domain sites without writes", async () => {
  let writes = 0;
  let projections = 0;
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async () => {
        projections++;
      },
    },
    fakeOperations({
      assertNoCustomDomain: async () => {
        throw new ValidationError(SITE_CUSTOM_DOMAIN_REFUSAL);
      },
      upsertPage: async () => {
        writes++;
        return page();
      },
    }),
  );
  await expect(service.addOrUpdatePage({ filePath: "index.html" })).rejects.toBeInstanceOf(ValidationError);
  await expect(service.setPageSource({ pagePath: "/", filePath: "index.html" })).rejects.toBeInstanceOf(
    ValidationError,
  );
  expect(writes).toBe(0);
  expect(projections).toBe(0);
});

test("every site mutation names the custom domain when it is the site's primary address", async () => {
  // A custom domain made primary leaves the free subdomain non-primary, so the
  // site reads as having no free hostname; the refusal must still name the
  // custom domain, not claim the project has no free Studio site.
  let writes = 0;
  const guardCalls: string[][] = [];
  const service = createSiteManagementService(
    deps,
    fakeOperations({
      listSites: async () => [
        site({ id: "older", default_hostname: null, primary_domain: null }),
        site({ default_hostname: null, primary_domain: "www.example.com" }),
      ],
      hasCustomDomain: async (_pool, siteIds) => {
        guardCalls.push([...siteIds]);
        return siteIds.includes("site");
      },
      upsertPage: async () => {
        writes++;
        return page();
      },
      setPlatformAccess: async () => {
        writes++;
      },
      renameFreeSubdomain: async () => {
        writes++;
        return "renamed.sites.example.com";
      },
    }),
  );
  const mutations = [
    () => service.addOrUpdatePage({ filePath: "index.html", pagePath: "/careers" }),
    () => service.setPageSource({ pagePath: "/", filePath: "index.html" }),
    () => service.setSiteAccess({ access: "public" }),
    () => service.renameSiteLink({ slug: "renamed" }),
  ];
  for (const mutate of mutations) {
    await expect(mutate()).rejects.toThrow(SITE_CUSTOM_DOMAIN_REFUSAL);
  }
  expect(writes).toBe(0);
  // One batched guard per mutation, covering every site of the project.
  expect(guardCalls).toEqual(Array.from({ length: mutations.length }, () => ["older", "site"]));
});

test("a site without any free or custom address keeps the free-site refusal", async () => {
  const service = createSiteManagementService(
    deps,
    fakeOperations({ listSites: async () => [site({ default_hostname: null, primary_domain: null })] }),
  );
  await expect(service.addOrUpdatePage({ filePath: "index.html" })).rejects.toThrow(
    "agent site management requires the project's free Studio subdomain site",
  );
});

test("a custom domain activated after the early guard is refused again at the page-write seam", async () => {
  const order: string[] = [];
  let domainActivated = false;
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async () => {
        order.push("project");
        domainActivated = true;
      },
    },
    fakeOperations({
      assertNoCustomDomain: async () => {
        order.push("early-guard");
      },
      upsertPage: async () => {
        order.push("locked-write-guard");
        if (domainActivated) {
          throw new ValidationError(SITE_CUSTOM_DOMAIN_REFUSAL);
        }
        return page();
      },
    }),
  );

  await expect(service.addOrUpdatePage({ filePath: "index.html" })).rejects.toBeInstanceOf(ValidationError);
  expect(order).toEqual(["early-guard", "project", "locked-write-guard"]);
});

test("publish receipts retain live url and pages for published, superseded, and skipped custom domain", async () => {
  for (const status of ["published", "superseded", "skipped_custom_domain"] as const) {
    const result = await createSiteManagementService(
      deps,
      fakeOperations({
        publish: async () =>
          status === "skipped_custom_domain"
            ? { status }
            : { status, publishId: "new", siteId: "site", url: "https://site.studio.example.test/" },
      }),
    ).publishSite();
    expect(result.status).toBe(status);
    expect(result.live_url).toBe("https://site.studio.example.test");
    expect(result.pages).toEqual([{ path: "/", live_url: "https://site.studio.example.test" }]);
  }
});

test("publish_root persists and bypasses crawl-mode source resolution", async () => {
  let savedRoot: string | null | undefined;
  let publishArgs: Record<string, unknown> | null = null;
  const projected: string[] = [];
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        projected.push(path);
      },
    },
    fakeOperations({
      resolveHomepageSource: async () => {
        throw new Error("crawl homepage must not resolve");
      },
      resolvePublishSources: async () => {
        throw new Error("crawl sources must not resolve");
      },
      resolveFilePaths: async () => {
        throw new Error("crawl paths must not resolve");
      },
      setPublishRoot: async (_pool, scopedProjectId, siteId, publishRoot) => {
        expect(scopedProjectId).toBe(projectId);
        expect(siteId).toBe("site");
        savedRoot = publishRoot;
      },
      publish: async (args) => {
        publishArgs = args as unknown as Record<string, unknown>;
        return { status: "published", publishId: "new", siteId: "site", url: "https://site.studio.example.test/" };
      },
    }),
  ).publishSite({ publishRoot: "dist/.next" });

  expect(result.status).toBe("published");
  expect(savedRoot).toBe("dist/.next");
  // Only the folder's homepage is checked; no page graph is crawled.
  expect(projected).toEqual(["dist/.next/index.html"]);
  expect(publishArgs).not.toHaveProperty("sourceFileId");
});

test("an explicit null publish_root restores crawl mode", async () => {
  let savedRoot: string | null | undefined;
  let resolvedHomepage = false;
  let publishArgs: Record<string, unknown> | null = null;
  await createSiteManagementService(
    deps,
    fakeOperations({
      listSites: async () => [site({ publish_root: "dist" })],
      setPublishRoot: async (_pool, _projectId, _siteId, publishRoot) => {
        savedRoot = publishRoot;
      },
      resolveHomepageSource: async () => {
        resolvedHomepage = true;
        return { file: file(), requestedFileId: fileId, mode: "live" };
      },
      publish: async (args) => {
        publishArgs = args as unknown as Record<string, unknown>;
        return { status: "published", publishId: "new", siteId: "site", url: "https://site.studio.example.test/" };
      },
    }),
  ).publishSite({ publishRoot: null });

  expect(savedRoot).toBeNull();
  expect(resolvedHomepage).toBe(true);
  expect(publishArgs).toHaveProperty("sourceFileId", fileId);
});

test("projects the live page asset graph before publishing from an active runtime workspace", async () => {
  const projected: string[] = [];
  const bytes = new Map<string, Uint8Array>([
    ["index.html", Buffer.from('<link rel="stylesheet" href="styles/deck.css">')],
    ["styles/deck.css", Buffer.from('.speaker{background:url("../assets/Sarah%20Kim%20%281%29.png")}')],
    ["assets/Sarah Kim (1).png", Buffer.from("png")],
  ]);
  let publishArgs: Record<string, unknown> | null = null;
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        projected.push(path);
        const content = bytes.get(path);
        if (!content) throw new NotFoundError("workspace file", path);
        return content;
      },
    },
    fakeOperations({
      assertFile: async () => file({ metadata: { source_path: "index.html" } }),
      publish: async (args) => {
        publishArgs = args as unknown as Record<string, unknown>;
        return {
          status: "published",
          publishId: "new",
          siteId: "site",
          url: "https://site.studio.example.test/",
        };
      },
    }),
  ).publishSite();

  expect(result.status).toBe("published");
  expect(projected).toEqual(["index.html", "styles/deck.css", "assets/Sarah Kim (1).png"]);
  expect((publishArgs as Record<string, unknown> | null)?.workspaceFilesProjected).toBe(true);
});

test("publish stops at the asset graph bound and returns a warning", async () => {
  const projectedFileLimit = 500;
  const validRefs = Array.from(
    { length: projectedFileLimit },
    (_, index) => `<img src="assets/generated-${index}.png">`,
  ).join("");
  // The encoded NUL would fail path validation if traversal continued past
  // the graph bound, proving the 501st entry is rejected during enqueue.
  let published = false;
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        if (path === "index.html") return Buffer.from(`${validRefs}<img src="assets/%00bad.png">`);
        return Buffer.from("asset");
      },
    },
    fakeOperations({
      publish: async () => {
        published = true;
        return {
          status: "published",
          publishId: "new",
          siteId: "site",
          url: "https://site.studio.example.test/",
        };
      },
    }),
  ).publishSite();

  expect(published).toBe(true);
  expect(result).toMatchObject({
    status: "published",
    warnings: [{ code: "SITE_PUBLISH_ASSET_GRAPH_TRUNCATED", projected_file_limit: projectedFileLimit }],
  });
});

test("publish warns for missing projected dependencies without logging their paths", async () => {
  const missingPaths = ["styles/Customer Name missing.css", "assets/Customer Name missing.png"];
  let published = false;
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const result = await createSiteManagementService(
      {
        ...deps,
        projectWorkspaceFile: async (path) => {
          if (path === "index.html") {
            return Buffer.from(`<link rel="stylesheet" href="${missingPaths[0]}"><img src="/${missingPaths[1]}">`);
          }
          throw new NotFoundError("workspace file", path);
        },
      },
      fakeOperations({
        publish: async () => {
          published = true;
          return {
            status: "published",
            publishId: "new",
            siteId: "site",
            url: "https://site.studio.example.test/",
            warnings: [
              {
                code: "MISSING_SITE_ASSETS",
                message: "Some referenced assets are unavailable and may return 404.",
                missing_assets: [...missingPaths].reverse(),
              },
            ],
          };
        },
      }),
    ).publishSite();

    expect(result).toMatchObject({
      status: "published",
      warnings: [
        {
          code: "MISSING_SITE_ASSETS",
          missing_assets: [...missingPaths].sort(),
        },
      ],
    });

    const stderrLines = stderr.mock.calls.map(([chunk]) => String(chunk).trim());
    const events = stderrLines
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
      .filter((event) => event.event === "site_publish_asset_unresolved");
    expect(published).toBe(true);
    expect(events).toHaveLength(2);
    expect(
      events.every(
        (event) =>
          event.reason === "missing_generated_asset" &&
          event.task_id === deps.scope.taskId &&
          event.session_id === deps.scope.sessionId,
      ),
    ).toBe(true);
    for (const missingPath of missingPaths) expect(stderrLines.join("\n")).not.toContain(missingPath);
  } finally {
    stderr.mockRestore();
  }
});

describe("publish projects a root-absolute ref from the homepage's folder", () => {
  // A build wrote `out/index.html`, which loads `/assets/app.js` — the browser
  // serves `out/` as the site root, so the file lives at `out/assets/app.js`.
  async function publishWith(workspace: Record<string, string>) {
    const projected: string[] = [];
    const result = await createSiteManagementService(
      {
        ...deps,
        projectWorkspaceFile: async (path) => {
          projected.push(path);
          const content = workspace[path];
          if (content === undefined) throw new NotFoundError("workspace file", path);
          return Buffer.from(content);
        },
      },
      fakeOperations({
        resolveFilePaths: async (_pool, _projectId, files) =>
          new Map(files.map((source) => [source.id, "out/index.html"])),
      }),
    ).publishSite();
    return { projected, result };
  }

  test("copies the file from the homepage's folder", async () => {
    const { projected, result } = await publishWith({
      "out/index.html": '<script src="/assets/app.js"></script>',
      "out/assets/app.js": "ok",
    });

    expect(projected).toEqual(["out/index.html", "out/assets/app.js"]);
    expect(result).toMatchObject({ status: "published" });
    expect(result.warnings ?? []).toEqual([]);
  });

  test("does not reach outside the site root for a same-named project-root file", async () => {
    const { projected, result } = await publishWith({
      "out/index.html": '<script src="/assets/app.js"></script>',
      "assets/app.js": "ok",
    });

    expect(projected).toEqual(["out/index.html", "out/assets/app.js"]);
    expect(result).toMatchObject({
      status: "published",
      warnings: [{ code: "MISSING_SITE_ASSETS", missing_assets: ["out/assets/app.js"] }],
    });
  });
});

test("publish projects a page's root-absolute ref from the folder that holds every page", async () => {
  // The homepage is a slide in `deck/slides/slide-01/`; the case study is the
  // project's `index.html`. The folder both share is the project root, which is
  // where the case study's `/assets/case.css` lives.
  const slideId = "00000000-0000-4000-8000-000000000041";
  const caseId = "00000000-0000-4000-8000-000000000042";
  const workspace: Record<string, string> = {
    "deck/slides/slide-01/index.html": "<main></main>",
    "index.html": '<link rel="stylesheet" href="/assets/case.css">',
    "assets/case.css": "body{}",
  };
  const projected: string[] = [];
  const sourceFor = (id: string) =>
    file({ id, metadata: { source_path: id === slideId ? "deck/slides/slide-01/index.html" : "index.html" } });
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        projected.push(path);
        const content = workspace[path];
        if (content === undefined) throw new NotFoundError("workspace file", path);
        return Buffer.from(content);
      },
    },
    fakeOperations({
      listPages: async () => [
        page({ id: "slide-page", metadata: { source_file_id: slideId } }),
        page({ id: "case-page", path: "/case-study", slug: "case-study", metadata: { source_file_id: caseId } }),
      ],
      resolvePublishSources: async (_pool, _projectId, requestedFileIds) =>
        new Map(requestedFileIds.map((requestedFileId) => [requestedFileId, sourceFor(requestedFileId)])),
      resolveHomepageSource: async () => ({ file: sourceFor(slideId), requestedFileId: slideId, mode: "live" }),
    }),
  ).publishSite();

  expect(projected).toContain("assets/case.css");
  expect(projected).not.toContain("deck/slides/slide-01/assets/case.css");
  expect(result.warnings ?? []).toEqual([]);
});

describe("publish_site refuses a publish_root without its homepage", () => {
  async function publishRootWith(workspace: Record<string, string>, publishRoot: string) {
    const saved: Array<string | null> = [];
    const service = createSiteManagementService(
      {
        ...deps,
        projectWorkspaceFile: async (path) => {
          const content = workspace[path];
          if (content === undefined) throw new NotFoundError("workspace file", path);
          return Buffer.from(content);
        },
      },
      fakeOperations({
        setPublishRoot: async (_pool, _projectId, _siteId, root) => {
          saved.push(root);
        },
      }),
    );
    return { saved, publish: service.publishSite({ publishRoot }) };
  }

  test("a folder without index.html is refused and never saved", async () => {
    const { saved, publish } = await publishRootWith({ "out/index.html": "<main></main>" }, "dist");

    await expect(publish).rejects.toBeInstanceOf(NotFoundError);
    expect(saved).toEqual([]);
  });

  test("a folder with index.html is saved and published", async () => {
    const { saved, publish } = await publishRootWith({ "out/index.html": "<main></main>" }, "out");

    await expect(publish).resolves.toMatchObject({ status: "published" });
    expect(saved).toEqual(["out"]);
  });
});

describe("an agent's folder publish says the live site may not show this turn yet", () => {
  const publishFolder = (overrides: Partial<SiteManagementDeps>) =>
    createSiteManagementService(
      { ...deps, ...overrides },
      fakeOperations({ listSites: async () => [site({ publish_root: "out" })] }),
    ).publishSite();
  const savedVersionWarning = {
    code: "SITE_PUBLISH_FOLDER_SAVED_VERSION",
    message:
      "Published the folder's saved files, so files this turn changed there may not be live yet; they are saved and republished automatically when this turn finishes. Tell the user in plain words, without this code: the site updates by itself a few seconds after your reply, and if it still shows the old version they can ask you to publish again.",
  } as const;

  test("from a sandbox workspace", async () => {
    const result = await publishFolder({ projectWorkspaceFile: async () => undefined });

    expect(result.status).toBe("published");
    expect(result.warnings).toEqual([savedVersionWarning]);
  });

  test("from the host workspace", async () => {
    const result = await publishFolder({});

    expect(result.status).toBe("published");
    expect(result.warnings).toEqual([savedVersionWarning]);
  });

  test("not when nothing was published", async () => {
    const result = await createSiteManagementService(
      deps,
      fakeOperations({
        listSites: async () => [site({ publish_root: "out" })],
        publish: async () => ({ status: "superseded" }) as Awaited<ReturnType<SiteManagementOperations["publish"]>>,
      }),
    ).publishSite();

    expect(result.status).toBe("superseded");
    expect(result.warnings ?? []).toEqual([]);
  });
});

test("resolves stale root and page identities before projecting the complete current graph", async () => {
  const staleRootId = "00000000-0000-4000-8000-000000000030";
  const staleSlideId = "00000000-0000-4000-8000-000000000031";
  const currentRootId = "00000000-0000-4000-8000-000000000032";
  const currentSlideId = "00000000-0000-4000-8000-000000000033";
  const projected: string[] = [];
  let publishArgs: Record<string, unknown> | null = null;
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => {
        projected.push(path);
        return Buffer.from("<main>current</main>");
      },
    },
    fakeOperations({
      listSites: async () => [site({ root_file_id: staleRootId })],
      listPages: async () => [
        page({ metadata: { source_file_id: staleRootId } }),
        page({ id: "slide", path: "/slides/two", metadata: { source_file_id: staleSlideId } }),
      ],
      resolveHomepageSource: async () => ({
        file: file({ id: currentRootId, metadata: { source_path: "obsolete/index.html" } }),
        requestedFileId: staleRootId,
        mode: "same_path_replacement",
      }),
      resolvePublishSources: async () =>
        new Map([
          [
            staleSlideId,
            file({
              id: currentSlideId,
              name: "index.html",
              parent_folder_id: "renamed-folder",
              metadata: { source_path: "old-name/index.html" },
            }),
          ],
        ]),
      resolveFilePaths: async () =>
        new Map([
          [currentRootId, "index.html"],
          [currentSlideId, "slides/two/index.html"],
        ]),
      publish: async (args) => {
        publishArgs = args as unknown as Record<string, unknown>;
        return {
          status: "published",
          publishId: "new",
          siteId: "site",
          url: "https://site.studio.example.test/",
        };
      },
    }),
  ).publishSite();

  expect(result.status).toBe("published");
  expect(projected).toEqual(["index.html", "slides/two/index.html"]);
  expect((publishArgs as Record<string, unknown> | null)?.sourceFileId).toBe(currentRootId);
  expect((publishArgs as Record<string, unknown> | null)?.workspaceFilesProjected).toBe(true);
});

test("publishes a validated legacy homepage snapshot without projecting its tombstoned workspace path", async () => {
  const staleRootId = "00000000-0000-4000-8000-000000000035";
  let projected = false;
  let publishArgs: Record<string, unknown> | null = null;
  const staleRoot = file({ id: staleRootId, storage_path: "frozen/home.html" });
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async () => {
        projected = true;
        throw new Error("snapshot source must not project");
      },
    },
    fakeOperations({
      listSites: async () => [site({ root_file_id: staleRootId })],
      listPages: async () => [page({ metadata: {}, html_storage_path: "frozen/home.html" })],
      resolveHomepageSource: async () => ({
        file: staleRoot,
        requestedFileId: staleRootId,
        mode: "configured_snapshot",
      }),
      resolvePublishSources: async () => new Map(),
      resolveFilePaths: async () => new Map(),
      publish: async (args) => {
        publishArgs = args as unknown as Record<string, unknown>;
        return { status: "published", publishId: "new", siteId: "site", url: "https://site.studio.example.test/" };
      },
    }),
  ).publishSite();

  expect(result.status).toBe("published");
  expect(projected).toBe(false);
  expect((publishArgs as Record<string, unknown> | null)?.sourceFileId).toBe(staleRootId);
  expect((publishArgs as Record<string, unknown> | null)?.configuredHomepageSource).toEqual({
    file: staleRoot,
    requestedFileId: staleRootId,
    mode: "configured_snapshot",
  });
});

test("does not claim a fresh workspace graph when any configured page cannot be projected", async () => {
  let published = false;
  const service = createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async (path) => (path === "index.html" ? Buffer.from("<main>current</main>") : undefined),
    },
    fakeOperations({
      listPages: async () => [
        page(),
        page({
          id: "slide",
          path: "/slides/two",
          metadata: { source_file_id: "00000000-0000-4000-8000-000000000034" },
        }),
      ],
      resolveFilePaths: async (_pool, _projectId, files) =>
        new Map(files.map((source) => [source.id, source.id === fileId ? "index.html" : "slides/two/index.html"])),
      publish: async () => {
        published = true;
        return {
          status: "published",
          publishId: "new",
          siteId: "site",
          url: "https://site.studio.example.test/",
        };
      },
    }),
  );

  await expect(service.publishSite()).rejects.toBeInstanceOf(NotFoundError);
  expect(published).toBe(false);
});

test("publish refuses a custom-only project with an honest non-success receipt", async () => {
  const custom = site({ default_hostname: null, primary_domain: "example.com" });
  const result = await createSiteManagementService(
    deps,
    fakeOperations({ listSites: async () => [custom] }),
  ).publishSite();
  expect(result).toEqual({
    status: "skipped_custom_domain",
    publish_id: null,
    live_url: "https://example.com",
    platform_access: null,
    pages: [{ path: "/", live_url: "https://example.com" }],
  });
});

test("publish refuses a free-hostname site with an active custom domain before workspace projection", async () => {
  let projected = false;
  let published = false;
  const result = await createSiteManagementService(
    {
      ...deps,
      projectWorkspaceFile: async () => {
        projected = true;
        return Buffer.from("<main>must not project</main>");
      },
    },
    fakeOperations({
      hasCustomDomain: async () => true,
      publish: async () => {
        published = true;
        return {
          status: "published",
          publishId: "new",
          siteId: "site",
          url: "https://site.studio.example.test/",
        };
      },
    }),
  ).publishSite();

  expect(result.status).toBe("skipped_custom_domain");
  expect(projected).toBe(false);
  expect(published).toBe(false);
});

test("publish classifies typed asset failures without logging paths and preserves the error", async () => {
  const cases = [
    {
      error: new AmbiguousSitePublishAssetsError([
        {
          path: "Customer Name duplicate.png",
          claimants: ["Customer Name duplicate.png", "old/Customer Name duplicate.png"],
        },
      ]),
      reason: "ambiguous_generated_asset",
    },
  ] as const;
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    for (const { error } of cases) {
      await expect(
        createSiteManagementService(
          deps,
          fakeOperations({
            publish: async () => {
              throw error;
            },
          }),
        ).publishSite(),
      ).rejects.toBe(error);
    }

    const events = stderr.mock.calls
      .map(([chunk]) => String(chunk).trim())
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
      .filter((event) => event.event === "site_publish_asset_unresolved");
    expect(events.map((event) => event.reason)).toEqual(cases.map(({ reason }) => reason));
    expect(events.every((event) => event.task_id === deps.scope.taskId)).toBe(true);
    expect(events.every((event) => event.session_id === deps.scope.sessionId)).toBe(true);
    expect(JSON.stringify(events)).not.toContain("Customer Name");
  } finally {
    stderr.mockRestore();
  }
});

test("only approved tools are registered for this layer", () => {
  expect(Object.values(SITE_MANAGEMENT_TOOL_NAMES).sort()).toEqual([
    "add_or_update_page",
    "publish_site",
    "rename_site_link",
    "set_page_source",
    "set_site_access",
    "site_status",
  ]);
});

describe("a folder publish on the project Drive copies the whole folder into Files first", () => {
  function onDrive(
    copy: (folder: string) => Promise<boolean>,
    options: { publishRoot?: string | null; homepage?: boolean; share?: (folder: string) => Promise<void> } = {},
  ) {
    const events: string[] = [];
    const service = createSiteManagementService(
      {
        ...deps,
        shareFolderWithProject: async (folder) => {
          events.push(`share:${folder}`);
          await options.share?.(folder);
        },
        projectWorkspaceFile: async (path) => {
          events.push(`project-one:${path}`);
          return Buffer.from("<main></main>");
        },
        copyFolderFromDrive: async (folder) => {
          events.push(`copy:${folder}`);
          return copy(folder);
        },
      },
      fakeOperations({
        listSites: async () => [
          site({ publish_root: options.publishRoot === undefined ? "out" : options.publishRoot }),
        ],
        resolveFile: async (_pool, _projectId, path) => {
          events.push(`homepage:${path}`);
          return options.homepage === false ? null : file({ name: "index.html" });
        },
        setPublishRoot: async (_pool, _projectId, _siteId, root) => {
          events.push(`save:${root}`);
        },
        publish: async () => {
          events.push("publish");
          return { status: "published", publishId: "new", siteId: "site", url: "https://site.studio.example.test/" };
        },
      }),
    );
    return { events, service };
  }
  const copied = async () => true;

  test("setting a publish folder copies it, then checks its homepage, then saves and publishes", async () => {
    const { events, service } = onDrive(copied, { publishRoot: null });

    const result = await service.publishSite({ publishRoot: "out" });

    expect(events).toEqual(["share:out", "copy:out", "homepage:out/index.html", "save:out", "publish"]);
    expect(result.status).toBe("published");
    expect(result.warnings ?? []).toEqual([]);
  });

  test("publishing the saved folder copies it first and says nothing about a saved version", async () => {
    const { events, service } = onDrive(copied);

    const result = await service.publishSite();

    expect(events).toEqual(["share:out", "copy:out", "publish"]);
    expect(result.warnings ?? []).toEqual([]);
  });

  test("an incomplete copy publishes nothing, saves no folder and names each file with its own reason", async () => {
    const { events, service } = onDrive(
      async (folder) => {
        throw new DriveFolderCopyIncompleteError(folder, {
          unreadable: ["out/images/card-grass-1760.webp"],
          tooLarge: [],
          caseTwins: ["out/App.js"],
          unsafeNames: [],
          changing: [],
        });
      },
      { publishRoot: null },
    );

    const publish = service.publishSite({ publishRoot: "out" });

    await expect(publish).rejects.toMatchObject({ code: SITE_PUBLISH_FOLDER_INCOMPLETE_CODE, statusCode: 409 });
    await expect(publish).rejects.toThrow(/nothing was published and the live site is unchanged\./);
    await expect(publish).rejects.toThrow(/Studio was not allowed to read `out\/images\/card-grass-1760\.webp`/);
    await expect(publish).rejects.toThrow(/`out\/App\.js` differs from another file in the folder only by letter case/);
    await expect(publish).rejects.not.toThrow(/backslash|size limit/);
    expect(events).toEqual(["share:out", "copy:out"]);
  });

  test("the chat's files are shared before the folder is copied, so this turn's build is copied whole", async () => {
    const shared = new Set<string>();
    const { events, service } = onDrive(
      async (folder) => {
        if (!shared.has(folder)) {
          throw new DriveFolderCopyIncompleteError(folder, {
            unreadable: [`${folder}/.well-known/`],
            tooLarge: [],
            caseTwins: [],
            unsafeNames: [],
            changing: [],
          });
        }
        return true;
      },
      { publishRoot: null, share: async (folder) => void shared.add(folder) },
    );

    const result = await service.publishSite({ publishRoot: "dist" });

    expect(result.status).toBe("published");
    expect(events).toEqual(["share:dist", "copy:dist", "homepage:dist/index.html", "save:dist", "publish"]);
  });

  test("a share that fails still copies, and the copy names what it could not read", async () => {
    const { events, service } = onDrive(
      async (folder) => {
        throw new DriveFolderCopyIncompleteError(folder, {
          unreadable: [`${folder}/assets/`],
          tooLarge: [],
          caseTwins: [],
          unsafeNames: [],
          changing: [],
        });
      },
      {
        publishRoot: null,
        share: async () => {
          throw new Error("vm gone");
        },
      },
    );

    await expect(service.publishSite({ publishRoot: "dist" })).rejects.toThrow(
      /Studio was not allowed to read `dist\/assets\/`/,
    );
    expect(events).toEqual(["share:dist", "copy:dist"]);
  });

  test("a copied folder without its homepage is refused and never saved", async () => {
    const { events, service } = onDrive(copied, { publishRoot: null, homepage: false });

    await expect(service.publishSite({ publishRoot: "out" })).rejects.toBeInstanceOf(NotFoundError);
    expect(events).toEqual(["share:out", "copy:out", "homepage:out/index.html"]);
  });

  test("a project whose Files are its truth keeps the single-homepage check and the saved-version warning", async () => {
    const { events, service } = onDrive(async () => false, { publishRoot: null });

    const result = await service.publishSite({ publishRoot: "out" });

    expect(events).toEqual(["share:out", "copy:out", "project-one:out/index.html", "save:out", "publish"]);
    expect(result.warnings?.map((warning) => warning.code)).toEqual(["SITE_PUBLISH_FOLDER_SAVED_VERSION"]);
  });
});

describe("who can open the site and its link name", () => {
  test("set_site_access writes the chosen access to the project's free site", async () => {
    const writes: string[] = [];
    const result = await createSiteManagementService(
      deps,
      fakeOperations({
        setPlatformAccess: async (_pool, scopedProjectId, siteId, access) => {
          writes.push(`${scopedProjectId}:${siteId}:${access}`);
        },
      }),
    ).setSiteAccess({ access: "public" });

    expect(writes).toEqual([`${projectId}:site:public`]);
    expect(result).toEqual({
      platform_access: "public",
      link: "https://site.studio.example.test",
      published: true,
      shows_in_search_engines: true,
    });
  });

  test("set_site_access says when a site will show in search engines", async () => {
    const hidden = createSiteManagementService(
      deps,
      fakeOperations({ listSites: async () => [site({ search_indexing: false })] }),
    );
    expect((await hidden.setSiteAccess({ access: "public" })).shows_in_search_engines).toBe(false);
    const listed = createSiteManagementService(deps, fakeOperations());
    expect((await listed.setSiteAccess({ access: "project" })).shows_in_search_engines).toBe(false);
  });

  test("set_site_access refuses an access value outside the closed set before touching the site", async () => {
    let touched = false;
    const service = createSiteManagementService(
      deps,
      fakeOperations({
        listSites: async () => {
          touched = true;
          return [site()];
        },
      }),
    );

    await expect(service.setSiteAccess({ access: "everyone" })).rejects.toBeInstanceOf(ValidationError);
    expect(touched).toBe(false);
  });

  test("rename_site_link renames the free link and reports the old one", async () => {
    const renames: unknown[] = [];
    const result = await createSiteManagementService(
      deps,
      fakeOperations({
        renameFreeSubdomain: async (_pool, args) => {
          renames.push(args);
          return `${args.slug}.studio.example.test`;
        },
      }),
    ).renameSiteLink({ slug: "acme-launch" });

    expect(renames).toEqual([{ projectId, siteId: "site", slug: "acme-launch" }]);
    expect(result).toEqual({
      link: "https://acme-launch.studio.example.test",
      previous_link: "https://site.studio.example.test",
      platform_access: "project",
      published: true,
    });
  });

  test("both refuse a site with a custom domain and a project without a site", async () => {
    const writes: string[] = [];
    const custom = createSiteManagementService(
      deps,
      fakeOperations({
        assertNoCustomDomain: async () => {
          throw new ValidationError("site has a custom domain");
        },
        setPlatformAccess: async () => {
          writes.push("access");
        },
        renameFreeSubdomain: async () => {
          writes.push("rename");
          return "x";
        },
      }),
    );
    await expect(custom.setSiteAccess({ access: "public" })).rejects.toBeInstanceOf(ValidationError);
    await expect(custom.renameSiteLink({ slug: "acme-launch" })).rejects.toBeInstanceOf(ValidationError);

    const empty = createSiteManagementService(deps, fakeOperations({ listSites: async () => [] }));
    await expect(empty.setSiteAccess({ access: "public" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(empty.renameSiteLink({ slug: "acme-launch" })).rejects.toBeInstanceOf(NotFoundError);
    expect(writes).toEqual([]);
  });

  test("the agent's access values are exactly the stored ones", () => {
    expect([...SITE_MANAGEMENT_ACCESS_VALUES]).toEqual([...SITE_PLATFORM_ACCESS_VALUES]);
  });

  test("a publish receipt says who can open the site, so the agent knows to offer making it public", async () => {
    const result = await createSiteManagementService(deps, fakeOperations()).publishSite();
    expect(result.platform_access).toBe("project");
  });
});
