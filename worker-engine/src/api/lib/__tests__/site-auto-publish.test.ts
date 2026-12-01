import { afterEach, describe, expect, mock, test } from "bun:test";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import type { ProjectDriveAccess } from "@/sandbox/project-drive-access.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import type { StorageDriver } from "@/storage/index.ts";
import {
  autoPublishGeneratedArtifactSite,
  autoPublishStudioSite,
  createGeneratedArtifactSiteForAgent,
  listStorageBackedPublishAssets,
  listStorageBackedPublishAssetsForSources,
  materializeConfiguredSitePublishPages,
  nextAvailableSlug,
} from "../site-auto-publish.ts";
import { SitePublishSourceUnavailableError } from "../site-publish-source-files.ts";

/** The instance's published-site domain (`<slug>.<domain>`). */
const SITES = instanceDefaults.sitesBaseDomain;

type QueryCall = { sql: string; params: unknown[]; via: "pool" | "client" };

function makeStorage() {
  const stored = new Map<string, string>([
    [
      "teams/team/projects/project/files/file/v1.html",
      '<html><head><link rel="stylesheet" href="assets/app.css"></head><body>Live</body></html>',
    ],
    ["teams/team/projects/project/files/assets/app/v1.css", "body{background:url('../images/bg.png');color:red}"],
    ["teams/team/projects/project/files/images/bg/v1.png", "png"],
  ]);
  const copies: Array<{ src: string; dst: string }> = [];
  const puts: Array<{ key: string; bytes: string }> = [];
  const storage: StorageDriver = {
    kind: "local",
    put: mock(async (key, stream) => {
      const bytes = await new Response(stream).text();
      puts.push({ key, bytes });
      stored.set(key, bytes);
      return { etag: "etag" };
    }),
    copy: mock(async (src, dst) => {
      copies.push({ src, dst });
      stored.set(dst, stored.get(src) ?? "");
    }),
    head: mock(async (key) => {
      const body = stored.get(key);
      return body == null ? null : { size: body.length, etag: "etag", contentType: "text/html; charset=utf-8" };
    }),
    getStream: mock(async (key) => new Response(stored.get(key) ?? "").body as ReadableStream),
    delete: mock(async () => {}),
  };
  return { storage, stored, copies, puts };
}

function makePool(
  customDomainCount = 0,
  includeSiblingAsset = true,
  lockedActivePublishId: string | null = "previous-publish",
  siteActivePublishId: string | null = "previous-publish",
  includeNestedAsset = true,
  existingProjectFreeSiteId: string | null = null,
  generatedHtmlCandidates?: Array<Record<string, unknown>>,
  folderPaths = new Map<string, string>(),
  lockedCustomDomainCount = customDomainCount,
  sitePages?: Array<Record<string, unknown>>,
  configuredSourceFiles: Array<Record<string, unknown>> = [],
  additionalAssetRows: Array<Record<string, unknown>> = [],
  configuredSourceHistory: Array<Record<string, unknown>> = [],
  replacementSourceFiles: Array<Record<string, unknown>> = [],
) {
  const calls: QueryCall[] = [];
  const client = {
    query: mock(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params, via: "client" });
      if (sql.includes("AS has_custom_domain") && sql.includes("FOR UPDATE")) {
        return {
          rows: [
            {
              active_publish_id: lockedActivePublishId,
              has_custom_domain: lockedCustomDomainCount > 0,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO site_domains")) return { rows: [{ site_id: params[0] }] };
      return { rows: [] };
    }),
    release: mock(() => {}),
  };
  const pool = {
    query: mock(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params, via: "pool" });
      if (sql.includes("FROM project_files pf") && sql.includes("kind = 'generated_artifact'")) {
        const requestedPaths = new Set((params[1] as string[]) ?? []);
        return {
          rows: replacementSourceFiles
            .filter((row) =>
              requestedPaths.has((row.metadata as { source_path?: string } | undefined)?.source_path ?? ""),
            )
            .map((row) => ({ project_id: "project", current_version_id: null, parent_folder_id: null, ...row })),
        };
      }
      if (sql.includes("WITH RECURSIVE folder_paths")) {
        return {
          rows: (params[1] as string[]).flatMap((id) =>
            folderPaths.has(id) ? [{ id, path: folderPaths.get(id)! }] : [],
          ),
        };
      }
      if (sql.includes("SELECT id, slug, root_file_id, homepage_path")) {
        return {
          rows: [
            {
              id: "site",
              slug: "launch",
              root_file_id: "file",
              homepage_path: "/",
              publish_root: null,
              active_publish_id: siteActivePublishId,
            },
          ],
        };
      }
      if (sql.includes("FROM site_domains sd") && sql.includes("sd.kind = 'free_subdomain'")) {
        return { rows: existingProjectFreeSiteId ? [{ id: existingProjectFreeSiteId }] : [] };
      }
      if (sql.includes("COUNT(*) AS count")) {
        return { rows: [{ count: customDomainCount }] };
      }
      if (sql.includes("SELECT id, project_id, kind, name") && sql.includes("id = ANY($2::uuid[])")) {
        const requested = new Set((params[1] as string[]) ?? []);
        const rootSource = {
          id: "file",
          kind: "generated_artifact",
          name: "index.html",
          mime_type: "text/html",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 17,
          source_run_id: "33333333-3333-4333-8333-333333333333",
          metadata: { artifactPhase: "ui_design", source_path: "index.html" },
        };
        return {
          rows: [rootSource, ...configuredSourceFiles, ...configuredSourceHistory, ...replacementSourceFiles]
            .filter((row) => requested.has(row.id as string))
            .map((row) => ({
              project_id: "project",
              current_version_id: null,
              parent_folder_id: null,
              deleted_at: null,
              upload_status: "active",
              ...row,
            })),
        };
      }
      if (sql.includes("metadata ->> 'source_path' = ANY($2::text[])") && sql.includes("kind = 'generated_artifact'")) {
        const requestedPaths = new Set((params[1] as string[]) ?? []);
        return {
          rows: replacementSourceFiles.filter((row) =>
            requestedPaths.has((row.metadata as { source_path?: string } | undefined)?.source_path ?? ""),
          ),
        };
      }
      if (sql.includes("SELECT id, name, mime_type, storage_path")) {
        if (sql.includes("lower(metadata ->> 'source_path') LIKE '%.html'")) {
          return { rows: generatedHtmlCandidates ?? [] };
        }
        return {
          rows: [
            {
              id: "file",
              name: "index.html",
              mime_type: "text/html",
              storage_path: "teams/team/projects/project/files/file/v1.html",
              size_bytes: 17,
              source_run_id: "33333333-3333-4333-8333-333333333333",
              metadata: { artifactPhase: "ui_design" },
            },
          ],
        };
      }
      if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
        const requested = new Set((params[2] as string[]) ?? []);
        const rows = [
          ...(includeSiblingAsset
            ? [
                {
                  name: "assets/app.css",
                  mime_type: "text/css",
                  storage_path: "teams/team/projects/project/files/assets/app/v1.css",
                  size_bytes: 15,
                  source_run_id: null,
                  metadata: { artifactPhase: "ui_design" },
                },
              ]
            : []),
          ...(includeNestedAsset
            ? [
                {
                  name: "images/bg.png",
                  mime_type: "image/png",
                  storage_path: "teams/team/projects/project/files/images/bg/v1.png",
                  size_bytes: 3,
                  source_run_id: null,
                  metadata: { artifactPhase: "ui_design" },
                },
              ]
            : []),
          ...additionalAssetRows,
        ].filter((row) => requested.has(typeof row.source_path === "string" ? row.source_path : String(row.name)));
        return {
          rows,
        };
      }
      if (sql.includes("SELECT id, name, storage_path, size_bytes, source_run_id, metadata")) {
        return {
          rows: [
            {
              id: "file",
              name: "index.html",
              storage_path: "teams/team/projects/project/files/file/v1.html",
              size_bytes: 17,
              source_run_id: "33333333-3333-4333-8333-333333333333",
              metadata: {
                artifactPhase: "ui_design",
                source_path: "index.html",
                task_id: "task",
                session_id: "session",
                checkpoint_id: "checkpoint",
              },
            },
          ],
        };
      }
      if (sql.includes("FROM site_pages")) {
        return {
          rows: sitePages ?? [
            {
              slug: "index",
              path: "/",
              title: "Home",
              source_run_id: "33333333-3333-4333-8333-333333333333",
              source_phase: "ui_design",
              html_storage_path: "teams/team/projects/project/files/file/v1.html",
              status: "ready",
              metadata: {},
            },
          ],
        };
      }
      if (sql.includes("FROM sites") && sql.includes("root_file_id = $2")) return { rows: [] };
      if (sql.includes("SELECT 1 FROM site_domains")) return { rows: [] };
      return { rows: [] };
    }),
    connect: mock(async () => client),
  };
  return { pool, calls };
}

function makePublishRootPool(
  options: {
    sitePages?: Array<Record<string, unknown>>;
    configuredSourceFiles?: Array<Record<string, unknown>>;
    rootFiles?: Array<Record<string, unknown>>;
  } = {},
) {
  const fixture = makePool(
    0,
    true,
    "previous-publish",
    "previous-publish",
    true,
    null,
    undefined,
    new Map(),
    0,
    options.sitePages ?? [],
    options.configuredSourceFiles ?? [],
  );
  const rootFiles =
    options.rootFiles ??
    [
      ["root-index", "index.html", "text/html", "root/dist/index.html", "dist/index.html"],
      ["root-about", "index.html", "text/html", "root/dist/about/index.html", "dist/about/index.html"],
      ["root-docs", "index.html", "text/html", "root/dist/docs/index.html", "dist/docs/index.html"],
      ["root-app", "app.js", "application/javascript", "root/dist/app.js", "dist/app.js"],
    ].map(([id, name, mime_type, storage_path, resolved_path]) => ({
      id,
      name,
      mime_type,
      storage_path,
      resolved_path,
      size_bytes: 3,
      source_run_id: null,
      metadata: {},
      parent_folder_id: null,
    }));
  const originalQuery = fixture.pool.query;
  fixture.pool.query = mock(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("SELECT id, slug, root_file_id, homepage_path")) {
      fixture.calls.push({ sql, params, via: "pool" });
      return {
        rows: [
          {
            id: "site",
            slug: "launch",
            root_file_id: "file",
            homepage_path: "/",
            publish_root: "dist",
            active_publish_id: "previous-publish",
          },
        ],
      };
    }
    if (sql.includes("FROM project_files pf") && sql.includes("length($2) + 1")) {
      fixture.calls.push({ sql, params, via: "pool" });
      return { rows: rootFiles };
    }
    return originalQuery(sql, params);
  });
  return fixture;
}

function insertedPublishPages(calls: QueryCall[]) {
  return calls
    .filter((call) => call.via === "client" && call.sql.includes("INSERT INTO site_publish_pages"))
    .map((call) => ({ slug: call.params[1], path: call.params[2], storagePath: call.params[3] }));
}

// The owner's Publish button appears only once the site is newer than its last
// publish; a skipped auto-publish must leave that mark, or the button stays hidden.
function markedSiteChanged(calls: QueryCall[]): boolean {
  return calls.some((call) => /UPDATE sites\s+SET updated_at = NOW\(\)/.test(call.sql) && call.params[0] === "site");
}

afterEach(() => configureDriveWriteThrough(null));

