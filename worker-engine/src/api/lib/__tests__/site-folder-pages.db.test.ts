/**
 * Two folder pages of one site, each with its own `assets/fonts/Inter.ttf`,
 * published and served through a real Postgres.
 *
 * Production shape (Athlora): `promo-a/index.html` registered at `/promo-a` and
 * `promo-b/index.html` at `/promo-b`. Both pages resolved `assets/…` against
 * the site root, so their two different font files claimed one address and
 * every publish of the site — turn end included — failed as ambiguous.
 * A site that also kept `/promo-a/index.html` as a page record of the same
 * file must publish too, once, as the folder page.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import { handlePublicSite } from "@/api/routes/sites-helpers.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { autoPublishStudioSite } from "../site-auto-publish.ts";

const DB_AVAILABLE = await isDbReachable();

function memoryStorage(objects: Map<string, string>): StorageDriver {
  return {
    kind: "local",
    put: async (key: string, body: unknown) => {
      objects.set(key, typeof body === "string" ? body : await new Response(body as BodyInit).text());
      return { etag: "e" };
    },
    copy: async (src: string, dst: string) => {
      objects.set(dst, objects.get(src) ?? "");
    },
    head: async (key: string) => (objects.has(key) ? { size: (objects.get(key) ?? "").length } : null),
    getStream: async (key: string) => new Response(objects.get(key) ?? "").body as ReadableStream,
    delete: async (key: string) => {
      objects.delete(key);
    },
  } as unknown as StorageDriver;
}

type SeedFile = { id: string; path: string; body: string };

/** One team, user, and project with `files` stored at their folder paths, and a public site on `host`. */
async function seedSite(args: {
  pool: PgPool;
  ids: { team: string; user: string; project: string; site: string };
  label: string;
  host: string;
  objects: Map<string, string>;
  files: readonly SeedFile[];
  rootFileId: string;
  publishRoot?: string;
}): Promise<void> {
  const { pool, ids, label } = args;
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'folder pages', $2)`, [ids.team, label]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'F', $3)`, [
    ids.user,
    `${label}@test.local`,
    ids.team,
  ]);
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, status, created_by, workspace_model_enabled)
     VALUES ($1, $2, 'Folder pages', $3, 'active', $4, FALSE)`,
    [ids.project, ids.team, label, ids.user],
  );
  const folderIds = new Map<string, string>();
  async function folderFor(dir: string): Promise<string | null> {
    if (dir === "") return null;
    const known = folderIds.get(dir);
    if (known) return known;
    const parent = await folderFor(dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");
    const id = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, $3, $4)`, [
      id,
      ids.project,
      parent,
      dir.split("/").pop(),
    ]);
    folderIds.set(dir, id);
    return id;
  }
  for (const file of args.files) {
    const parentFolderId = await folderFor(
      file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "",
    );
    const storagePath = `teams/${ids.team}/projects/${ids.project}/files/${file.id}/v1`;
    args.objects.set(storagePath, file.body);
    const html = file.path.endsWith(".html");
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status, metadata)
       VALUES ($1, $2, $8, 'generated_artifact', $3, $4, $5, $6, 'active', jsonb_build_object('source_path', $7::text))`,
      [
        file.id,
        ids.project,
        file.path.split("/").pop(),
        html ? "text/html" : "font/ttf",
        storagePath,
        file.body.length,
        file.path,
        parentFolderId,
      ],
    );
  }
  // Anonymous requests below test page addressing, so this platform site opts out of the
  // members-only default (sites.platform_access) instead of signing a visitor in.
  await pool.query(
    `INSERT INTO sites (id, project_id, name, slug, status, created_by, root_file_id, homepage_path, platform_access, publish_root)
     VALUES ($1, $2, 'Folder pages', $3, 'published', $4, $5, '/', 'public', $6)`,
    [ids.site, ids.project, label, ids.user, args.rootFileId, args.publishRoot ?? null],
  );
  await pool.query(
    `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
     VALUES ($1, $2, 'free_subdomain', 'active', TRUE)`,
    [ids.site, args.host],
  );
}

async function servePublicSite(pool: PgPool, storage: StorageDriver, host: string, path: string): Promise<Response> {
  const response = await handlePublicSite(
    pool as never,
    new Request(`https://${host}${path}`, { headers: { host } }),
    storage,
  );
  if (!response) throw new Error(`expected a response for ${path}`);
  return response;
}

