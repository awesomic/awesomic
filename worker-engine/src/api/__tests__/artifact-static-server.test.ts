import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { link, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer as createSocketServer, type Server as SocketServer } from "node:net";
import { join, relative, resolve } from "node:path";
import JSZip from "jszip";
import { LEGACY_PROVIDER_STATE_ROOT } from "@/agent/providers/provider-state-paths.ts";
import { galleryPreviewTokenKey, issueGalleryPreviewToken } from "@/api/lib/gallery-preview-token.ts";
import { ARCHIVE_MAX_FILES, ARCHIVE_MAX_TOTAL_BYTES } from "@/api/routes/files-archive.ts";
import { createServer } from "@/api/server.ts";
import { galleryFrozenContentDir, loadGalleryPublishConfig } from "@/gallery-publish/config.ts";
import { RUNNER_FILESYSTEM_TURNS_DIRECTORY } from "@/runtime/runner-filesystem-policy.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";

const RUN_ID = "00000000-0000-4000-8000-000000000123";
const ARTIFACT_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
const RUN_DIR = join(ARTIFACT_ROOT, RUN_ID);
const GALLERY_ITEM_ID = "00000000-0000-4000-8000-000000000456";
const PUBLISH_ID = "00000000-0000-4000-8000-000000000789";
const DIGEST = "d".repeat(64);
const PREVIEW_DIR = galleryFrozenContentDir(loadGalleryPublishConfig().publishRoot, GALLERY_ITEM_ID, DIGEST);

describe("artifact static server hardening", () => {
  beforeAll(async () => {
    await mkdir(join(RUN_DIR, "ui_design"), { recursive: true });
    await writeFile(join(RUN_DIR, "ui_design", "index.html"), "<!doctype html><title>Artifact</title>");
    await mkdir(PREVIEW_DIR, { recursive: true });
    await writeFile(join(PREVIEW_DIR, "index.html"), "<!doctype html><title>Preview</title>");
  });

  afterAll(async () => {
    await rm(RUN_DIR, { recursive: true, force: true });
    await rm(join(loadGalleryPublishConfig().publishRoot, GALLERY_ITEM_ID), { recursive: true, force: true });
  });

  test("serves artifact documents with nosniff and sandbox CSP", async () => {
    const server = createServer({
      pool: artifactPool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);

    try {
      const res = await server.server.fetch(
        // A viewer of the run reads it; the request's address decides nothing.
        asAdmin(`http://localhost/artifacts/${RUN_ID}/ui_design/${ARTIFACT_PATHS.INDEX_HTML}`),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
      expect(res.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
      expect(await res.text()).toContain("Artifact");
      // Only a Trends preview is readable cross-origin; a run's file is not.
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    } finally {
      server.stop();
    }
  });

  test("an owner/admin preview link is served sandboxed, uncached, unindexed and readable by its opaque-origin frame", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    const token = issueGalleryPreviewToken(galleryPreviewTokenKey(), {
      itemId: GALLERY_ITEM_ID,
      publishId: PUBLISH_ID,
      userId: "00000000-0000-4000-8000-000000000abc",
      exp: Math.floor(Date.now() / 1000) + 600,
    });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/gallery-preview/${token}/index.html`, {
          headers: { "Sec-Fetch-Dest": "iframe" },
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Preview");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
      expect(res.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");

      // The same frozen copy by its storage path is not served to a browser at all.
      const direct = await server.server.fetch(
        new Request(`http://test/artifacts/gallery/${GALLERY_ITEM_ID}/bundles/${DIGEST}/content/index.html`),
      );
      expect(direct.status).toBe(404);
      expect(direct.headers.get("Access-Control-Allow-Origin")).toBeNull();
    } finally {
      server.stop();
    }
  });
});