describe("autoPublishStudioSite", () => {
  test("generated-site slug allocation checks persistent and disposable hostname reservations", async () => {
    const calls: string[] = [];
    const slug = await nextAvailableSlug(
      {
        query: async (sql: string) => {
          calls.push(sql);
          return { rows: calls.length === 1 ? [{}] : [] };
        },
      } as never,
      "launch.html",
    );

    expect(slug).toBe("launch-2");
    expect(calls[0]).toContain("FROM site_domains");
    expect(calls[0]).toContain("FROM vercel_app_domains");
  });

  test("a one- or two-letter page name still gets a valid site slug", async () => {
    // RL3: every turn on a project with `a.html` ended "Studio could not publish
    // 1 site update" (slug "a" is shorter than a slug may be) and failed settlement.
    const pool = { query: async () => ({ rows: [] }) } as never;
    expect(await nextAvailableSlug(pool, "a.html")).toBe("a-site");
    expect(await nextAvailableSlug(pool, "ab.html")).toBe("ab-site");
    expect(await nextAvailableSlug(pool, "abc.html")).toBe("abc");
  });

  test("concurrent first-site creators converge on the existing free-domain winner without orphan rows", async () => {
    let freeSiteId: string | null = null;
    let lock: Promise<void> = Promise.resolve();
    const createdSiteIds: string[] = [];
    const createdPageSiteIds: string[] = [];
    const pool = {
      query: mock(async (sql: string) => {
        if (sql.includes("SELECT 1 FROM site_domains")) return { rows: [] };
        if (sql.includes("FROM site_domains sd") && sql.includes("sd.kind = 'free_subdomain'")) {
          return { rows: freeSiteId ? [{ id: freeSiteId }] : [] };
        }
        return { rows: [] };
      }),
      connect: mock(async () => {
        let release: (() => void) | null = null;
        let pendingSiteId: string | null = null;
        let pendingPageSiteId: string | null = null;
        return {
          query: async (sql: string, params: unknown[] = []) => {
            if (sql.includes("pg_advisory_xact_lock")) {
              await lock;
              lock = new Promise((resolve) => {
                release = resolve;
              });
              return { rows: [] };
            }
            if (sql.includes("JOIN sites s ON s.id = sd.site_id")) {
              return { rows: freeSiteId ? [{ id: freeSiteId }] : [] };
            }
            if (sql.includes("INSERT INTO sites")) {
              pendingSiteId = params[0] as string;
              return { rows: [] };
            }
            if (sql.includes("INSERT INTO site_domains")) {
              if (freeSiteId) return { rows: [] };
              freeSiteId = params[0] as string;
              return { rows: [{ site_id: freeSiteId }] };
            }
            if (sql.includes("INSERT INTO site_pages")) {
              pendingPageSiteId = params[0] as string;
              return { rows: [] };
            }
            if (sql === "COMMIT") {
              if (pendingSiteId) createdSiteIds.push(pendingSiteId);
              if (pendingPageSiteId) createdPageSiteIds.push(pendingPageSiteId);
              release?.();
              return { rows: [] };
            }
            if (sql === "ROLLBACK") {
              release?.();
              return { rows: [] };
            }
            return { rows: [] };
          },
          release: mock(() => {}),
        };
      }),
    };
    const sourceFile = {
      id: "file",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "teams/team/projects/project/files/file/v1.html",
      size_bytes: 1,
      source_run_id: null,
      metadata: {},
    };
    const [first, second] = await Promise.all([
      createGeneratedArtifactSiteForAgent(pool as never, { projectId: "project", sourceFile, userId: "user" }),
      createGeneratedArtifactSiteForAgent(pool as never, { projectId: "project", sourceFile, userId: "user" }),
    ]);
    expect(first).toBe(second);
    expect(createdSiteIds).toEqual([first]);
    expect(createdPageSiteIds).toEqual([first]);
  });

  test("lost free-domain insert rolls back before refetching and adopts the winner without a page insert", async () => {
    const events: string[] = [];
    let afterRollback = false;
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("SELECT 1 FROM site_domains")) return { rows: [] };
        if (sql.includes("JOIN sites s ON s.id = sd.site_id")) {
          events.push("pool-refetch");
          return { rows: afterRollback ? [{ id: "winner" }] : [] };
        }
        return { rows: [] };
      },
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes("JOIN sites s ON s.id = sd.site_id")) return { rows: [] };
          if (sql.includes("INSERT INTO site_domains")) return { rows: [] };
          if (sql === "ROLLBACK") {
            events.push("rollback");
            afterRollback = true;
          }
          if (sql.includes("INSERT INTO site_pages")) events.push("page-insert");
          return { rows: [] };
        },
        release: () => {},
      }),
    };
    const result = await createGeneratedArtifactSiteForAgent(pool as never, {
      projectId: "project",
      sourceFile: {
        id: "file",
        name: "index.html",
        mime_type: "text/html",
        storage_path: "html",
        size_bytes: 1,
        source_run_id: null,
        metadata: {},
      },
      userId: "user",
    });
    expect(result).toBe("winner");
    expect(events).toEqual(["rollback", "pool-refetch"]);
  });

  test("returns the path-mode link when the server has no Site wildcard", async () => {
    const previous = { app: process.env.PUBLIC_APP_URL, root: process.env.SITE_ROOT_DOMAIN };
    process.env.PUBLIC_APP_URL = "https://studio.example.test";
    delete process.env.SITE_ROOT_DOMAIN;
    try {
      const { pool } = makePool();
      const { storage } = makeStorage();
      const result = await autoPublishStudioSite({
        pool: pool as never,
        teamId: "team",
        projectId: "project",
        siteId: "site",
        sourceFileId: "file",
        userId: "user",
        storage,
      });
      expect(result).toMatchObject({ status: "published", url: "https://studio.example.test/s/launch/" });
    } finally {
      if (previous.app === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = previous.app;
      if (previous.root === undefined) delete process.env.SITE_ROOT_DOMAIN;
      else process.env.SITE_ROOT_DOMAIN = previous.root;
    }
  });

  test("publishes a generated studio site snapshot and supersedes the previous snapshot", async () => {
    const { pool, calls } = makePool();
    const { storage, copies, puts } = makeStorage();

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(result).toMatchObject({
      siteId: "site",
      url: `https://launch.${SITES}/`,
      publishId: expect.any(String),
    });
    expect(copies).toHaveLength(2);
    const pagePut = puts.find((put) => put.key.endsWith("/pages/index/index.html"));
    const publishId = pagePut?.key.match(/\/publishes\/([^/]+)\//)?.[1];
    expect(publishId).toBeTruthy();
    expect(pagePut?.bytes).toContain(`href="assets/app.css?v=${publishId}"`);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publishes"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publish_pages"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("UPDATE site_publishes SET status = 'superseded'"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("UPDATE sites") && call.sql.includes("status = 'published'"))).toBe(
      true,
    );
  });

  test("publishes auto-derived root pages when there are no registered pages", async () => {
    const { pool, calls } = makePublishRootPool();
    const { storage, stored, copies, puts } = makeStorage();
    stored.set("root/dist/index.html", "home");
    stored.set("root/dist/about/index.html", "about");
    stored.set("root/dist/docs/index.html", "docs");
    stored.set("root/dist/app.js", "app");

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(puts).toHaveLength(0);
    expect(copies.map(({ src }) => src)).toEqual([
      "root/dist/about/index.html",
      "root/dist/app.js",
      "root/dist/docs/index.html",
      "root/dist/index.html",
    ]);
    expect(insertedPublishPages(calls).map(({ path }) => path)).toEqual(["/", "/about/index.html", "/docs/index.html"]);
    expect(calls.some((call) => call.sql.includes("FROM site_pages"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("name = ANY($3::text[])"))).toBe(false);
    expect(
      calls.some((call) => call.sql.includes("INSERT INTO site_publish_assets") && call.params[1] === "/app.js"),
    ).toBe(true);
  });

  test("registered root page replaces an auto-derived page at the same path", async () => {
    const registeredSource = {
      id: "00000000-0000-0000-0000-000000000501",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "teams/team/projects/project/files/registered-about/v1.html",
      size_bytes: 16,
      source_run_id: null,
      metadata: { source_path: "registered/about/index.html" },
    };
    const { pool, calls } = makePublishRootPool({
      configuredSourceFiles: [registeredSource],
      sitePages: [
        {
          slug: "registered-about",
          path: "/about",
          title: "Registered About",
          source_run_id: null,
          source_phase: null,
          html_storage_path: "stale-about.html",
          status: "ready",
          metadata: { source_file_id: registeredSource.id },
        },
      ],
    });
    const { storage, stored, copies } = makeStorage();
    stored.set("root/dist/index.html", "home");
    stored.set("root/dist/about/index.html", "auto about");
    stored.set("root/dist/docs/index.html", "docs");
    stored.set("root/dist/app.js", "app");
    stored.set(registeredSource.storage_path, "registered about");

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(insertedPublishPages(calls)).toEqual([
      expect.objectContaining({ path: "/" }),
      expect.objectContaining({
        slug: "registered-about",
        path: "/about/index.html",
        storagePath: expect.stringContaining("/pages/registered-about/index.html"),
      }),
      expect.objectContaining({ path: "/docs/index.html" }),
    ]);
    expect(copies.some((copy) => copy.src === registeredSource.storage_path)).toBe(true);
  });

  test("registered root page is added alongside non-colliding auto-derived pages", async () => {
    const registeredSource = {
      id: "00000000-0000-0000-0000-000000000502",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "teams/team/projects/project/files/registered-contact/v1.html",
      size_bytes: 18,
      source_run_id: null,
      metadata: { source_path: "registered/contact/index.html" },
    };
    const { pool, calls } = makePublishRootPool({
      configuredSourceFiles: [registeredSource],
      sitePages: [
        {
          slug: "contact",
          path: "/contact",
          title: "Contact",
          source_run_id: null,
          source_phase: null,
          html_storage_path: null,
          status: "ready",
          metadata: { source_file_id: registeredSource.id },
        },
      ],
    });
    const { storage, stored } = makeStorage();
    stored.set("root/dist/index.html", "home");
    stored.set("root/dist/about/index.html", "about");
    stored.set("root/dist/docs/index.html", "docs");
    stored.set("root/dist/app.js", "app");
    stored.set(registeredSource.storage_path, "registered contact");

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(insertedPublishPages(calls).map(({ path }) => path)).toEqual([
      "/",
      "/about/index.html",
      "/contact/index.html",
      "/docs/index.html",
    ]);
  });

  test("skips an unavailable registered root page without dropping auto-derived pages", async () => {
    const missingSourceId = "00000000-0000-0000-0000-000000000503";
    const secondMissingSourceId = "00000000-0000-0000-0000-000000000504";
    const { pool, calls } = makePublishRootPool({
      sitePages: [
        {
          slug: "missing",
          path: "/missing",
          title: "Missing",
          source_run_id: null,
          source_phase: null,
          html_storage_path: "stale-missing.html",
          status: "ready",
          metadata: { source_file_id: missingSourceId },
        },
        {
          slug: "also-missing",
          path: "/also-missing",
          title: "Also missing",
          source_run_id: null,
          source_phase: null,
          html_storage_path: "stale-also-missing.html",
          status: "ready",
          metadata: { source_file_id: secondMissingSourceId },
        },
      ],
    });
    const { storage, stored } = makeStorage();
    stored.set("root/dist/index.html", "home");
    stored.set("root/dist/about/index.html", "about");
    stored.set("root/dist/docs/index.html", "docs");
    stored.set("root/dist/app.js", "app");

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(insertedPublishPages(calls).map(({ path }) => path)).toEqual(["/", "/about/index.html", "/docs/index.html"]);
    const sourceLookups = calls.filter((call) => call.via === "pool" && call.sql.includes("id = ANY($2::uuid[])"));
    expect(sourceLookups).toHaveLength(1);
    expect(sourceLookups[0]?.params).toEqual(["project", [missingSourceId, secondMissingSourceId]]);
  });

  test("skips a typed unavailable source even when its message text changes", async () => {
    const missingSourceId = "00000000-0000-0000-0000-000000000505";
    const error = new SitePublishSourceUnavailableError(missingSourceId, "unavailable");
    error.message = "wording changed independently";
    const pool = {
      query: mock(async () => {
        throw error;
      }),
    };

    const result = await materializeConfiguredSitePublishPages({
      pool: pool as never,
      projectId: "project",
      storage: makeStorage().storage,
      sourceFile: {
        id: "file",
        storage_path: "teams/team/projects/project/files/file/v1.html",
        size_bytes: 17,
        source_run_id: null,
        metadata: {},
      },
      configuredPages: [
        {
          slug: "missing",
          path: "/missing",
          title: "Missing",
          source_run_id: null,
          source_phase: null,
          html_storage_path: "stale-missing.html",
          status: "ready",
          metadata: { source_file_id: missingSourceId },
        },
      ],
      context: {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "publish",
        homepagePath: "/",
      },
      skipUnavailableSources: true,
      fallbackToSourceWhenEmpty: false,
    });

    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(result.pages).toEqual([]);
  });

  test("two registered pages from different files at one address are refused naming both files", async () => {
    const sourceRow = (id: string, name: string, sourcePath: string) => ({
      id,
      project_id: "project",
      kind: "generated_artifact",
      name,
      mime_type: "text/html",
      storage_path: `teams/team/projects/project/files/${id}/v1.html`,
      size_bytes: 10,
      source_run_id: null,
      metadata: { source_path: sourcePath },
      current_version_id: null,
      parent_folder_id: null,
      deleted_at: null,
      upload_status: "active",
    });
    const page = (path: string, sourceFileId: string) => ({
      slug: path.slice(1).replaceAll("/", "-"),
      path,
      title: path,
      source_run_id: null,
      source_phase: null,
      html_storage_path: null,
      status: "ready",
      metadata: { source_file_id: sourceFileId },
    });
    const pool = {
      query: mock(async (sql: string) =>
        sql.includes("id = ANY($2::uuid[])")
          ? {
              rows: [
                sourceRow("file-folder", "index.html", "promo-a/index.html"),
                sourceRow("file-flat", "promo-a.html", "promo-a.html"),
              ],
            }
          : { rows: [] },
      ),
    };

    await expect(
      materializeConfiguredSitePublishPages({
        pool: pool as never,
        projectId: "project",
        storage: makeStorage().storage,
        sourceFile: {
          id: "file",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 17,
          source_run_id: null,
          metadata: {},
        },
        configuredPages: [page("/promo-a", "file-folder"), page("/promo-a/index.html", "file-flat")],
        context: { teamId: "team", projectId: "project", siteId: "site", publishId: "publish", homepagePath: "/" },
      }),
    ).rejects.toThrow(
      "/promo-a/index.html is claimed by promo-a/index.html (page /promo-a) and promo-a.html (page /promo-a/index.html).",
    );
  });

  test("a folder publish does not let the previous publish's page rows pin their first version", async () => {
    // Every publish mirrors its pages into site_pages with the exact version key
    // it served and no source file. Read back as registered pages, those rows
    // outranked the folder snapshot and republished the first version forever.
    const { storage, copies, puts } = makeStorage();
    const mirrored = (path: string) => ({
      slug: path === "/" ? "index" : path.slice(1),
      path,
      title: path,
      source_run_id: null,
      source_phase: null,
      html_storage_path: `teams/team/projects/project/files${path}/v1.html`,
      status: "ready",
      metadata: {},
    });

    const result = await materializeConfiguredSitePublishPages({
      pool: { query: mock(async () => ({ rows: [] })) } as never,
      projectId: "project",
      storage,
      sourceFile: {
        id: "file",
        storage_path: "teams/team/projects/project/files/out/index/v2.html",
        size_bytes: 17,
        source_run_id: null,
        metadata: {},
      },
      configuredPages: [mirrored("/"), mirrored("/p3")],
      context: { teamId: "team", projectId: "project", siteId: "site", publishId: "publish", homepagePath: "/" },
      skipUnavailableSources: true,
      fallbackToSourceWhenEmpty: false,
    });

    expect(result.pages).toEqual([]);
    expect([...copies, ...puts]).toEqual([]);
  });

  test("tolerant configured-page resolution still rejects ambiguous replacements", async () => {
    const staleId = "00000000-0000-0000-0000-000000000506";
    const sourcePath = "slides/ambiguous-folder/index.html";
    const stale = {
      id: staleId,
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "stale.html",
      size_bytes: 100,
      source_run_id: null,
      metadata: { source_path: sourcePath },
      deleted_at: "2026-08-28T22:25:56.000Z",
      upload_status: "active",
    };
    const replacement = {
      ...stale,
      id: "00000000-0000-0000-0000-000000000507",
      storage_path: "live-a.html",
      deleted_at: null,
    };
    const { pool } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      new Map(),
      0,
      [],
      [],
      [],
      [stale],
      [replacement, { ...replacement, id: "00000000-0000-0000-0000-000000000508", storage_path: "live-b.html" }],
    );

    await expect(
      materializeConfiguredSitePublishPages({
        pool: pool as never,
        projectId: "project",
        storage: makeStorage().storage,
        sourceFile: {
          id: "file",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 17,
          source_run_id: null,
          metadata: {},
        },
        configuredPages: [
          {
            slug: "ambiguous",
            path: "/ambiguous",
            title: "Ambiguous",
            source_run_id: null,
            source_phase: null,
            html_storage_path: stale.storage_path,
            status: "ready",
            metadata: { source_file_id: staleId },
          },
        ],
        context: {
          teamId: "team",
          projectId: "project",
          siteId: "site",
          publishId: "publish",
          homepagePath: "/",
        },
        skipUnavailableSources: true,
        fallbackToSourceWhenEmpty: false,
      }),
    ).rejects.toThrow(`site publish source is ambiguous: ${staleId}`);
  });

  test("creates and publishes the free studio site for a generated HTML artifact", async () => {
    const { pool, calls } = makePool();
    const { storage } = makeStorage();

    const result = await autoPublishGeneratedArtifactSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(calls.some((call) => call.sql.includes("INSERT INTO sites"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_domains"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publish_pages"))).toBe(true);
  });

  test("chooses a stable project-relative index root regardless of candidate arrival order", async () => {
    const candidate = (id: string, sourcePath: string) => ({
      id,
      name: "index.html",
      mime_type: "text/html",
      storage_path: `teams/team/projects/project/files/${id}/v1.html`,
      size_bytes: 17,
      source_run_id: "33333333-3333-4333-8333-333333333333",
      metadata: { artifactPhase: "ui_design", source_path: sourcePath },
    });
    const topLevel = candidate("top", "index.html");
    const nested = [
      candidate("marketing", "marketing/index.html"),
      candidate("docs", "docs/index.html"),
      candidate("deep", "pages/about/index.html"),
    ];

    for (const candidates of [
      [nested[0]!, topLevel, nested[2]!, nested[1]!],
      [nested[1]!, nested[2]!, nested[0]!, topLevel],
    ]) {
      const { pool, calls } = makePool(0, true, "previous-publish", "previous-publish", true, null, candidates);
      const { storage } = makeStorage();

      await autoPublishGeneratedArtifactSite({
        pool: pool as never,
        teamId: "team",
        projectId: "project",
        sourceFileId: "file",
        userId: "user",
        storage,
      });

      const insertSite = calls.find((call) => call.sql.includes("INSERT INTO sites"));
      expect(insertSite?.params[2]).toBe("top");
    }
  });

  test("uses shallowest then lexicographic project-relative index path when no top-level index exists", async () => {
    const candidate = (id: string, sourcePath: string) => ({
      id,
      name: "index.html",
      mime_type: "text/html",
      storage_path: `teams/team/projects/project/files/${id}/v1.html`,
      size_bytes: 17,
      source_run_id: "33333333-3333-4333-8333-333333333333",
      metadata: { artifactPhase: "ui_design", source_path: sourcePath },
    });
    const deep = candidate("deep", "pages/about/index.html");
    const lexicalWinner = candidate("docs", "docs/index.html");
    const sibling = candidate("marketing", "marketing/index.html");

    for (const candidates of [
      [sibling, deep, lexicalWinner],
      [lexicalWinner, sibling, deep],
    ]) {
      const { pool, calls } = makePool(0, true, "previous-publish", "previous-publish", true, null, candidates);

      await autoPublishGeneratedArtifactSite({
        pool: pool as never,
        teamId: "team",
        projectId: "project",
        sourceFileId: "file",
        userId: "user",
        storage: makeStorage().storage,
      });

      const insertSite = calls.find((call) => call.sql.includes("INSERT INTO sites"));
      expect(insertSite?.params[2]).toBe("docs");
    }
  });

  test("prefers a renamed live folder path over stale source metadata and resolves duplicate paths by source then id", async () => {
    const candidate = (id: string, parentFolderId: string | null, sourcePath: string) => ({
      id,
      name: "index.html",
      mime_type: "text/html",
      storage_path: `teams/team/projects/project/files/${id}/v1.html`,
      size_bytes: 17,
      source_run_id: "33333333-3333-4333-8333-333333333333",
      parent_folder_id: parentFolderId,
      metadata: { source_path: sourcePath },
    });
    const candidates = [
      candidate("z-stale", "renamed-folder", "old/index.html"),
      candidate("a-stamp", null, "renamed/index.html"),
    ];
    const { pool, calls } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      candidates,
      new Map([["renamed-folder", "renamed"]]),
    );
    await autoPublishGeneratedArtifactSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      sourceFileId: "file",
      userId: "user",
      storage: makeStorage().storage,
    });
    expect(calls.some((call) => call.sql.includes("WITH RECURSIVE folder_paths"))).toBe(true);
    expect(calls.find((call) => call.sql.includes("INSERT INTO sites"))?.params[2]).toBe("z-stale");
  });

  test("breaks same-source duplicate paths by stable id regardless of arrival order", async () => {
    const candidate = (id: string) => ({
      id,
      name: "index.html",
      mime_type: "text/html",
      storage_path: `teams/team/projects/project/files/${id}/v1.html`,
      size_bytes: 17,
      source_run_id: "33333333-3333-4333-8333-333333333333",
      parent_folder_id: null,
      metadata: { source_path: "same/index.html" },
    });
    const lowerId = candidate("a-root");
    const higherId = candidate("z-root");
    for (const candidates of [
      [higherId, lowerId],
      [lowerId, higherId],
    ]) {
      const { pool, calls } = makePool(0, true, "previous-publish", "previous-publish", true, null, candidates);
      await autoPublishGeneratedArtifactSite({
        pool: pool as never,
        teamId: "team",
        projectId: "project",
        sourceFileId: "file",
        userId: "user",
        storage: makeStorage().storage,
      });
      expect(calls.find((call) => call.sql.includes("INSERT INTO sites"))?.params[2]).toBe("a-root");
    }
  });

  test("publishes through the existing project studio site instead of creating another subdomain", async () => {
    const { pool, calls } = makePool(0, true, "previous-publish", "previous-publish", true, "project-site");
    const { storage } = makeStorage();

    const result = await autoPublishGeneratedArtifactSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(calls.some((call) => call.sql.includes("INSERT INTO sites"))).toBe(false);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_domains"))).toBe(false);
    expect(
      calls.some((call) => call.sql.includes("INSERT INTO site_publishes") && call.params[1] === "project-site"),
    ).toBe(true);
  });

  test("publishes assets the page references regardless of the writing session", async () => {
    const { pool, calls } = makePool(0, true);
    const { storage, copies } = makeStorage();

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html" },
        storage_path: "teams/team/projects/project/files/file/v1.html",
      },
      storage,
    );

    expect(assets).toMatchObject([
      {
        path: "/assets/app.css",
        sourceStoragePath: "teams/team/projects/project/files/assets/app/v1.css",
      },
      {
        path: "/images/bg.png",
        sourceStoragePath: "teams/team/projects/project/files/images/bg/v1.png",
      },
    ]);

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(copies.some((copy) => copy.src === "teams/team/projects/project/files/assets/app/v1.css")).toBe(true);
    expect(copies.some((copy) => copy.src === "teams/team/projects/project/files/images/bg/v1.png")).toBe(true);
    expect(copies.some((copy) => copy.dst.endsWith("/assets/assets/app.css"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publish_assets"))).toBe(true);
  });

  test("auto-publish discovers assets from configured non-root pages", async () => {
    const slideFile = {
      id: "00000000-0000-0000-0000-000000000402",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "teams/team/projects/project/files/slide/v1.html",
      size_bytes: 100,
      source_run_id: null,
      metadata: { source_path: "slides/slide-003/index.html" },
    };
    const sitePages = [
      {
        slug: "index",
        path: "/",
        title: "Home",
        source_run_id: null,
        source_phase: null,
        html_storage_path: "teams/team/projects/project/files/file/v1.html",
        status: "ready",
        metadata: { source_file_id: "file" },
      },
      {
        slug: "slide-003",
        path: "/deck/slide-003",
        title: "Slide 3",
        source_run_id: null,
        source_phase: null,
        html_storage_path: slideFile.storage_path,
        status: "ready",
        metadata: { source_file_id: slideFile.id },
      },
    ];
    const additionalAssetRows = [
      {
        name: "hero.png",
        source_path: "slides/slide-003/hero.png",
        mime_type: "image/png",
        storage_path: "teams/team/projects/project/files/slide-hero/v1.png",
        size_bytes: 3,
        source_run_id: null,
        metadata: { source_path: "slides/slide-003/hero.png" },
      },
    ];
    const { pool } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      new Map(),
      0,
      sitePages,
      [slideFile],
      additionalAssetRows,
    );
    const { storage, stored, copies } = makeStorage();
    stored.set(slideFile.storage_path, '<img src="hero.png">');
    stored.set("teams/team/projects/project/files/slide-hero/v1.png", "png");

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("published");
    expect(
      copies.some(
        (copy) =>
          copy.src === "teams/team/projects/project/files/slide-hero/v1.png" &&
          copy.dst.endsWith("/assets/deck/slide-003/hero.png"),
      ),
    ).toBe(true);
  });

  test("resolves a tombstoned configured page to the unique live HTML artifact at the same source path", async () => {
    const staleId = "00000000-0000-0000-0000-000000000410";
    const replacement = {
      id: "00000000-0000-0000-0000-000000000411",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "teams/team/projects/project/files/slide-live/v2.html",
      size_bytes: 100,
      source_run_id: null,
      metadata: { source_path: "slides/slide-002/index.html" },
      deleted_at: null,
      upload_status: "active",
    };
    const stale = {
      ...replacement,
      id: staleId,
      storage_path: "teams/team/projects/project/files/slide-stale/v1.html",
      deleted_at: "2026-08-28T22:25:56.000Z",
    };
    const sitePages = [
      {
        slug: "slide-002",
        path: "/slides/slide-002",
        title: "Slide 2",
        source_run_id: null,
        source_phase: null,
        html_storage_path: stale.storage_path,
        status: "ready",
        metadata: { source_file_id: staleId },
      },
    ];
    const { pool } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      new Map(),
      0,
      sitePages,
      [],
      [],
      [stale],
      [replacement],
    );
    const { storage, stored, copies } = makeStorage();
    stored.set(replacement.storage_path, "<main>Current slide</main>");

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result).toMatchObject({
      status: "published",
      publishId: expect.any(String),
      siteId: "site",
      url: `https://launch.${SITES}/`,
    });
    expect(copies.some((copy) => copy.src === replacement.storage_path)).toBe(true);
    expect(copies.some((copy) => copy.src === stale.storage_path)).toBe(false);
  });

  test("keeps an exact live configured page even when another live artifact has the same source path", async () => {
    const exact = {
      id: "00000000-0000-0000-0000-000000000420",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "teams/team/projects/project/files/exact/v3.html",
      size_bytes: 100,
      source_run_id: null,
      metadata: { source_path: "slides/slide-003/index.html" },
      deleted_at: null,
      upload_status: "active",
    };
    const samePath = { ...exact, id: "00000000-0000-0000-0000-000000000421", storage_path: "other.html" };
    const sitePages = [
      {
        slug: "slide-003",
        path: "/slides/slide-003",
        title: "Slide 3",
        source_run_id: null,
        source_phase: null,
        html_storage_path: "frozen.html",
        status: "ready",
        metadata: { source_file_id: exact.id },
      },
    ];
    const { pool } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      new Map(),
      0,
      sitePages,
      [exact],
      [],
      [],
      [samePath],
    );
    const { storage, stored, copies } = makeStorage();
    stored.set(exact.storage_path, "<main>Exact</main>");

    await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(copies.some((copy) => copy.src === exact.storage_path)).toBe(true);
    expect(copies.some((copy) => copy.src === samePath.storage_path)).toBe(false);
  });

  test("fails closed when a tombstoned configured page has no live same-path replacement", async () => {
    const staleId = "00000000-0000-0000-0000-000000000430";
    const stale = {
      id: staleId,
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "stale.html",
      size_bytes: 100,
      source_run_id: null,
      metadata: { source_path: "slides/missing/index.html" },
      deleted_at: "2026-08-28T22:25:56.000Z",
      upload_status: "active",
    };
    const { pool } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      new Map(),
      0,
      [
        {
          slug: "missing",
          path: "/missing",
          title: "Missing",
          source_run_id: null,
          source_phase: null,
          html_storage_path: stale.storage_path,
          status: "ready",
          metadata: { source_file_id: staleId },
        },
      ],
      [],
      [],
      [stale],
    );
    const { storage } = makeStorage();

    await expect(
      autoPublishStudioSite({
        pool: pool as never,
        teamId: "team",
        projectId: "project",
        siteId: "site",
        sourceFileId: "file",
        userId: "user",
        storage,
      }),
    ).rejects.toMatchObject({
      fileId: staleId,
      statusCode: 409,
      message:
        'The page /missing uses "slides/missing/index.html", which was deleted. Choose a new file for that page, then publish again.',
    });
  });

  test("fails closed when a tombstoned configured page has multiple live same-path replacements", async () => {
    const staleId = "00000000-0000-0000-0000-000000000440";
    const sourcePath = "slides/ambiguous/index.html";
    const stale = {
      id: staleId,
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "stale.html",
      size_bytes: 100,
      source_run_id: null,
      metadata: { source_path: sourcePath },
      deleted_at: "2026-08-28T22:25:56.000Z",
      upload_status: "active",
    };
    const replacement = {
      ...stale,
      id: "00000000-0000-0000-0000-000000000441",
      storage_path: "live-a.html",
      deleted_at: null,
    };
    const { pool } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      new Map(),
      0,
      [
        {
          slug: "ambiguous",
          path: "/ambiguous",
          title: "Ambiguous",
          source_run_id: null,
          source_phase: null,
          html_storage_path: stale.storage_path,
          status: "ready",
          metadata: { source_file_id: staleId },
        },
      ],
      [],
      [],
      [stale],
      [replacement, { ...replacement, id: "00000000-0000-0000-0000-000000000442", storage_path: "live-b.html" }],
    );
    const { storage } = makeStorage();

    await expect(
      autoPublishStudioSite({
        pool: pool as never,
        teamId: "team",
        projectId: "project",
        siteId: "site",
        sourceFileId: "file",
        userId: "user",
        storage,
      }),
    ).rejects.toThrow(`site publish source is ambiguous: ${staleId}`);
  });

  test("a folder page publishes a same-directory asset under its own route, not the source directory", async () => {
    const { storage, stored } = makeStorage();
    const pageKey = "teams/team/projects/project/files/slide/v1.html";
    const heroKey = "teams/team/projects/project/files/slide-hero/v1.png";
    stored.set(pageKey, '<img src="hero.png">');
    stored.set(heroKey, "png");
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          expect(params[2]).toEqual(["slides/slide-003/hero.png"]);
          return {
            rows: [
              {
                name: "hero.png",
                source_path: "slides/slide-003/hero.png",
                mime_type: "image/png",
                storage_path: heroKey,
                size_bytes: 3,
                source_run_id: null,
                metadata: { source_path: "slides/slide-003/hero.png" },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "slide-file",
        name: "index.html",
        metadata: { source_path: "slides/slide-003/index.html" },
        storage_path: pageKey,
      },
      storage,
      { refreshed: true, publicPagePath: "/slide-003" },
    );

    expect(assets).toMatchObject([{ path: "/slide-003/hero.png", sourceStoragePath: heroKey }]);
  });

  test("a folder page at an arbitrary nested route publishes its CSS dependencies under that route", async () => {
    const { storage, stored } = makeStorage();
    const pageKey = "teams/team/projects/project/files/slide/v1.html";
    const cssKey = "teams/team/projects/project/files/slide-theme/v1.css";
    const textureKey = "teams/team/projects/project/files/slide-texture/v1.svg";
    stored.set(pageKey, '<link rel="stylesheet" href="theme.css">');
    stored.set(cssKey, '.hero { background: url("texture.svg"); }');
    stored.set(textureKey, "svg");
    const rowsByPath = new Map([
      [
        "slides/slide-003/theme.css",
        {
          name: "theme.css",
          source_path: "slides/slide-003/theme.css",
          mime_type: "text/css",
          storage_path: cssKey,
          size_bytes: 42,
          source_run_id: null,
          metadata: { source_path: "slides/slide-003/theme.css" },
        },
      ],
      [
        "slides/slide-003/texture.svg",
        {
          name: "texture.svg",
          source_path: "slides/slide-003/texture.svg",
          mime_type: "image/svg+xml",
          storage_path: textureKey,
          size_bytes: 3,
          source_run_id: null,
          metadata: { source_path: "slides/slide-003/texture.svg" },
        },
      ],
    ]);
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          return { rows: ((params[2] as string[]) ?? []).flatMap((name) => rowsByPath.get(name) ?? []) };
        }
        return { rows: [] };
      }),
    };

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "slide-file",
        name: "index.html",
        metadata: { source_path: "slides/slide-003/index.html" },
        storage_path: pageKey,
      },
      storage,
      { refreshed: true, publicPagePath: "/deck/slide-003" },
    );

    expect(assets.map((asset) => asset.path)).toEqual(["/deck/slide-003/texture.svg", "/deck/slide-003/theme.css"]);
  });

  test("clamps CSS parent traversal at the public site root", async () => {
    const { storage, stored } = makeStorage();
    const pageKey = "teams/team/projects/project/files/slide/v1.html";
    const cssKey = "teams/team/projects/project/files/deck-css/v1.css";
    const backgroundKey = "teams/team/projects/project/files/nested-background/v1.svg";
    stored.set(pageKey, '<link rel="stylesheet" href="../shared/deck.css">');
    stored.set(cssKey, '.slide { background: url("../../media/nested-background.svg"); }');
    stored.set(backgroundKey, "svg");
    const rowsByPath = new Map([
      [
        "slides/shared/deck.css",
        {
          name: "deck.css",
          source_path: "slides/shared/deck.css",
          mime_type: "text/css",
          storage_path: cssKey,
          size_bytes: 67,
          source_run_id: null,
          metadata: { source_path: "slides/shared/deck.css" },
        },
      ],
      [
        "media/nested-background.svg",
        {
          name: "nested-background.svg",
          source_path: "media/nested-background.svg",
          mime_type: "image/svg+xml",
          storage_path: backgroundKey,
          size_bytes: 3,
          source_run_id: null,
          metadata: { source_path: "media/nested-background.svg" },
        },
      ],
    ]);
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          return { rows: ((params[2] as string[]) ?? []).flatMap((name) => rowsByPath.get(name) ?? []) };
        }
        return { rows: [] };
      }),
    };

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "slide-file",
        name: "index.html",
        metadata: { source_path: "slides/slide-003/index.html" },
        storage_path: pageKey,
      },
      storage,
      { refreshed: true, publicPagePath: "/slide-003" },
    );

    expect(assets).toMatchObject([
      { path: "/media/nested-background.svg", sourceStoragePath: backgroundKey },
      { path: "/shared/deck.css", sourceStoragePath: cssKey },
    ]);
  });

  test("publishes project-root assets referenced by a nested presentation slide", async () => {
    const { storage, stored } = makeStorage();
    const sourceStoragePath = "teams/team/projects/project/files/slide/v1.html";
    const tokensStoragePath = "teams/team/projects/project/files/deck-tokens/v1.css";
    stored.set(sourceStoragePath, '<link rel="stylesheet" href="../../deck-tokens.css"><main>Slide</main>');
    stored.set(tokensStoragePath, ":root { --brand: black; }");
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          expect(params[2]).toEqual(["beacon-deck/deck-tokens.css"]);
          return {
            rows: [
              {
                name: "deck-tokens.css",
                mime_type: "text/css",
                storage_path: tokensStoragePath,
                size_bytes: 26,
                source_run_id: null,
                metadata: {
                  artifactPhase: "ui_design",
                  source_path: "beacon-deck/deck-tokens.css",
                },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "slide-file",
        name: "index.html",
        metadata: { source_path: "beacon-deck/slides/slide-001/index.html" },
        storage_path: sourceStoragePath,
      },
      storage,
    );

    expect(assets).toMatchObject([
      {
        path: "/deck-tokens.css",
        sourceStoragePath: tokensStoragePath,
      },
    ]);
  });

  test("prefers a canonical source-path asset over a colliding legacy full-name asset", async () => {
    const { storage, stored } = makeStorage();
    const sourceStoragePath = "teams/team/projects/project/files/slide/v1.html";
    const canonicalStoragePath = "teams/team/projects/project/files/deck-tokens/canonical.css";
    const legacyStoragePath = "teams/team/projects/project/files/deck-tokens/legacy.css";
    stored.set(sourceStoragePath, '<link rel="stylesheet" href="../../z/deck-tokens.css"><main>Slide</main>');
    stored.set(canonicalStoragePath, ":root { --brand: canonical; }");
    stored.set(legacyStoragePath, ":root { --brand: legacy; }");
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          expect(params[2]).toEqual(["beacon-deck/z/deck-tokens.css"]);
          return {
            rows: [
              {
                name: "deck-tokens.css",
                source_path: "beacon-deck/z/deck-tokens.css",
                mime_type: "text/css",
                storage_path: canonicalStoragePath,
                size_bytes: 30,
                source_run_id: null,
                metadata: {
                  artifactPhase: "ui_design",
                  source_path: "beacon-deck/z/deck-tokens.css",
                },
              },
              {
                name: "beacon-deck/z/deck-tokens.css",
                source_path: null,
                mime_type: "text/css",
                storage_path: legacyStoragePath,
                size_bytes: 27,
                source_run_id: null,
                metadata: { artifactPhase: "ui_design" },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "slide-file",
        name: "index.html",
        metadata: { source_path: "beacon-deck/slides/slide-001/index.html" },
        storage_path: sourceStoragePath,
      },
      storage,
    );

    expect(assets).toMatchObject([
      {
        path: "/z/deck-tokens.css",
        sourceStoragePath: canonicalStoragePath,
      },
    ]);
  });

  test("fails closed when two canonical assets claim one source path with different storage", async () => {
    const { storage, stored } = makeStorage();
    const sourceStoragePath = "teams/team/projects/project/files/slide/v1.html";
    stored.set(sourceStoragePath, '<link rel="stylesheet" href="../../deck-tokens.css"><main>Slide</main>');
    const pool = {
      query: mock(async (sql: string) => {
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          return {
            rows: [
              {
                name: "deck-tokens.css",
                source_path: "beacon-deck/deck-tokens.css",
                mime_type: "text/css",
                storage_path: "teams/team/projects/project/files/deck-tokens/first.css",
                size_bytes: 10,
                source_run_id: null,
                metadata: { source_path: "beacon-deck/deck-tokens.css" },
              },
              {
                name: "tokens.css",
                source_path: "beacon-deck/deck-tokens.css",
                mime_type: "text/css",
                storage_path: "teams/team/projects/project/files/deck-tokens/second.css",
                size_bytes: 11,
                source_run_id: null,
                metadata: { source_path: "beacon-deck/deck-tokens.css" },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    await expect(
      listStorageBackedPublishAssets(
        pool as never,
        "project",
        {
          id: "slide-file",
          name: "index.html",
          metadata: { source_path: "beacon-deck/slides/slide-001/index.html" },
          storage_path: sourceStoragePath,
        },
        storage,
      ),
    ).rejects.toMatchObject({
      code: "AMBIGUOUS_SITE_ASSETS",
      ambiguous_assets: ["beacon-deck/deck-tokens.css"],
    });
  });

  /** Copies of the logo: in a folder (`id`/`path`) or a flat twin (`id: null`), with when each was last written. */
  function cubeLogoPool(copies: Array<{ id: string | null; path: string; written: string | null }>) {
    return {
      query: mock(async (sql: string) => {
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          return {
            rows: copies.map((copy, index) => ({
              id: `file-${index}`,
              parent_folder_id: copy.id,
              name: copy.id === null ? "assets/cube-logo-wordmark.png" : "cube-logo-wordmark.png",
              source_path: "assets/cube-logo-wordmark.png",
              mime_type: "image/png",
              storage_path: `teams/team/projects/project/files/logo/v${index}.png`,
              size_bytes: 10,
              source_run_id: null,
              metadata: { source_path: "assets/cube-logo-wordmark.png" },
              current_version_written_us: copy.written,
            })),
          };
        }
        if (sql.includes("FROM folder_paths WHERE id = ANY"))
          return { rows: copies.filter((copy) => copy.id !== null) };
        return { rows: [] };
      }),
    };
  }
  const cubeLogoPage = { id: "home-file", name: "index.html", metadata: { source_path: "index.html" } };

  // A move keeps the moved file's bytes and write time, so the file saved at the freed path is as new or newer.
  test.each([
    ["older", "1000"],
    ["as old", "2000"],
  ])("a moved file still stamped with an asset's old path, written %s, does not block the file that lives there", async (_, movedWritten) => {
    const { storage, stored } = makeStorage();
    stored.set("home.html", '<img src="assets/cube-logo-wordmark.png">');
    const pool = cubeLogoPool([
      { id: "folder-brand", path: "brand", written: movedWritten },
      { id: "folder-assets", path: "assets", written: "2000" },
    ]);

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      { ...cubeLogoPage, storage_path: "home.html" },
      storage,
    );

    expect(assets).toMatchObject([
      {
        path: "/assets/cube-logo-wordmark.png",
        sourcePath: "assets/cube-logo-wordmark.png",
        sourceStoragePath: "teams/team/projects/project/files/logo/v1.png",
      },
    ]);
  });

  test("a folder copy saved after its flat twin publishes", async () => {
    const { storage, stored } = makeStorage();
    stored.set("home.html", '<img src="assets/cube-logo-wordmark.png">');
    const pool = cubeLogoPool([
      { id: null, path: "", written: "1000" },
      { id: "folder-assets", path: "assets", written: "2000" },
    ]);

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      { ...cubeLogoPage, storage_path: "home.html" },
      storage,
    );

    expect(assets).toMatchObject([{ sourceStoragePath: "teams/team/projects/project/files/logo/v1.png" }]);
  });

  test("a flat twin saved after the folder copy refuses the publish instead of serving the older folder copy", async () => {
    const { storage, stored } = makeStorage();
    stored.set("home.html", '<img src="assets/cube-logo-wordmark.png">');
    const pool = cubeLogoPool([
      { id: null, path: "", written: "3000" },
      { id: "folder-assets", path: "assets", written: "2000" },
    ]);

    await expect(
      listStorageBackedPublishAssets(pool as never, "project", { ...cubeLogoPage, storage_path: "home.html" }, storage),
    ).rejects.toThrow(
      'ambiguous_assets: ["assets/cube-logo-wordmark.png"]\nassets/cube-logo-wordmark.png is saved more than once in Files, with different content',
    );
  });

  test("two saved files that both live at one asset path refuse the publish and say so", async () => {
    const { storage, stored } = makeStorage();
    stored.set("home.html", '<img src="assets/cube-logo-wordmark.png">');
    const pool = cubeLogoPool([
      { id: "folder-assets-1", path: "assets", written: "1000" },
      { id: "folder-assets-2", path: "assets", written: "2000" },
    ]);

    await expect(
      listStorageBackedPublishAssets(pool as never, "project", { ...cubeLogoPage, storage_path: "home.html" }, storage),
    ).rejects.toThrow(
      'ambiguous_assets: ["assets/cube-logo-wordmark.png"]\nassets/cube-logo-wordmark.png is saved more than once in Files, with different content: delete the extra copy in Files',
    );
  });

  test("refreshes source workspace before resolving existing publish assets", async () => {
    const { storage } = makeStorage();
    let appCssStoragePath = "teams/team/projects/project/files/assets/app/stale.css";
    const calls: QueryCall[] = [];
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params, via: "pool" });
        if (sql.includes("FROM agent_sessions")) {
          return { rows: [{ cwd_path: "/workspace/task" }] };
        }
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          const requested = new Set((params[2] as string[]) ?? []);
          return {
            rows: requested.has("assets/app.css")
              ? [
                  {
                    name: "assets/app.css",
                    mime_type: "text/css",
                    storage_path: appCssStoragePath,
                    size_bytes: 15,
                    source_run_id: null,
                    metadata: { artifactPhase: "ui_design" },
                  },
                ]
              : [],
          };
        }
        return { rows: [] };
      }),
    };
    const syncWorkspace = mock(async () => {
      appCssStoragePath = "teams/team/projects/project/files/assets/app/fresh.css";
      return {
        projectId: "project",
        synced: 1,
        syncedPaths: ["index.html"],
        confirmedPaths: ["index.html"],
        deletedPaths: [],
        skipped: {},
      };
    });

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
        storage_path: "teams/team/projects/project/files/file/v1.html",
      },
      storage,
      { syncWorkspace: syncWorkspace as never },
    );

    expect(syncWorkspace).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        taskId: "task",
        sessionId: "session",
        cwdPath: "/workspace/task",
        autoPublishSites: false,
      }),
    );
    expect(assets[0]?.sourceStoragePath).toBe("teams/team/projects/project/files/assets/app/fresh.css");
    expect(calls.filter((call) => call.sql.includes("name = ANY($3::text[])"))).toHaveLength(1);
  });

  test("a project on its Drive resolves publish assets from the Files mirror, never the stale host copy", async () => {
    const projectId = "11111111-2222-4333-8444-555555555555";
    configureDriveWriteThrough({
      access: {} as ProjectDriveAccess,
      isProjectOnDrive: async (id) => id === projectId,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => undefined,
      proxyOrigin: "https://worker.somic.test",
    });
    const { storage } = makeStorage();
    const pool = {
      query: mock(async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) return { rows: [{ cwd_path: `/artifacts/projects/${projectId}` }] };
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          return {
            rows: [
              {
                name: "assets/app.css",
                mime_type: "text/css",
                storage_path: "teams/team/projects/project/files/assets/app/mirrored.css",
                size_bytes: 15,
                source_run_id: null,
                metadata: { source_path: "assets/app.css" },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const syncWorkspace = mock(async () => {
      throw new Error("a Drive project must not sync its stale host copy into Files");
    });

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      projectId,
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
        storage_path: "teams/team/projects/project/files/file/v1.html",
      },
      storage,
      { syncWorkspace: syncWorkspace as never },
    );

    expect(syncWorkspace).not.toHaveBeenCalled();
    expect(assets[0]?.sourceStoragePath).toBe("teams/team/projects/project/files/assets/app/mirrored.css");
  });

  test("publishes available assets and warns when referenced project-file assets are missing", async () => {
    const { pool } = makePool(0, false);
    const { storage } = makeStorage();
    const warnings: unknown[] = [];

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html" },
        storage_path: "teams/team/projects/project/files/file/v1.html",
      },
      storage,
      { onWarning: (warning) => warnings.push(warning) },
    );

    expect(assets).toEqual([]);
    expect(warnings).toEqual([
      expect.objectContaining({ code: "MISSING_SITE_ASSETS", missing_assets: ["assets/app.css"] }),
    ]);
  });

  test("keeps resolved CSS and warns when its url() dependency is missing", async () => {
    const { pool } = makePool(0, true, "previous-publish", "previous-publish", false);
    const { storage } = makeStorage();
    const warnings: unknown[] = [];

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html" },
        storage_path: "teams/team/projects/project/files/file/v1.html",
      },
      storage,
      { onWarning: (warning) => warnings.push(warning) },
    );

    expect(assets.map((asset) => asset.path)).toEqual(["/assets/app.css"]);
    expect(warnings).toEqual([
      expect.objectContaining({ code: "MISSING_SITE_ASSETS", missing_assets: ["images/bg.png"] }),
    ]);
  });

  test("fails when a resolved asset cannot be read from storage", async () => {
    const { pool } = makePool();
    const { storage } = makeStorage();
    storage.getStream = mock(async (key) => {
      if (key.endsWith("/assets/app/v1.css")) throw new Error("storage unavailable");
      return new Response('<link rel="stylesheet" href="assets/app.css">').body as ReadableStream;
    });

    await expect(
      listStorageBackedPublishAssets(
        pool as never,
        "project",
        { id: "file", metadata: { source_path: "index.html" }, storage_path: "page.html" },
        storage,
      ),
    ).rejects.toThrow("storage unavailable");
  });

  test("publishes assets from dot-prefixed framework output directories", async () => {
    const { pool } = makePool(
      0,
      false,
      "previous-publish",
      "previous-publish",
      false,
      null,
      undefined,
      new Map(),
      0,
      undefined,
      [],
      [
        {
          name: ".next/static/x.js",
          mime_type: "text/javascript",
          storage_path: "framework/x.js",
          metadata: { source_path: ".next/static/x.js" },
        },
      ],
    );
    const { storage, stored } = makeStorage();
    stored.set("teams/team/projects/project/files/file/v1.html", '<script src=".next/static/x.js"></script>');

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        metadata: { source_path: "index.html" },
        storage_path: "teams/team/projects/project/files/file/v1.html",
      },
      storage,
    );

    expect(assets.map((asset) => asset.path)).toEqual(["/.next/static/x.js"]);
  });

  test("activates the available snapshot and returns missing-asset warnings", async () => {
    const { pool, calls } = makePool(0, false);
    const { storage } = makeStorage();

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result).toMatchObject({
      status: "published",
      warnings: [{ code: "MISSING_SITE_ASSETS", missing_assets: ["assets/app.css"] }],
    });
    expect(calls.some((call) => call.sql.includes("UPDATE sites") && call.sql.includes("active_publish_id"))).toBe(
      true,
    );
  });

  test("does not auto-publish when a custom domain exists", async () => {
    const { pool, calls } = makePool(1);
    const { storage, copies } = makeStorage();

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("skipped_custom_domain");
    expect(copies).toHaveLength(0);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publishes"))).toBe(false);
    expect(markedSiteChanged(calls)).toBe(true);
  });

  test("does not publish when a custom domain attaches during materialization before the final site lock", async () => {
    const { pool, calls } = makePool(
      0,
      true,
      "previous-publish",
      "previous-publish",
      true,
      null,
      undefined,
      undefined,
      1,
    );
    const { storage } = makeStorage();

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result.status).toBe("skipped_custom_domain");
    expect(calls.some((call) => call.sql.includes("FOR UPDATE") && call.sql.includes("has_custom_domain"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("custom domain became active"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publish_pages"))).toBe(false);
    expect(calls.some((call) => call.sql.includes("SET active_publish_id = $1"))).toBe(false);
    expect(markedSiteChanged(calls)).toBe(true);
  });

  test("does not let an older auto-publish overwrite a newer active publish", async () => {
    const { pool, calls } = makePool(0, true, "newer-publish", "previous-publish");
    const { storage } = makeStorage();

    const result = await autoPublishStudioSite({
      pool: pool as never,
      teamId: "team",
      projectId: "project",
      siteId: "site",
      sourceFileId: "file",
      userId: "user",
      storage,
    });

    expect(result).toEqual({
      status: "superseded",
      publishId: expect.any(String),
      siteId: "site",
    });
    expect(result).not.toHaveProperty("url");
    expect(calls.some((call) => call.sql.includes("publish superseded by newer publish"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("INSERT INTO site_publish_pages"))).toBe(false);
    expect(calls.some((call) => call.sql.includes("SET active_publish_id = $1"))).toBe(false);
    expect(calls.some((call) => call.sql.includes("WHERE id = $1") && call.params[0] === "newer-publish")).toBe(false);
  });
});

describe("listStorageBackedPublishAssets — percent-encoded refs", () => {
  const PAGE_KEY = "teams/team/projects/project/files/file/v1.html";
  const IMG_KEY = "teams/team/projects/project/files/img/v1.jpg";
  // The agent wrote a file whose name contains spaces, and a page that
  // references it the way a browser needs to see it.
  const REAL_FILE_NAME = "Amp up-sleep mode-05.jpg";
  const HTML = `<html><body><img src="Amp%20up-sleep%20mode-05.jpg"></body></html>`;

  function makeEncodedRefStorage(
    html = HTML,
    extraStored: ReadonlyArray<readonly [string, string]> = [],
  ): StorageDriver {
    const stored = new Map<string, string>([[PAGE_KEY, html], [IMG_KEY, "jpegbytes"], ...extraStored]);
    return {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async (key: string) => {
        const body = stored.get(key);
        return body == null ? null : { size: body.length, etag: "etag", contentType: "image/jpeg" };
      }),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
  }

  function makeEncodedRefPool(
    requestedNames: string[],
    rows: ReadonlyArray<Record<string, unknown>> = [
      {
        name: REAL_FILE_NAME,
        mime_type: "image/jpeg",
        storage_path: IMG_KEY,
        size_bytes: 9,
        source_run_id: null,
        metadata: {},
      },
    ],
  ) {
    return {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          const requested = (params[2] as string[]) ?? [];
          requestedNames.push(...requested);
          return {
            rows: rows.filter((row) => requested.includes(String(row.name))),
          };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
  }

  test("resolves a spaced filename referenced percent-encoded, and stores the decoded public path", async () => {
    const requestedNames: string[] = [];
    const assets = await listStorageBackedPublishAssets(
      makeEncodedRefPool(requestedNames) as never,
      "project",
      { id: "file", name: "index.html", metadata: { source_path: "index.html" }, storage_path: PAGE_KEY },
      makeEncodedRefStorage(),
      { refreshed: true },
    );

    // The DB is asked for the real file name, not the encoded URL spelling.
    expect(requestedNames).toEqual([REAL_FILE_NAME]);
    // handlePublicSite decodes the request path before matching
    // site_publish_assets.path, so the stored path must be decoded too.
    expect(assets.map((asset) => asset.path)).toEqual(["/Amp up-sleep mode-05.jpg"]);
    expect(assets[0]?.sourceStoragePath).toBe(IMG_KEY);
  });

  test("resolves a parenthesized filename reached through quoted CSS url()", async () => {
    const CSS_KEY = "teams/team/projects/project/files/styles/site/v1.css";
    const VIDEO_KEY = "teams/team/projects/project/files/media/video/v1.mp4";
    const VIDEO_NAME = "media/11630727-uhd 2560 1440 25fps (2).mp4";
    const requestedNames: string[] = [];
    const rows = [
      {
        name: "styles/site.css",
        mime_type: "text/css",
        storage_path: CSS_KEY,
        size_bytes: 64,
        source_run_id: null,
        metadata: { source_path: "styles/site.css" },
      },
      {
        name: VIDEO_NAME,
        mime_type: "video/mp4",
        storage_path: VIDEO_KEY,
        size_bytes: 10,
        source_run_id: null,
        metadata: { source_path: VIDEO_NAME },
      },
    ];
    const storage = makeEncodedRefStorage(`<html><head><link rel="stylesheet" href="styles/site.css"></head></html>`, [
      [CSS_KEY, `body{background:url("../media/11630727-uhd%202560%201440%2025fps%20(2).mp4")}`],
      [VIDEO_KEY, "videobytes"],
    ]);

    const assets = await listStorageBackedPublishAssets(
      makeEncodedRefPool(requestedNames, rows) as never,
      "project",
      { id: "file", name: "index.html", metadata: { source_path: "index.html" }, storage_path: PAGE_KEY },
      storage,
      { refreshed: true },
    );

    expect(requestedNames).toEqual(["styles/site.css", VIDEO_NAME]);
    expect(assets.map((asset) => asset.path)).toEqual([`/${VIDEO_NAME}`, "/styles/site.css"]);
    expect(assets.find((asset) => asset.path === `/${VIDEO_NAME}`)?.sourceStoragePath).toBe(VIDEO_KEY);
  });

  test("materializes a root-absolute image ref from the site root", async () => {
    const requestedNames: string[] = [];
    const assets = await listStorageBackedPublishAssets(
      makeEncodedRefPool(requestedNames) as never,
      "project",
      { id: "file", name: "index.html", metadata: { source_path: "index.html" }, storage_path: PAGE_KEY },
      makeEncodedRefStorage(`<html><body><img src="/Amp%20up-sleep%20mode-05.jpg"></body></html>`),
      { refreshed: true },
    );

    expect(requestedNames).toEqual([REAL_FILE_NAME]);
    expect(assets.map((asset) => asset.path)).toEqual(["/Amp up-sleep mode-05.jpg"]);
    expect(assets[0]?.sourceStoragePath).toBe(IMG_KEY);
  });
});

describe("listStorageBackedPublishAssets — root-page refs containing '..'", () => {
  const PAGE_KEY = "teams/team/projects/project/files/file/v1.html";
  const IMG_KEY = "teams/team/projects/project/files/logo/v1.png";
  // A root-level page that walks down and back up. `resolveProjectAssetName`
  // skipped normalize() when the page sits at the project root, so the `..`
  // survived into the queried name (`images/../logo.png`) — a name no stored
  // `source_path` can ever equal, which reported a present asset as missing and
  // failed the whole publish.
  const HTML = `<html><body><img src="images/../logo.png"></body></html>`;
  const REAL_FILE_NAME = "logo.png";

  function makeStorageFor(html: string): StorageDriver {
    const stored = new Map<string, string>([
      [PAGE_KEY, html],
      [IMG_KEY, "pngbytes"],
    ]);
    return {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async (key: string) => {
        const body = stored.get(key);
        return body == null ? null : { size: body.length, etag: "etag", contentType: "image/png" };
      }),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
  }

  function makePoolFor(requestedNames: string[]) {
    return {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path") && sql.includes("name = ANY($3::text[])")) {
          const requested = (params[2] as string[]) ?? [];
          requestedNames.push(...requested);
          return {
            rows: requested.includes(REAL_FILE_NAME)
              ? [
                  {
                    name: REAL_FILE_NAME,
                    mime_type: "image/png",
                    storage_path: IMG_KEY,
                    size_bytes: 8,
                    source_run_id: null,
                    metadata: { source_path: REAL_FILE_NAME },
                  },
                ]
              : [],
          };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
  }

  test("normalizes the ref before lookup so the stored asset resolves", async () => {
    const requestedNames: string[] = [];
    const assets = await listStorageBackedPublishAssets(
      makePoolFor(requestedNames) as never,
      "project",
      { id: "file", name: "index.html", metadata: { source_path: "index.html" }, storage_path: PAGE_KEY },
      makeStorageFor(HTML),
      { refreshed: true },
    );

    // The DB is asked for the normalized project-root name, never the raw
    // `images/../logo.png` spelling that can match nothing.
    expect(requestedNames).toEqual([REAL_FILE_NAME]);
    expect(requestedNames).not.toContain("images/../logo.png");
    expect(assets.map((asset) => asset.path)).toEqual(["/logo.png"]);
    expect(assets[0]?.sourceStoragePath).toBe(IMG_KEY);
  });

  test("a nested page's '..' ref still normalizes the same way", async () => {
    const requestedNames: string[] = [];
    const assets = await listStorageBackedPublishAssets(
      makePoolFor(requestedNames) as never,
      "project",
      {
        id: "file",
        name: "slide-01.html",
        metadata: { source_path: "slides/slide-01.html" },
        storage_path: PAGE_KEY,
      },
      makeStorageFor(`<html><body><img src="../logo.png"></body></html>`),
      { refreshed: true },
    );

    expect(requestedNames).toEqual([REAL_FILE_NAME]);
    expect(assets[0]?.sourceStoragePath).toBe(IMG_KEY);
  });
});

describe("listStorageBackedPublishAssets — root-absolute refs from a homepage in a folder", () => {
  // A build writes `out/index.html` with `<script src="/assets/app.js">`; the
  // browser serves `out/` as the site root, so the file is `out/assets/app.js`.
  const PAGE_KEY = "teams/team/projects/project/files/page/v1.html";
  const homepage = {
    id: "page",
    name: "index.html",
    metadata: { source_path: "out/index.html" },
    storage_path: PAGE_KEY,
  };

  function assetRow(sourcePath: string, mime = "text/javascript") {
    return {
      name: sourcePath.split("/").pop(),
      mime_type: mime,
      storage_path: `key:${sourcePath}`,
      size_bytes: 1,
      source_run_id: null,
      metadata: { source_path: sourcePath },
    };
  }

  function poolWith(rows: ReturnType<typeof assetRow>[], requestedNames: string[] = []) {
    return {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          requestedNames.push(...requested);
          return { rows: rows.filter((row) => requested.includes(row.metadata.source_path)) };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
  }

  function storageWith(files: Record<string, string>): StorageDriver {
    const stored = new Map<string, string>(Object.entries(files));
    return {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async (key: string) =>
        stored.has(key) ? { size: 1, etag: "etag", contentType: "text/plain" } : null,
      ),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
  }

  const html = storageWith({ [PAGE_KEY]: '<script src="/assets/app.js"></script>' });

  test("finds the file in the homepage's folder", async () => {
    const requestedNames: string[] = [];
    const warnings: unknown[] = [];
    const assets = await listStorageBackedPublishAssets(
      poolWith([assetRow("out/assets/app.js")], requestedNames) as never,
      "project",
      homepage,
      html,
      { refreshed: true, siteRootDir: "out", onWarning: (warning) => warnings.push(warning) },
    );

    expect(requestedNames).toEqual(["out/assets/app.js"]);
    expect(assets.map((asset) => [asset.path, asset.sourceStoragePath])).toEqual([
      ["/assets/app.js", "key:out/assets/app.js"],
    ]);
    expect(warnings).toEqual([]);
  });

  test("does not reach outside the site root for a same-named project-root file", async () => {
    const warnings: Array<{ missing_assets?: string[] }> = [];
    const assets = await listStorageBackedPublishAssets(
      poolWith([assetRow("assets/app.js")]) as never,
      "project",
      homepage,
      html,
      {
        refreshed: true,
        siteRootDir: "out",
        onWarning: (warning) => warnings.push(warning as { missing_assets?: string[] }),
      },
    );

    expect(assets).toEqual([]);
    expect(warnings.map((warning) => warning.missing_assets)).toEqual([["out/assets/app.js"]]);
  });

  test("a homepage at the project root still reads from the project root", async () => {
    const assets = await listStorageBackedPublishAssets(
      poolWith([assetRow("assets/app.js")]) as never,
      "project",
      { ...homepage, metadata: { source_path: "index.html" } },
      html,
      { refreshed: true, siteRootDir: "" },
    );

    expect(assets.map((asset) => asset.sourceStoragePath)).toEqual(["key:assets/app.js"]);
  });

  test("resolves a stylesheet's root-absolute url() the same way", async () => {
    const assets = await listStorageBackedPublishAssets(
      poolWith([assetRow("out/site.css", "text/css"), assetRow("out/img/bg.png", "image/png")]) as never,
      "project",
      homepage,
      storageWith({
        [PAGE_KEY]: '<link rel="stylesheet" href="/site.css">',
        "key:out/site.css": "body{background:url(/img/bg.png)}",
      }),
      { refreshed: true, siteRootDir: "out" },
    );

    expect(assets.map((asset) => [asset.path, asset.sourceStoragePath])).toEqual([
      ["/img/bg.png", "key:out/img/bg.png"],
      ["/site.css", "key:out/site.css"],
    ]);
  });
});

describe("listStorageBackedPublishAssetsForSources — the site root is the folder holding every page", () => {
  function source(id: string, sourcePath: string, publicPagePath: string) {
    return {
      id,
      project_id: "project",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: `page:${id}`,
      size_bytes: 1,
      source_run_id: null,
      metadata: { source_path: sourcePath },
      current_version_id: null,
      parent_folder_id: null,
      publicPagePath,
    };
  }

  async function listFor(sources: ReturnType<typeof source>[], html: Record<string, string>, projectFiles: string[]) {
    const requested: string[] = [];
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(html[key] ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const names = (params[2] as string[]) ?? [];
          requested.push(...names);
          return {
            rows: projectFiles
              .filter((path) => names.includes(path))
              .map((path) => ({
                name: path.split("/").pop(),
                source_path: path,
                mime_type: "text/css",
                storage_path: `key:${path}`,
                size_bytes: 1,
                source_run_id: null,
                metadata: { source_path: path },
              })),
          };
        }
        return { rows: [] };
      }),
    };
    const assets = await listStorageBackedPublishAssetsForSources(pool as never, "project", sources, storage, {
      prevalidatedSourceById: new Map(sources.map((row) => [row.id, row])),
    });
    return { requested, assets: assets.map((asset) => [asset.path, asset.sourceStoragePath]) };
  }

  test("a slide homepage plus a project-root page keeps reading /… refs from the project root", async () => {
    const { assets } = await listFor(
      [source("slide", "deck/slides/slide-01/index.html", "/"), source("case", "index.html", "/case-study")],
      {
        "page:slide": '<link rel="stylesheet" href="../../deck-tokens.css">',
        "page:case": '<link rel="stylesheet" href="/assets/case.css">',
      },
      ["deck/deck-tokens.css", "assets/case.css", "deck/slides/slide-01/assets/case.css"],
    );

    expect(assets).toEqual([
      ["/assets/case.css", "key:assets/case.css"],
      ["/deck-tokens.css", "key:deck/deck-tokens.css"],
    ]);
  });

  test("two folder pages with same-named assets each publish under their own folder address", async () => {
    // Production shape: `promo-a/index.html` at `/promo-a`, `promo-b/index.html`
    // at `/promo-b`, both loading `assets/fonts/Inter.ttf` from their own folder.
    const { assets } = await listFor(
      [
        source("home", "index.html", "/"),
        source("a", "promo-a/index.html", "/promo-a"),
        source("b", "promo-b/index.html", "/promo-b"),
        source("story", "promo-a/storyboard.html", "/promo-a/storyboard"),
      ],
      {
        "page:home": '<img src="assets/fonts/Inter.ttf">',
        "page:a": '<link rel="preload" href="assets/fonts/Inter.ttf">',
        "page:b": '<link rel="preload" href="assets/fonts/Inter.ttf">',
        "page:story": '<link rel="preload" href="assets/fonts/Inter.ttf">',
      },
      ["assets/fonts/Inter.ttf", "promo-a/assets/fonts/Inter.ttf", "promo-b/assets/fonts/Inter.ttf"],
    );

    expect(assets).toEqual([
      ["/assets/fonts/Inter.ttf", "key:assets/fonts/Inter.ttf"],
      ["/promo-a/assets/fonts/Inter.ttf", "key:promo-a/assets/fonts/Inter.ttf"],
      ["/promo-b/assets/fonts/Inter.ttf", "key:promo-b/assets/fonts/Inter.ttf"],
    ]);
  });

  test("two different files a browser would load from one address still refuse to publish", async () => {
    // `/deck/02` does not mirror `deck/slides/slide-02/`: its `../../images/x.png`
    // escapes to `/images/x.png`, which the homepage serves from `images/`.
    const publish = listFor(
      [source("home", "index.html", "/"), source("slide", "deck/slides/slide-02/index.html", "/deck/02")],
      { "page:home": '<img src="images/x.png">', "page:slide": '<img src="../../images/x.png">' },
      ["images/x.png", "deck/images/x.png"],
    );

    await expect(publish).rejects.toThrow("ambiguous_assets");
  });

  test("a build whose every page is in out/ reads /… refs from out/ on every page", async () => {
    const { assets } = await listFor(
      [source("home", "out/index.html", "/"), source("about", "out/about/index.html", "/about")],
      {
        "page:home": '<script src="/assets/app.js"></script>',
        "page:about": '<link rel="stylesheet" href="/assets/about.css">',
      },
      ["out/assets/app.js", "out/assets/about.css", "assets/app.js", "assets/about.css"],
    );

    expect(assets).toEqual([
      ["/assets/about.css", "key:out/assets/about.css"],
      ["/assets/app.js", "key:out/assets/app.js"],
    ]);
  });
});

describe("listStorageBackedPublishAssetsForSources", () => {
  test("reads a prevalidated legacy snapshot without refreshing or resolving its tombstoned UUID again", async () => {
    const snapshot = {
      id: "snapshot-root",
      project_id: "project",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: "snapshot-root.html",
      size_bytes: 42,
      source_run_id: null,
      metadata: { source_path: "index.html" },
      current_version_id: null,
      parent_folder_id: null,
    };
    const stored = new Map([
      ["snapshot-root.html", '<img src="/assets/hero.png">'],
      ["hero.png", "png"],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT cwd_path") || sql.includes("id = ANY($2::uuid[])")) {
          throw new Error("a prevalidated immutable snapshot must not be refreshed or resolved again");
        }
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          expect(params[2]).toEqual(["assets/hero.png"]);
          return {
            rows: [
              {
                name: "hero.png",
                source_path: "assets/hero.png",
                mime_type: "image/png",
                storage_path: "hero.png",
                size_bytes: 3,
                source_run_id: null,
                metadata: { source_path: "assets/hero.png" },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const syncWorkspace = mock(async () => {
      throw new Error("a tombstoned snapshot has no workspace path to refresh");
    });

    const assets = await listStorageBackedPublishAssetsForSources(
      pool as never,
      "project",
      [{ ...snapshot, publicPagePath: "/" }],
      storage,
      {
        syncWorkspace: syncWorkspace as never,
        prevalidatedSourceById: new Map([[snapshot.id, snapshot]]),
      },
    );

    expect(syncWorkspace).not.toHaveBeenCalled();
    expect(assets.map((asset) => asset.path)).toEqual(["/assets/hero.png"]);
  });

  test("uses a runtime-projected page graph without resyncing the stale host workspace", async () => {
    const { pool } = makePool();
    const { storage } = makeStorage();
    const syncWorkspace = mock(async () => {
      throw new Error("host workspace must not be synced after runtime projection");
    });

    const assets = await listStorageBackedPublishAssetsForSources(
      pool as never,
      "project",
      [
        {
          id: "file",
          name: "index.html",
          metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
          storage_path: "teams/team/projects/project/files/file/v1.html",
        },
      ],
      storage,
      { syncWorkspace: syncWorkspace as never, workspaceFilesProjected: true },
    );

    expect(syncWorkspace).not.toHaveBeenCalled();
    expect(assets.map((asset) => asset.path)).toEqual(["/assets/app.css", "/images/bg.png"]);
  });

  test("reads refreshed root and configured-page HTML storage keys after the shared sync", async () => {
    const ROOT_OLD_KEY = "teams/team/projects/project/files/root/old.html";
    const ROOT_NEW_KEY = "teams/team/projects/project/files/root/new.html";
    const SLIDE_OLD_KEY = "teams/team/projects/project/files/slide/old.html";
    const SLIDE_NEW_KEY = "teams/team/projects/project/files/slide/new.html";
    const stored = new Map<string, string>([
      [ROOT_OLD_KEY, '<img src="/assets/stale-root.png">'],
      [ROOT_NEW_KEY, '<img src="/assets/fresh-root.png">'],
      [SLIDE_OLD_KEY, '<img src="../../media/stale-slide.svg">'],
      [SLIDE_NEW_KEY, '<img src="../../media/fresh-slide.svg">'],
      ["fresh-root.png", "png"],
      ["fresh-slide.svg", "svg"],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
    let refreshed = false;
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT cwd_path")) return { rows: [{ cwd_path: "/workspace/task" }] };
        if (sql.includes("SELECT id, project_id, kind, name") && sql.includes("id = ANY($2::uuid[])")) {
          expect(params[0]).toBe("project");
          expect(params[1]).toEqual(["root-file", "slide-file"]);
          return {
            rows: [
              {
                id: "slide-file",
                kind: "generated_artifact",
                name: "index.html",
                mime_type: "text/html",
                storage_path: refreshed ? SLIDE_NEW_KEY : SLIDE_OLD_KEY,
                size_bytes: 42,
                source_run_id: null,
                metadata: { source_path: "slides/slide-003/index.html", task_id: "task", session_id: "session" },
              },
              {
                id: "root-file",
                kind: "generated_artifact",
                name: "index.html",
                mime_type: "text/html",
                storage_path: refreshed ? ROOT_NEW_KEY : ROOT_OLD_KEY,
                size_bytes: 42,
                source_run_id: null,
                metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
              },
            ].map((row) => ({
              project_id: "project",
              current_version_id: null,
              parent_folder_id: null,
              deleted_at: null,
              upload_status: "active",
              ...row,
            })),
          };
        }
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          return {
            rows: requested.flatMap((name) => {
              if (name === "assets/fresh-root.png") {
                return [
                  {
                    name,
                    mime_type: "image/png",
                    storage_path: "fresh-root.png",
                    size_bytes: 3,
                    source_run_id: null,
                    metadata: { source_path: name },
                  },
                ];
              }
              if (name === "media/fresh-slide.svg") {
                return [
                  {
                    name,
                    mime_type: "image/svg+xml",
                    storage_path: "fresh-slide.svg",
                    size_bytes: 3,
                    source_run_id: null,
                    metadata: { source_path: name },
                  },
                ];
              }
              return [];
            }),
          };
        }
        return { rows: [] };
      }),
    };
    const syncWorkspace = mock(async () => {
      refreshed = true;
      return {
        projectId: "project",
        synced: 2,
        syncedPaths: ["index.html", "slides/slide-003/index.html"],
        confirmedPaths: ["index.html", "slides/slide-003/index.html"],
        deletedPaths: [],
        skipped: {},
      };
    });

    const assets = await listStorageBackedPublishAssetsForSources(
      pool as never,
      "project",
      [
        {
          id: "root-file",
          name: "index.html",
          metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
          storage_path: ROOT_OLD_KEY,
        },
        {
          id: "slide-file",
          name: "index.html",
          metadata: { source_path: "slides/slide-003/index.html", task_id: "task", session_id: "session" },
          storage_path: SLIDE_OLD_KEY,
        },
      ],
      storage,
      { syncWorkspace: syncWorkspace as never },
    );

    expect(syncWorkspace).toHaveBeenCalledTimes(1);
    expect(assets.map((asset) => asset.path)).toEqual(["/assets/fresh-root.png", "/media/fresh-slide.svg"]);
  });

  test("collects root and configured-page assets with one shared freshness sync", async () => {
    const ROOT_KEY = "teams/team/projects/project/files/root/v1.html";
    const SLIDE_KEY = "teams/team/projects/project/files/slide/v1.html";
    const HERO_KEY = "teams/team/projects/project/files/hero/v1.png";
    const GENERATED_HERO_KEY = "teams/team/projects/project/files/generated-hero/v1.svg";
    const CSS_KEY = "teams/team/projects/project/files/deck/v1.css";
    const GRID_KEY = "teams/team/projects/project/files/grid/v1.svg";
    const stored = new Map<string, string>([
      [ROOT_KEY, '<img src="/assets/hero.png">'],
      [
        SLIDE_KEY,
        '<img src="../../media/generated-hero.svg"><link rel="stylesheet" href="../../slides/shared/deck.css">',
      ],
      [HERO_KEY, "png"],
      [GENERATED_HERO_KEY, "svg"],
      [CSS_KEY, '.grid { background-image: url("../../media/reference-grid.svg"); }'],
      [GRID_KEY, "svg"],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
    const rowsByPath = new Map([
      [
        "assets/hero.png",
        {
          name: "hero.png",
          source_path: "assets/hero.png",
          mime_type: "image/png",
          storage_path: HERO_KEY,
          size_bytes: 3,
          source_run_id: null,
          metadata: { source_path: "assets/hero.png" },
        },
      ],
      [
        "media/generated-hero.svg",
        {
          name: "generated-hero.svg",
          source_path: "media/generated-hero.svg",
          mime_type: "image/svg+xml",
          storage_path: GENERATED_HERO_KEY,
          size_bytes: 3,
          source_run_id: null,
          metadata: { source_path: "media/generated-hero.svg" },
        },
      ],
      [
        "slides/shared/deck.css",
        {
          name: "deck.css",
          source_path: "slides/shared/deck.css",
          mime_type: "text/css",
          storage_path: CSS_KEY,
          size_bytes: 66,
          source_run_id: null,
          metadata: { source_path: "slides/shared/deck.css" },
        },
      ],
      [
        "media/reference-grid.svg",
        {
          name: "reference-grid.svg",
          source_path: "media/reference-grid.svg",
          mime_type: "image/svg+xml",
          storage_path: GRID_KEY,
          size_bytes: 3,
          source_run_id: null,
          metadata: { source_path: "media/reference-grid.svg" },
        },
      ],
    ]);
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT cwd_path")) return { rows: [{ cwd_path: "/workspace/task" }] };
        if (sql.includes("SELECT id, project_id, kind, name") && sql.includes("id = ANY($2::uuid[])")) {
          const sources = new Map([
            [
              "root-file",
              {
                id: "root-file",
                kind: "generated_artifact",
                name: "index.html",
                mime_type: "text/html",
                storage_path: ROOT_KEY,
                size_bytes: 42,
                source_run_id: null,
                metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
              },
            ],
            [
              "slide-file",
              {
                id: "slide-file",
                kind: "generated_artifact",
                name: "index.html",
                mime_type: "text/html",
                storage_path: SLIDE_KEY,
                size_bytes: 42,
                source_run_id: null,
                metadata: {
                  source_path: "slides/slide-003/index.html",
                  task_id: "task",
                  session_id: "session",
                },
              },
            ],
          ]);
          return {
            rows: ((params[1] as string[]) ?? []).flatMap((id) => {
              const row = sources.get(id);
              return row
                ? [
                    {
                      project_id: "project",
                      current_version_id: null,
                      parent_folder_id: null,
                      deleted_at: null,
                      upload_status: "active",
                      ...row,
                    },
                  ]
                : [];
            }),
          };
        }
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          return { rows: ((params[2] as string[]) ?? []).flatMap((name) => rowsByPath.get(name) ?? []) };
        }
        return { rows: [] };
      }),
    };
    const syncWorkspace = mock(async () => ({
      projectId: "project",
      synced: 0,
      syncedPaths: [],
      confirmedPaths: [],
      deletedPaths: [],
      skipped: {},
    }));

    const assets = await listStorageBackedPublishAssetsForSources(
      pool as never,
      "project",
      [
        {
          id: "root-file",
          name: "index.html",
          metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
          storage_path: ROOT_KEY,
        },
        {
          id: "slide-file",
          name: "index.html",
          metadata: {
            source_path: "slides/slide-003/index.html",
            task_id: "task",
            session_id: "session",
          },
          storage_path: SLIDE_KEY,
        },
        // Configured root pages commonly repeat the site's root source.
        {
          id: "root-file",
          name: "index.html",
          metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
          storage_path: ROOT_KEY,
        },
      ],
      storage,
      { syncWorkspace: syncWorkspace as never },
    );

    expect(syncWorkspace).toHaveBeenCalledTimes(1);
    expect(assets.map((asset) => asset.path)).toEqual([
      "/assets/hero.png",
      "/media/generated-hero.svg",
      "/media/reference-grid.svg",
      "/slides/shared/deck.css",
    ]);
  });

  test("two pages whose refs reach different files at one public path are refused naming both files", async () => {
    const stored = new Map([
      ["root.html", '<img src="media/hero.svg">'],
      ["slide.html", '<img src="media/hero.svg">'],
    ]);
    const storage = {
      kind: "local",
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
    } as unknown as StorageDriver;
    const source = (id: string, storagePath: string, sourcePath: string) => ({
      id,
      project_id: "project",
      kind: "generated_artifact",
      name: "index.html",
      mime_type: "text/html",
      storage_path: storagePath,
      size_bytes: 42,
      source_run_id: null,
      metadata: { source_path: sourcePath },
      current_version_id: null,
      parent_folder_id: null,
      deleted_at: null,
      upload_status: "active",
    });
    const asset = (sourcePath: string, storagePath: string) => ({
      name: "hero.svg",
      source_path: sourcePath,
      mime_type: "image/svg+xml",
      storage_path: storagePath,
      size_bytes: 3,
      source_run_id: null,
      metadata: { source_path: sourcePath },
    });
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT id, project_id, kind, name") && sql.includes("id = ANY($2::uuid[])")) {
          return {
            rows: [
              source("root-file", "root.html", "index.html"),
              source("slide-file", "slide.html", "deck/index.html"),
            ],
          };
        }
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          if (requested.includes("media/hero.svg")) return { rows: [asset("media/hero.svg", "hero-root.svg")] };
          if (requested.includes("deck/media/hero.svg")) {
            return { rows: [asset("deck/media/hero.svg", "hero-deck.svg")] };
          }
        }
        return { rows: [] };
      }),
    };

    await expect(
      listStorageBackedPublishAssetsForSources(
        pool as never,
        "project",
        [
          { id: "root-file", name: "index.html", metadata: { source_path: "index.html" }, storage_path: "root.html" },
          {
            id: "slide-file",
            name: "index.html",
            metadata: { source_path: "deck/index.html" },
            storage_path: "slide.html",
            publicPagePath: "/",
          },
        ],
        storage,
      ),
    ).rejects.toThrow("/media/hero.svg is claimed by media/hero.svg and deck/media/hero.svg.");
  });

  test("fails closed when page-relative refs map one public path to different storage", async () => {
    const stored = new Map<string, string>([
      ["root.html", '<img src="/media/hero.svg">'],
      ["slide.html", '<img src="../../../media/hero.svg">'],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT id, project_id, kind, name") && sql.includes("id = ANY($2::uuid[])")) {
          return {
            rows: [
              {
                id: "root-file",
                kind: "generated_artifact",
                name: "index.html",
                mime_type: "text/html",
                storage_path: "root.html",
                size_bytes: 42,
                source_run_id: null,
                metadata: { source_path: "index.html" },
              },
              {
                id: "slide-file",
                kind: "generated_artifact",
                name: "index.html",
                mime_type: "text/html",
                storage_path: "slide.html",
                size_bytes: 42,
                source_run_id: null,
                metadata: { source_path: "deck/slides/slide-003/index.html" },
              },
            ].map((row) => ({
              project_id: "project",
              current_version_id: null,
              parent_folder_id: null,
              deleted_at: null,
              upload_status: "active",
              ...row,
            })),
          };
        }
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          if (requested.includes("media/hero.svg")) {
            const sourceId = params[1];
            return {
              rows: [
                {
                  name: "hero.svg",
                  source_path: "media/hero.svg",
                  mime_type: "image/svg+xml",
                  storage_path: sourceId === "root-file" ? "hero-root.svg" : "hero-slide.svg",
                  size_bytes: 3,
                  source_run_id: null,
                  metadata: { source_path: "media/hero.svg" },
                },
              ],
            };
          }
        }
        return { rows: [] };
      }),
    };

    await expect(
      listStorageBackedPublishAssetsForSources(
        pool as never,
        "project",
        [
          { id: "root-file", name: "index.html", metadata: { source_path: "index.html" }, storage_path: "root.html" },
          {
            id: "slide-file",
            name: "index.html",
            metadata: { source_path: "deck/slides/slide-003/index.html" },
            storage_path: "slide.html",
          },
        ],
        storage,
      ),
    ).rejects.toMatchObject({
      code: "AMBIGUOUS_SITE_ASSETS",
      ambiguous_assets: ["/media/hero.svg"],
    });
  });
});