describe.skipIf(!DB_AVAILABLE)("folder pages publish and serve under their own address", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID(), site: randomUUID() };
  const label = `folder-pages-${ids.site.slice(0, 8)}`;
  const host = `${label}.${VERCEL_APP_BASE_DOMAIN}`;
  const objects = new Map<string, string>();
  const storage = memoryStorage(objects);
  const files = {
    home: { id: randomUUID(), path: "index.html", body: '<img src="assets/fonts/Inter.ttf">' },
    a: { id: randomUUID(), path: "promo-a/index.html", body: '<link rel="preload" href="assets/fonts/Inter.ttf">' },
    b: { id: randomUUID(), path: "promo-b/index.html", body: '<link rel="preload" href="assets/fonts/Inter.ttf">' },
    rootFont: { id: randomUUID(), path: "assets/fonts/Inter.ttf", body: "font-root" },
    fontA: { id: randomUUID(), path: "promo-a/assets/fonts/Inter.ttf", body: "font-a" },
    fontB: { id: randomUUID(), path: "promo-b/assets/fonts/Inter.ttf", body: "font-b" },
  };

  beforeAll(async () => {
    pool = await getTestPool();
    await seedSite({ pool, ids, label, host, objects, files: Object.values(files), rootFileId: files.home.id });
    for (const [index, [slug, path, file]] of (
      [
        ["index", "/", files.home],
        ["promo-a", "/promo-a", files.a],
        ["promo-b", "/promo-b", files.b],
      ] as const
    ).entries()) {
      await pool.query(
        `INSERT INTO site_pages (site_id, slug, path, title, status, sort_order, metadata)
         VALUES ($1, $2, $3, $2, 'ready', $4, jsonb_build_object('source_file_id', $5::text))`,
        [ids.site, slug, path, index, file.id],
      );
    }
  });

  const serve = (path: string) => servePublicSite(pool, storage, host, path);

  test("the site publishes, and each folder page loads its own font from its own address", async () => {
    const result = await autoPublishStudioSite({
      pool,
      teamId: ids.team,
      projectId: ids.project,
      siteId: ids.site,
      sourceFileId: files.home.id,
      userId: ids.user,
      storage,
    });
    expect(result.status).toBe("published");

    const slashless = await serve("/promo-a");
    expect(slashless.status).toBe(308);
    expect(slashless.headers.get("Location")).toBe("/promo-a/");

    const page = await serve("/promo-a/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('href="assets/fonts/Inter.ttf?v=');

    expect(await (await serve("/promo-a/assets/fonts/Inter.ttf")).text()).toBe("font-a");
    expect(await (await serve("/promo-b/assets/fonts/Inter.ttf")).text()).toBe("font-b");
    expect(await (await serve("/assets/fonts/Inter.ttf")).text()).toBe("font-root");
    expect((await serve("/")).status).toBe(200);
  });

  test("a folder page also registered at its own index.html publishes once and keeps serving", async () => {
    // Production shape (21 Oct 2026): `/about` and `/about/index.html`, one file, two page records.
    // There the duplicate's slug is `about-index.html`; `index` here also collides with the homepage's slug.
    await pool.query(
      `INSERT INTO site_pages (site_id, slug, path, title, status, sort_order, metadata)
       VALUES ($1, 'index', '/promo-a/index.html', 'index', 'ready', 3, jsonb_build_object('source_file_id', $2::text))`,
      [ids.site, files.a.id],
    );
    const result = await autoPublishStudioSite({
      pool,
      teamId: ids.team,
      projectId: ids.project,
      siteId: ids.site,
      sourceFileId: files.home.id,
      userId: ids.user,
      storage,
    });
    expect(result.status).toBe("published");

    const pages = await pool.query<{ path: string; status: string }>(
      `SELECT path, status FROM site_pages WHERE site_id = $1 AND path LIKE '/promo-a%' ORDER BY path`,
      [ids.site],
    );
    expect(pages.rows).toEqual([
      { path: "/promo-a", status: "ready" },
      { path: "/promo-a/index.html", status: "archived" },
    ]);
    expect(await (await serve("/promo-a/")).text()).toContain('href="assets/fonts/Inter.ttf?v=');
    expect(await (await serve("/promo-a/assets/fonts/Inter.ttf")).text()).toBe("font-a");
    expect(await (await serve("/")).text()).toContain('<img src="assets/fonts/Inter.ttf');
  });
});