describe("artifact static server on a legacy task-mode chat's tree", () => {
  // A legacy task-mode chat works in `artifacts/<taskId>`, the folder this route serves under the task id.
  const TASK_ID = "00000000-0000-4000-8000-000000000321";
  const TASK_DIR = join(ARTIFACT_ROOT, TASK_ID);
  const TURN_SESSION = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  const STATE_FILES = [
    `${LEGACY_PROVIDER_STATE_ROOT}/opencode/xdg/data/opencode/auth.json`,
    `${LEGACY_PROVIDER_STATE_ROOT}/claude/.credentials.json`,
    `${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`,
    // A turn's temporary root a sandbox pull carried into the task tree.
    `${RUNNER_FILESYSTEM_TURNS_DIRECTORY}/${TURN_SESSION}/.somic-thin-mcp-${TURN_SESSION}.json`,
  ];

  beforeAll(async () => {
    for (const path of STATE_FILES) {
      await mkdir(join(TASK_DIR, path, ".."), { recursive: true });
      await writeFile(join(TASK_DIR, path), "private-state");
    }
    // An archive-eligible folder inside the state root, and aliases that only reach it canonically.
    await writeFile(join(TASK_DIR, LEGACY_PROVIDER_STATE_ROOT, "index.html"), "<!doctype html>");
    await mkdir(join(TASK_DIR, "site"), { recursive: true });
    await writeFile(join(TASK_DIR, "site", "index.html"), "<!doctype html><title>Site</title>");
    await symlink(LEGACY_PROVIDER_STATE_ROOT, join(TASK_DIR, ".Somic-Provider-State"));
    await symlink(LEGACY_PROVIDER_STATE_ROOT, join(TASK_DIR, "public"));
    await symlink(`../${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`, join(TASK_DIR, "site", "auth.png"));
    // Archive members: one ordinary file, provider state nested at any depth, and a hard link to the state.
    await mkdir(join(TASK_DIR, "site", "assets"), { recursive: true });
    await writeFile(join(TASK_DIR, "site", "assets", "app.js"), "console.log('site')");
    await mkdir(join(TASK_DIR, "site", LEGACY_PROVIDER_STATE_ROOT, "codex"), { recursive: true });
    await writeFile(join(TASK_DIR, "site", LEGACY_PROVIDER_STATE_ROOT, "codex", "auth.json"), "private-state");
    await mkdir(join(TASK_DIR, "site", RUNNER_FILESYSTEM_TURNS_DIRECTORY, TURN_SESSION), { recursive: true });
    await writeFile(
      join(TASK_DIR, "site", RUNNER_FILESYSTEM_TURNS_DIRECTORY, TURN_SESSION, "mcp.json"),
      "private-state",
    );
    await mkdir(join(TASK_DIR, "site", "nested", ".claude"), { recursive: true });
    await writeFile(join(TASK_DIR, "site", "nested", ".claude", ".credentials.json"), "private-state");
    await link(join(TASK_DIR, LEGACY_PROVIDER_STATE_ROOT, "codex", "auth.json"), join(TASK_DIR, "site", "hard.txt"));
    // A link to the root itself, beside a root page, as an archive folder.
    await writeFile(join(TASK_DIR, "index.html"), "<!doctype html><title>Root</title>");
    await symlink(".", join(TASK_DIR, "all"));
    await mkdir(join(TASK_DIR, ".context", "chat"), { recursive: true });
    await writeFile(join(TASK_DIR, ".context", "chat", "notes.md"), "private-state");
  });

  afterAll(async () => {
    await rm(TASK_DIR, { recursive: true, force: true });
  });

  test("refuses the chat's provider state, directly and through every alias, and still serves its files", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    try {
      const fetchArtifact = (path: string) => server.server.fetch(asAdmin(`http://localhost/artifacts/${path}`));
      const refused = [
        ...STATE_FILES,
        ".Somic-Provider-State/codex/auth.json",
        "public/claude/.credentials.json",
        "site/auth.png",
        `%2e${LEGACY_PROVIDER_STATE_ROOT.slice(1)}/codex/auth.json`,
        `site/%2e%2e/${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`,
        ".context/chat/notes.md",
        "site/hard.txt",
        `${LEGACY_PROVIDER_STATE_ROOT}/archive.zip`,
        "public/archive.zip",
        "all/archive.zip",
      ];
      const answers: Array<{ path: string; status: number; leaked: boolean }> = [];
      for (const path of refused) {
        const res = await fetchArtifact(`${TASK_ID}/${path}`);
        const body = Buffer.from(await res.arrayBuffer()).toString("latin1");
        answers.push({ path, status: res.status, leaked: body.includes("private-state") });
      }
      expect(answers).toEqual(refused.map((path) => ({ path, status: 403, leaked: false })));
      const site = await fetchArtifact(`${TASK_ID}/site/index.html`);
      expect(site.status).toBe(200);
      expect(site.headers.get("Accept-Ranges")).toBe("bytes");
      expect(await site.text()).toContain("Site");
      const part = await server.server.fetch(
        asAdmin(`http://localhost/artifacts/${TASK_ID}/site/index.html`, { headers: { Range: "bytes=0-8" } }),
      );
      expect(part.status).toBe(206);
      expect(part.headers.get("Accept-Ranges")).toBe("bytes");
      expect(part.headers.get("Content-Range")).toBe(`bytes 0-8/${"<!doctype html><title>Site</title>".length}`);
      expect(await part.text()).toBe("<!doctype");
    } finally {
      server.stop();
    }
  });

  test("an archive holds the folder's own files and never its provider state, links or hard links", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    try {
      const res = await server.server.fetch(asAdmin(`http://localhost/artifacts/${TASK_ID}/site/archive.zip`));
      expect(res.status).toBe(200);
      const zip = await JSZip.loadAsync(await res.arrayBuffer());
      const files = Object.values(zip.files).filter((entry) => !entry.dir);
      expect(files.map((entry) => entry.name).sort()).toEqual(["assets/app.js", "index.html"]);
      for (const entry of files) expect(await entry.async("string")).not.toContain("private-state");
    } finally {
      server.stop();
    }
  });

  test("an archive over the project Files archive's caps is refused before a byte is read", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    const many = join(TASK_DIR, "many");
    const big = join(TASK_DIR, "big");
    try {
      await mkdir(many, { recursive: true });
      for (let i = 0; i < ARCHIVE_MAX_FILES; i += 1) await writeFile(join(many, `page-${i}.html`), "<p>");
      await writeFile(join(many, "index.html"), "<!doctype html>");
      await mkdir(big, { recursive: true });
      await writeFile(join(big, "index.html"), "<!doctype html>");
      // Sparse: its size is over the cap without the disk or a read paying for it.
      await writeFile(join(big, "video.mp4"), "");
      await truncate(join(big, "video.mp4"), ARCHIVE_MAX_TOTAL_BYTES);

      const answers = [];
      for (const folder of ["many", "big"]) {
        const res = await server.server.fetch(asAdmin(`http://localhost/artifacts/${TASK_ID}/${folder}/archive.zip`));
        answers.push({ folder, status: res.status, body: await res.json() });
      }
      expect(answers).toEqual([
        {
          folder: "many",
          status: 413,
          body: expect.objectContaining({
            code: "ARCHIVE_TOO_LARGE",
            message: `This selection has more than ${ARCHIVE_MAX_FILES} files. The download limit is ${ARCHIVE_MAX_FILES} files — pick fewer folders.`,
          }),
        },
        {
          folder: "big",
          status: 413,
          body: expect.objectContaining({ code: "ARCHIVE_TOO_LARGE", message: expect.stringContaining("250 MB") }),
        },
      ]);
    } finally {
      await rm(many, { recursive: true, force: true });
      await rm(big, { recursive: true, force: true });
      server.stop();
    }
  });

  test("an archive counts every entry against the file cap: a folder of empty folders is refused, not walked", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    const hollow = join(TASK_DIR, "hollow");
    try {
      await mkdir(hollow, { recursive: true });
      await writeFile(join(hollow, "index.html"), "<!doctype html>");
      for (let i = 0; i < ARCHIVE_MAX_FILES; i += 1) await mkdir(join(hollow, `empty-${i}`));
      const res = await server.server.fetch(asAdmin(`http://localhost/artifacts/${TASK_ID}/hollow/archive.zip`));
      expect({ status: res.status, body: await res.json() }).toEqual({
        status: 413,
        body: expect.objectContaining({
          code: "ARCHIVE_TOO_LARGE",
          message: `This selection has more than ${ARCHIVE_MAX_FILES} files. The download limit is ${ARCHIVE_MAX_FILES} files — pick fewer folders.`,
        }),
      });
    } finally {
      await rm(hollow, { recursive: true, force: true });
      server.stop();
    }
  });

  test("an archive leaves out a socket and names with a backslash, and still zips the rest", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    const odd = join(TASK_DIR, "odd");
    await mkdir(odd, { recursive: true });
    // The worker's cwd keeps the socket's path under the platform's socket path limit.
    const socket = await listenOnSocket(relative(process.cwd(), join(odd, "agent.sock")));
    try {
      await writeFile(join(odd, "index.html"), "<!doctype html>");
      await writeFile(join(odd, "page.html"), "<p>page</p>");
      for (const name of ["a\\b", "x\\", "a\\..\\b", "..\\..\\escape.html"]) {
        await writeFile(join(odd, name), "backslash name");
      }
      const res = await server.server.fetch(asAdmin(`http://localhost/artifacts/${TASK_ID}/odd/archive.zip`));
      expect(res.status).toBe(200);
      const zip = await JSZip.loadAsync(await res.arrayBuffer());
      expect(Object.keys(zip.files).sort()).toEqual(["index.html", "page.html"]);
      expect(await zip.file("page.html")?.async("string")).toBe("<p>page</p>");
    } finally {
      await new Promise((done) => socket.close(done));
      await rm(odd, { recursive: true, force: true });
      server.stop();
    }
  });

  test("an archive streams media stored and pages deflated, byte for byte", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    const media = join(TASK_DIR, "media");
    const image = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 256));
    try {
      await mkdir(join(media, "img"), { recursive: true });
      await writeFile(join(media, "index.html"), "<!doctype html>".repeat(200));
      await writeFile(join(media, "img", "photo.png"), image);
      const res = await server.server.fetch(asAdmin(`http://localhost/artifacts/${TASK_ID}/media/archive.zip`));
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/zip");
      const zip = await JSZip.loadAsync(await res.arrayBuffer());
      expect(await zip.file("index.html")?.async("string")).toBe("<!doctype html>".repeat(200));
      expect(Buffer.from((await zip.file("img/photo.png")?.async("uint8array")) ?? [])).toEqual(image);
      const method = (name: string) =>
        (zip.file(name) as unknown as { _data: { compression: { magic: string } } })._data.compression.magic;
      expect({ page: method("index.html"), image: method("img/photo.png") }).toEqual({
        page: "\x08\x00",
        image: "\x00\x00",
      });
    } finally {
      await rm(media, { recursive: true, force: true });
      server.stop();
    }
  });

  test("serves the bytes it validated even when the name becomes a link before the body is read", async () => {
    const server = createServer({ pool: artifactPool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
    const page = join(TASK_DIR, "site", "swap.html");
    try {
      await writeFile(page, "validated");
      const res = await server.server.fetch(asAdmin(`http://localhost/artifacts/${TASK_ID}/site/swap.html`));
      expect(res.status).toBe(200);
      await rm(page);
      await symlink(`../${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`, page);
      expect(await res.text()).toBe("validated");
    } finally {
      await rm(page, { force: true });
      server.stop();
    }
  });
});

/** An admin session: the one caller allowed into every artifact root these tests serve. */
function asAdmin(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer admin-token");
  return new Request(url, { ...init, headers });
}

function artifactPool() {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("SELECT created_by, team_id")) {
        // Every root the admin reads below is an existing task.
        return { rows: [{ created_by: null, team_id: null, project_id: null, id: values[0] }], rowCount: 1 };
      }
      if (sql.includes("FROM sessions s")) {
        return {
          rows: [
            {
              user_id: "00000000-0000-4000-8000-0000000000ad",
              email: "admin@example.test",
              name: "Admin",
              user_role: "admin",
              team_id: null,
              team_name: null,
              team_role: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM gallery_publishes") && values[0] === PUBLISH_ID && values[1] === GALLERY_ITEM_ID) {
        return { rows: [{ manifest_hash: DIGEST }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function listenOnSocket(path: string): Promise<SocketServer> {
  return new Promise((done, fail) => {
    const socket = createSocketServer();
    socket.once("error", fail);
    socket.listen(path, () => done(socket));
  });
}
