/**
 * A folder publish with `somic.site.json`, published and served through a real
 * Postgres: the folder index answers its slashless address, a missing path gets
 * the site's own 404 page with status 404, an app route gets the SPA fallback,
 * an invalid file never replaces the live site, and a folder without the file
 * keeps today's behaviour.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import { handlePublicSite } from "@/api/routes/sites-helpers.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { autoPublishStudioSite } from "../site-auto-publish.ts";
import { SITE_CONFIG_INVALID_CODE } from "../site-config.ts";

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

describe.skipIf(!DB_AVAILABLE)("somic.site.json publishes and shapes how the site answers", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID(), site: randomUUID(), folder: "" };
  const label = `site-config-${ids.site.slice(0, 8)}`;
  const host = `${label}.${VERCEL_APP_BASE_DOMAIN}`;
  const objects = new Map<string, string>();
  const storage = memoryStorage(objects);
  const configFileId = randomUUID();
  const configStoragePath = `teams/${ids.team}/projects/${ids.project}/files/${configFileId}/v1`;

  async function addFile(name: string, folderId: string, body: string, mime: string, id = randomUUID()) {
    const storagePath = `teams/${ids.team}/projects/${ids.project}/files/${id}/v1`;
    objects.set(storagePath, body);
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status, metadata)
       VALUES ($1, $2, $3, 'generated_artifact', $4, $5, $6, $7, 'active', '{}'::jsonb)`,
      [id, ids.project, folderId, name, mime, storagePath, body.length],
    );
  }

  async function writeConfig(body: string) {
    objects.set(configStoragePath, body);
    await pool.query(`UPDATE project_files SET size_bytes = $2 WHERE id = $1`, [configFileId, body.length]);
  }

  function publish() {
    return autoPublishStudioSite({
      pool,
      teamId: ids.team,
      projectId: ids.project,
      siteId: ids.site,
      userId: ids.user,
      storage,
    });
  }

  async function serve(path: string, method = "GET"): Promise<Response> {
    const response = await handlePublicSite(
      pool as never,
      new Request(`https://${host}${path}`, { method, headers: { host } }),
      storage,
    );
    if (!response) throw new Error(`expected a response for ${path}`);
    return response;
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'site config', $2)`, [ids.team, label]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'S', $3)`, [
      ids.user,
      `${label}@test.local`,
      ids.team,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Site config', $3, 'active', $4, FALSE)`,
      [ids.project, ids.team, label, ids.user],
    );
    const dist = randomUUID();
    const about = randomUUID();
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, NULL, 'dist')`,
      [dist, ids.project],
    );
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, $3, 'about')`,
      [about, ids.project, dist],
    );
    await addFile("index.html", dist, "<h1>home</h1>", "text/html");
    await addFile("404.html", dist, "<h1>lost</h1>", "text/html");
    await addFile("index.html", about, "<h1>about</h1>", "text/html");
    const errors = randomUUID();
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, $3, 'errors')`,
      [errors, ids.project, dist],
    );
    await addFile("index.html", errors, "<h1>errors folder</h1>", "text/html");
    await addFile("somic.site.json", dist, "{}", "application/json", configFileId);
    // Anonymous requests below, so this platform site opts out of the members-only default.
    await pool.query(
      `INSERT INTO sites (id, project_id, name, slug, status, created_by, homepage_path, publish_root, platform_access)
       VALUES ($1, $2, 'Site config', $3, 'published', $4, '/', 'dist', 'public')`,
      [ids.site, ids.project, label, ids.user],
    );
    await pool.query(
      `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
       VALUES ($1, $2, 'free_subdomain', 'active', TRUE)`,
      [ids.site, host],
    );
  });

  test("a configured folder answers /about directly, its own 404 page, and the SPA fallback", async () => {
    await writeConfig(
      JSON.stringify({ not_found_page: "/404.html", spa_fallback: "/index.html", folder_index: "serve" }),
    );
    const result = await publish();
    expect(result.status).toBe("published");
    const stored = await pool.query<{ site_config: unknown }>(
      `SELECT sp.site_config FROM sites s JOIN site_publishes sp ON sp.id = s.active_publish_id WHERE s.id = $1`,
      [ids.site],
    );
    expect(stored.rows[0]?.site_config).toEqual({
      not_found_page: "/404.html",
      spa_fallback: "/index.html",
      folder_index: "serve",
    });

    const slashless = await serve("/about");
    expect(slashless.status).toBe(200);
    expect(await slashless.text()).toBe("<h1>about</h1>");
    expect(await (await serve("/about/")).text()).toBe("<h1>about</h1>");

    const missingFile = await serve("/missing.png");
    expect(missingFile.status).toBe(404);
    expect(missingFile.headers.get("Content-Type")).toContain("text/html");
    expect(await missingFile.text()).toBe("<h1>lost</h1>");
    const head = await serve("/missing.png", "HEAD");
    expect(head.status).toBe(404);
    expect(await head.text()).toBe("");

    const appRoute = await serve("/dashboard/settings");
    expect(appRoute.status).toBe(200);
    expect(await appRoute.text()).toBe("<h1>home</h1>");

    // The config file configures the site; it is not one of its public files.
    expect(await (await serve("/somic.site.json")).text()).toBe("<h1>lost</h1>");
  });

  test("an invalid config fails the publish and the live site keeps serving", async () => {
    await writeConfig(JSON.stringify({ not_found_page: "/gone.html" }));
    const failure = await publish().catch((error: unknown) => error);
    expect((failure as { code?: string }).code).toBe(SITE_CONFIG_INVALID_CODE);
    expect((await serve("/about")).status).toBe(200);
    expect(await (await serve("/nope.png")).text()).toBe("<h1>lost</h1>");
  });

  test("a 404 page kept as a folder's index.html is served too", async () => {
    // A nested `errors/index.html` publishes as the folder page `/errors`, not as a plain file.
    await writeConfig(JSON.stringify({ not_found_page: "/errors/index.html" }));
    expect((await publish()).status).toBe("published");
    const missing = await serve("/nope.png");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("<h1>errors folder</h1>");
  });

  test("without a config file the folder keeps today's redirect and plain 404", async () => {
    await pool.query(`UPDATE project_files SET deleted_at = NOW() WHERE id = $1`, [configFileId]);
    expect((await publish()).status).toBe("published");
    const slashless = await serve("/about");
    expect(slashless.status).toBe(308);
    expect(slashless.headers.get("Location")).toBe("/about/");
    const missing = await serve("/missing.png");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("Not found");
    expect((await serve("/dashboard")).status).toBe(404);
  });
});