/**
 * Production shape (21 Oct 2026, a 280-page site): the site publishes its `out`
 * build folder, and still carries page records registered in September at
 * `/blog/<post>/index.html`, each pointing at an older copy of that post. Since
 * folder pages are stored at `/x/index.html`, the build's `/blog/<post>` page
 * and the old record claimed one address and every publish failed as
 * ambiguous, one post at a time. Before that, visitors at `/blog/<post>/` got
 * the build's page; they must keep getting it.
 */
describe.skipIf(!DB_AVAILABLE)("a folder publish keeps its folder pages over older index.html page records", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("info");
  });
  afterEach(() => restoreLogLevel());

  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID(), site: randomUUID() };
  const label = `folder-root-${ids.site.slice(0, 8)}`;
  const host = `${label}.${VERCEL_APP_BASE_DOMAIN}`;
  const objects = new Map<string, string>();
  const storage = memoryStorage(objects);
  const files = {
    home: { id: randomUUID(), path: "out/index.html", body: "<h1>home</h1>" },
    post: { id: randomUUID(), path: "out/blog/post/index.html", body: "<h1>post from the build</h1>" },
    oldPost: { id: randomUUID(), path: "live-full/blog/post/index.html", body: "<h1>post from september</h1>" },
  };

  beforeAll(async () => {
    pool = await getTestPool();
    await seedSite({
      pool,
      ids,
      label,
      host,
      objects,
      files: Object.values(files),
      rootFileId: files.home.id,
      publishRoot: "out",
    });
    await pool.query(
      `INSERT INTO site_pages (site_id, slug, path, title, status, sort_order, metadata)
       VALUES ($1, 'blog-post-index.html', '/blog/post/index.html', 'index', 'ready', 1,
               jsonb_build_object('source_file_id', $2::text))`,
      [ids.site, files.oldPost.id],
    );
  });

  /** Publish the site and return the archive log lines that publish wrote. */
  async function publishCapturingArchiveLog() {
    const logLines: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      logLines.push(String(chunk));
      return true;
    });
    const result = await autoPublishStudioSite({
      pool,
      teamId: ids.team,
      projectId: ids.project,
      siteId: ids.site,
      userId: ids.user,
      storage,
    }).finally(() => stdout.mockRestore());
    const archiveLog = logLines
      .flatMap((line) => line.split("\n"))
      .filter((line) => line.includes("site publish archiving page records"))
      .map((line) => JSON.parse(line));
    return { result, archiveLog };
  }

  test("the build publishes and its post page answers the post's address", async () => {
    const { result, archiveLog } = await publishCapturingArchiveLog();
    expect(result.status).toBe("published");
    expect(archiveLog).toEqual([
      expect.objectContaining({
        siteId: ids.site,
        projectId: ids.project,
        count: 1,
        paths: ["/blog/post/index.html"],
      }),
    ]);

    const serve = (path: string) => servePublicSite(pool, storage, host, path);
    expect(await (await serve("/blog/post/")).text()).toContain("post from the build");
    expect(await (await serve("/blog/post/index.html")).text()).toContain("post from the build");
    expect(await (await serve("/")).text()).toContain("home");

    const records = await pool.query<{ path: string; status: string }>(
      `SELECT path, status FROM site_pages WHERE site_id = $1 AND path LIKE '/blog/post%' ORDER BY path`,
      [ids.site],
    );
    expect(records.rows).toEqual([
      { path: "/blog/post", status: "ready" },
      { path: "/blog/post/index.html", status: "archived" },
    ]);

    // The next publish archives nothing new, so it logs nothing and the old record stays archived.
    const next = await publishCapturingArchiveLog();
    expect(next.result.status).toBe("published");
    expect(next.archiveLog).toEqual([]);
    const after = await pool.query<{ status: string }>(
      `SELECT status FROM site_pages WHERE site_id = $1 AND path = '/blog/post/index.html'`,
      [ids.site],
    );
    expect(after.rows).toEqual([{ status: "archived" }]);
  });
});