describe("listStorageBackedPublishAssets — private chat-attachment refs", () => {
  const PAGE_KEY = "teams/team/projects/project/files/file/v1.html";
  const ATTACHMENT_KEY = "teams/team/projects/project/files/attachment/v1.webm";
  // Production 2026-08-27: the user attached video-bg.webm in
  // chat, the agent referenced that attachment's own path from the page, and the
  // publish reported it missing. The row is alive and active with a matching
  // source_path — only `kind` excludes it, so no repair can ever resolve it.
  const ATTACHMENT_NAME = "video-bg.webm";
  const HTML = `<html><body><video src="video-bg.webm"></video></body></html>`;

  function makeStorageWithPage(): StorageDriver {
    const stored = new Map<string, string>([
      [PAGE_KEY, HTML],
      [ATTACHMENT_KEY, "webmbytes"],
    ]);
    return {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;
  }

  function makeAttachmentPool() {
    return {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT cwd_path")) {
          return { rows: [{ cwd_path: "/workspace/task" }] };
        }
        if (sql.includes("SELECT name, mime_type, storage_path") && (params[2] as string[]).includes(ATTACHMENT_NAME)) {
          return {
            rows: [
              {
                name: ATTACHMENT_NAME,
                mime_type: "video/webm",
                storage_path: ATTACHMENT_KEY,
                size_bytes: 9,
                source_run_id: null,
                metadata: { source_path: ATTACHMENT_NAME },
              },
            ],
          };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
  }

  test("publishes a directly referenced chat attachment after one freshness sync", async () => {
    const syncWorkspace = mock(async () => ({
      projectId: "project",
      synced: 1,
      syncedPaths: ["index.html"],
      confirmedPaths: ["index.html"],
      deletedPaths: [],
      skipped: {},
    }));

    const assets = await listStorageBackedPublishAssets(
      makeAttachmentPool() as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
        storage_path: PAGE_KEY,
      },
      makeStorageWithPage(),
      { syncWorkspace: syncWorkspace as never },
    );

    expect(assets.map((asset) => asset.path)).toEqual([`/${ATTACHMENT_NAME}`]);
    expect(syncWorkspace).toHaveBeenCalledTimes(1);
  });

  test("publishes an attachment reached through a stylesheet after one freshness sync", async () => {
    // The private ref is not in the HTML at all: the page links a stylesheet and
    // the CSS is what points at the attachment. CSS refs only enter the queue
    // after that stylesheet resolves, so classifying the direct HTML refs once up
    // front missed this entirely — generic "missing", repair fired, no typed
    // banner. The prompt contract promises HTML *or* CSS.
    const CSS_KEY = "teams/team/projects/project/files/css/v1.css";
    const stored = new Map<string, string>([
      [PAGE_KEY, `<html><head><link rel="stylesheet" href="styles.css"></head></html>`],
      [CSS_KEY, `.hero { background: url("video-bg.webm"); }`],
      [ATTACHMENT_KEY, "webmbytes"],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;

    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT cwd_path")) return { rows: [{ cwd_path: "/workspace/task" }] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          return {
            rows: [
              ...(requested.includes("styles.css")
                ? [{ name: "styles.css", mime_type: "text/css", storage_path: CSS_KEY, metadata: {} }]
                : []),
              ...(requested.includes(ATTACHMENT_NAME)
                ? [{ name: ATTACHMENT_NAME, mime_type: "video/webm", storage_path: ATTACHMENT_KEY, metadata: {} }]
                : []),
            ],
          };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
    // Reports "synced", so resolution repeats once against refreshed rows.
    const syncWorkspace = mock(async () => ({
      projectId: "project",
      synced: 1,
      syncedPaths: ["index.html"],
      confirmedPaths: ["index.html"],
      deletedPaths: [],
      skipped: {},
    }));

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        // task_id/session_id are what make the sync actually reachable — without
        // them it returns false before touching syncWorkspace and the spy proves
        // nothing. That gap made an earlier version of this test pass against the
        // unfixed code.
        metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
        storage_path: PAGE_KEY,
      },
      storage,
      // Deliberately NO `refreshed`: passing it would pre-disable the very sync
      // whose count this test pins.
      { syncWorkspace: syncWorkspace as never },
    );

    expect(assets.map((asset) => asset.path).sort()).toEqual(["/styles.css", `/${ATTACHMENT_NAME}`].sort());
    expect(syncWorkspace).toHaveBeenCalledTimes(1);
  });

  test("a refresh that replaces the private ref lets the publish through", async () => {
    // The mirror case. The stale CSS pointed at the attachment; the refresh
    // brings in CSS that points at an output-owned copy. Classifying before the
    // refresh would block this publish on evidence that is no longer true.
    const CSS_KEY = "teams/team/projects/project/files/css/v1.css";
    const COPY_KEY = "teams/team/projects/project/files/copy/v1.webm";
    let cssBody = `.hero { background: url("video-bg.webm"); }`;
    const stored = new Map<string, string>([
      [PAGE_KEY, `<html><head><link rel="stylesheet" href="styles.css"></head></html>`],
      [COPY_KEY, "webmbytes"],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(
        async (key: string) => new Response(key === CSS_KEY ? cssBody : (stored.get(key) ?? "")).body as ReadableStream,
      ),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;

    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT cwd_path")) return { rows: [{ cwd_path: "/workspace/task" }] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          const rows = [];
          if (requested.includes("styles.css")) {
            rows.push({
              name: "styles.css",
              mime_type: "text/css",
              storage_path: CSS_KEY,
              size_bytes: 42,
              source_run_id: null,
              metadata: { source_path: "styles.css" },
            });
          }
          if (requested.includes("assets/video-bg.webm")) {
            rows.push({
              name: "assets/video-bg.webm",
              mime_type: "video/webm",
              storage_path: COPY_KEY,
              size_bytes: 9,
              source_run_id: null,
              metadata: { source_path: "assets/video-bg.webm" },
            });
          }
          return { rows };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
    const syncWorkspace = mock(async () => {
      cssBody = `.hero { background: url("/assets/video-bg.webm"); }`;
      return {
        projectId: "project",
        synced: 1,
        syncedPaths: ["styles.css"],
        confirmedPaths: ["styles.css"],
        deletedPaths: [],
        skipped: {},
      };
    });

    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
        storage_path: PAGE_KEY,
      },
      storage,
      { syncWorkspace: syncWorkspace as never },
    );

    expect(syncWorkspace).toHaveBeenCalledTimes(1);
    expect(assets.map((asset) => asset.path).sort()).toEqual(["/assets/video-bg.webm", "/styles.css"]);
  });

  test("the refresh runs once and cannot re-run on the transitive wave", async () => {
    // Regression guard for the shape this went through: the freshness pass used
    // to double as failure recovery, so a second sync was reachable from the
    // lower missing-assets branch when the first reported no change. One sync,
    // ever — even when the graph resolves across several waves and something is
    // genuinely absent at the end.
    const CSS_KEY = "teams/team/projects/project/files/css/v1.css";
    const stored = new Map<string, string>([
      [PAGE_KEY, `<html><head><link rel="stylesheet" href="styles.css"></head></html>`],
      [CSS_KEY, `.hero { background: url("gone.png"); }`],
    ]);
    const storage = {
      kind: "local",
      put: mock(async () => ({ etag: "etag" })),
      copy: mock(async () => {}),
      head: mock(async () => null),
      getStream: mock(async (key: string) => new Response(stored.get(key) ?? "").body as ReadableStream),
      delete: mock(async () => {}),
    } as unknown as StorageDriver;

    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("purpose = $3")) return { rows: [] };
        if (sql.includes("SELECT cwd_path")) return { rows: [{ cwd_path: "/workspace/task" }] };
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          const requested = (params[2] as string[]) ?? [];
          return {
            rows: requested.includes("styles.css")
              ? [
                  {
                    name: "styles.css",
                    mime_type: "text/css",
                    storage_path: CSS_KEY,
                    size_bytes: 42,
                    source_run_id: null,
                    metadata: { source_path: "styles.css" },
                  },
                ]
              : [],
          };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
    // Reports "nothing changed", the case that used to leave a second repair
    // reachable further down.
    const syncWorkspace = mock(async () => ({
      projectId: "project",
      synced: 0,
      syncedPaths: [],
      confirmedPaths: [],
      deletedPaths: [],
      skipped: {},
    }));

    const warnings: unknown[] = [];
    const assets = await listStorageBackedPublishAssets(
      pool as never,
      "project",
      {
        id: "file",
        name: "index.html",
        metadata: { source_path: "index.html", task_id: "task", session_id: "session" },
        storage_path: PAGE_KEY,
      },
      storage,
      { syncWorkspace: syncWorkspace as never, onWarning: (warning) => warnings.push(warning) },
    );

    expect(assets.map((asset) => asset.path)).toEqual(["/styles.css"]);
    expect(warnings).toEqual([expect.objectContaining({ code: "MISSING_SITE_ASSETS", missing_assets: ["gone.png"] })]);
    expect(syncWorkspace).toHaveBeenCalledTimes(1);
  });

  test("matches the resolved path, so a same-named file in another folder is untouched", async () => {
    const requestedNames: string[] = [];
    const pool = {
      query: mock(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT name, mime_type, storage_path")) {
          requestedNames.push(...((params[2] as string[]) ?? []));
          // The attachment lives at the project root; this page sits in pages/,
          // so the resolved name is pages/video-bg.webm and must not match.
          return { rows: [] };
        }
        return { rows: [] };
      }),
      connect: mock(async () => ({ query: mock(async () => ({ rows: [] })), release: mock(() => {}) })),
    };
    const syncWorkspace = mock(async () => false);

    await listStorageBackedPublishAssets(
      pool as never,
      "project",
      { id: "file", name: "page.html", metadata: { source_path: "pages/page.html" }, storage_path: PAGE_KEY },
      makeStorageWithPage(),
      { refreshed: true, syncWorkspace: syncWorkspace as never },
    ).catch(() => {});

    expect(requestedNames).toEqual(["pages/video-bg.webm"]);
  });
});
