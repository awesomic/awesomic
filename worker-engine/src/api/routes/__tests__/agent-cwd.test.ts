/**
 * cwd API — list / read / write with path-sandbox tests.
 *
 * Covers:
 *   * 400 when session id is not a UUID.
 *   * 404 when session does not exist.
 *   * list returns sorted relative paths from listWorkspaceFiles.
 *   * read returns the file body with proper Content-Type.
 *   * read returns 404 for missing files.
 *   * write persists the body + creates intermediate dirs.
 *   * Path sandbox: rejects absolute paths, `..` escapes.
 *   * `parseAgentCwdPath` extracts sessionId + relPath correctly.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { publishTestChatContext } from "../../../agent/__tests__/chat-context-fixture.ts";
import { openFileForReadAt, writeFileInDirectoryAt } from "../../../agent/directory-fd.ts";
import { LEGACY_PROVIDER_STATE_ROOT } from "../../../agent/providers/provider-state-paths.ts";
import {
  type AgentSession,
  type AgentSessionStore,
  claimAgentSessionForTurn,
  createAgentSessionStore,
} from "../../../agent/session.ts";
import * as workspaceModule from "../../../agent/workspace.ts";
import { seedWorkspace } from "../../../agent/workspace.ts";
import {
  WORKSPACE_DURABLE_READ_PROVENANCE,
  WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY,
} from "../../../agent/workspace-sync.ts";
import type { AuthContext } from "../../../api/middleware/auth.ts";
import type { ProjectEventBus } from "../../../events/project-event-bus.ts";
import { runGalleryPreflight } from "../../../gallery-publish/preflight.ts";
import { createSessionGalleryPreflightSource } from "../../../gallery-publish/session-source.ts";
import { driveMirrorFileMetadata } from "../../../project-files/drive-mirror-files-store.ts";
import { configureDriveWriteThrough } from "../../../project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "../../../sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_INLINE_READ_MAX_BYTES } from "../../../sandbox/project-drive-access.ts";
import { ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "../../../shared/index.ts";
import type { Range, StorageDriver } from "../../../storage/driver.ts";
import { saveImage } from "../../../tools/imagegen/image-storage.ts";
import { prepareImageOutputStorage } from "../../../tools/imagegen/output-directory.ts";
import {
  createAgentCwdHandler,
  parseAgentCwdDownloadPath,
  parseAgentCwdPath,
  parseAgentFileSharePath,
  SESSION_FILE_EDIT_IN_PROGRESS,
  SESSION_FILE_PARTIAL_COMMIT,
  SESSION_FILE_SYNC_FAILED,
} from "../agent-cwd.ts";
import * as conditionalWrite from "../agent-cwd-conditional-write.ts";
import { AGENT_CWD_MISS_REASONS, type AgentCwdMissReason } from "../agent-cwd-miss-reason.ts";
import { fileContentHash, SESSION_FILE_CHANGED } from "../agent-cwd-write-precondition.ts";
import { ARTIFACT_SANDBOX_CSP, FETCH_DEST_HEADER, TOP_LEVEL_DOCUMENT_FETCH_DEST } from "../sandbox-csp.ts";

const DB_AVAILABLE = await isDbReachable();

/** A request as a browser sends it for `dest` (a top-level page visit by default). */
function pageVisit(dest: string = TOP_LEVEL_DOCUMENT_FETCH_DEST): Request {
  return new Request("http://test/x", { headers: { [FETCH_DEST_HEADER]: dest } });
}

/**
 * Assert a read rejects as a workspace-file miss carrying `reason`.
 *
 * Asserting only `NotFoundError` is what let all five miss states look alike to
 * the UI in the first place, so every miss test here names its state. `reason`
 * is read off the wire body, not the instance field, because the body is what
 * the client parses.
 */
async function expectMissReason(read: Promise<Response>, reason: AgentCwdMissReason): Promise<void> {
  let thrown: unknown;
  try {
    await read;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NotFoundError);
  const body = (thrown as NotFoundError & { toJSON: () => Record<string, unknown> }).toJSON();
  expect(body.statusCode).toBe(404);
  expect(body.reason).toBe(reason);
}

describe("parseAgentCwdPath", () => {
  test("matches /agent/sessions/:id/files (list)", () => {
    const m = parseAgentCwdPath("/agent/sessions/abc-123/files");
    expect(m?.sessionId).toBe("abc-123");
    expect(m?.relPath).toBeNull();
  });
  test("matches /agent/sessions/:id/files/<rel>", () => {
    const m = parseAgentCwdPath("/agent/sessions/abc-123/files/slides/slide-01/index.html");
    expect(m?.sessionId).toBe("abc-123");
    expect(m?.relPath).toBe("slides/slide-01/index.html");
  });
  test("decodes URL-encoded file path segments", () => {
    const m = parseAgentCwdPath("/agent/sessions/abc-123/files/AI%20Workshop/slides/slide-01/index.html");
    expect(m?.relPath).toBe("AI Workshop/slides/slide-01/index.html");
  });
  test("rejects malformed URL encoding", () => {
    expect(() => parseAgentCwdPath("/agent/sessions/abc-123/files/AI%2Workshop/index.html")).toThrow(ValidationError);
  });
  test("rejects non-matching paths", () => {
    expect(parseAgentCwdPath("/agent/message")).toBeNull();
    expect(parseAgentCwdPath("/agent/sessions/")).toBeNull();
  });
});

describe("parseAgentFileSharePath", () => {
  test("matches /agent/sessions/:id/file-shares/<rel>", () => {
    const m = parseAgentFileSharePath("/agent/sessions/abc-123/file-shares/slides/slide-01/index.html");
    expect(m?.sessionId).toBe("abc-123");
    expect(m?.relPath).toBe("slides/slide-01/index.html");
  });
  test("decodes URL-encoded share path segments", () => {
    const m = parseAgentFileSharePath("/agent/sessions/abc-123/file-shares/AI%20Workshop/index.html");
    expect(m?.relPath).toBe("AI Workshop/index.html");
  });
  test("rejects paths without a file target", () => {
    expect(parseAgentFileSharePath("/agent/sessions/abc-123/file-shares")).toBeNull();
  });
});

describe("parseAgentCwdDownloadPath", () => {
  test("matches /agent/sessions/:id/files/<rel>/download", () => {
    const m = parseAgentCwdDownloadPath("/agent/sessions/abc-123/files/deliverables/final%20bundle.zip/download");
    expect(m?.sessionId).toBe("abc-123");
    expect(m?.relPath).toBe("deliverables/final bundle.zip");
  });

  test("rejects paths without a file target", () => {
    expect(parseAgentCwdDownloadPath("/agent/sessions/abc-123/files/download")).toBeNull();
  });
});

describe("cwd handler path sandbox", () => {
  test("rejects symlinks that escape the session cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-symlink-"));
    try {
      const cwd = join(root, "cwd");
      const outside = join(root, "outside.txt");
      await mkdir(cwd, { recursive: true });
      await writeFile(outside, "secret", "utf-8");
      await symlink(outside, join(cwd, "link.txt"));

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, "link.txt", authCtx()),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "overwrite" }),
          session.id,
          "link.txt",
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ValidationError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public file sharing allows anonymous reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-share-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>public</h1>", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const res = await handler.read(new Request("http://test/x"), session.id, "index.html", anonymousCtx());
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<h1>public</h1>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("serves public SVG with sandbox CSP + nosniff so it can't script the app origin", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-svg-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), '<img src="logo.svg">', "utf-8");
      await writeFile(
        join(cwd, "logo.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
        "utf-8",
      );
      await writeFile(join(cwd, "hero.png"), "png-bytes", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const svg = await handler.read(new Request("http://test/x"), session.id, "logo.svg", anonymousCtx());
      expect(svg.status).toBe(200);
      expect(svg.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(svg.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
      expect(svg.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");

      // Passive assets get the same fail-closed sandbox (inert on an <img>) and nosniff.
      const png = await handler.read(new Request("http://test/x"), session.id, "hero.png", anonymousCtx());
      expect(png.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(png.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a top-level visit to a shared page opens the Studio share page instead of the raw page", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-top-level-page-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "sign in"), { recursive: true });
      await writeFile(join(cwd, "sign in/login.html"), "<form>password</form>", "utf-8");
      await writeFile(join(cwd, "notes.md"), "# notes", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "sign in/login.html": "public", "notes.md": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const page = await handler.read(pageVisit(), session.id, "sign in/login.html", anonymousCtx());
      expect(page.status).toBe(302);
      expect(page.headers.get("Location")).toBe(`/share/agent/${session.id}/preview?file=sign+in%2Flogin.html`);
      expect(page.headers.get("Vary")).toBe(FETCH_DEST_HEADER);
      expect(await page.text()).toBe("");

      const markdown = await handler.read(pageVisit(), session.id, "notes.md", anonymousCtx());
      expect(markdown.headers.get("Location")).toBe(`/share/agent/${session.id}/preview?file=notes.md`);

      // The share page frames the bytes it fetched; that iframe/fetch still gets the page.
      for (const dest of ["iframe", "empty"]) {
        const framed = await handler.read(pageVisit(dest), session.id, "sign in/login.html", anonymousCtx());
        expect(framed.status).toBe(200);
        expect(framed.headers.get("Content-Disposition")).toBeNull();
        expect(await framed.text()).toBe("<form>password</form>");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a top-level visit to a shared SVG downloads it; a shared image still opens inline", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-top-level-svg-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "badge.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>', "utf-8");
      await writeFile(join(cwd, "hero.png"), "png-bytes", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "badge.svg": "public", "hero.png": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const svg = await handler.read(pageVisit(), session.id, "badge.svg", anonymousCtx());
      expect(svg.status).toBe(200);
      expect(svg.headers.get("Content-Disposition")).toBe("attachment");
      const png = await handler.read(pageVisit(), session.id, "hero.png", anonymousCtx());
      expect(png.headers.get("Content-Disposition")).toBeNull();
      const download = await handler.download(pageVisit(), session.id, "badge.svg", anonymousCtx());
      expect(download.headers.get("Content-Disposition")).toBe('attachment; filename="badge.svg"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public index sharing covers sibling assets in the same preview folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-asset-share-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "slides/slide-01/images"), { recursive: true });
      await writeFile(join(cwd, "slides/slide-01/index.html"), '<img src="images/hero.png">', "utf-8");
      await writeFile(join(cwd, "slides/slide-01/images/hero.png"), "image-bytes", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "slides/slide-01/index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const res = await handler.read(
        new Request("http://test/x"),
        session.id,
        "slides/slide-01/images/hero.png",
        anonymousCtx(),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("image-bytes");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public nested index sharing exposes only renderable assets in its preview folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-nested-index-share-"));
    try {
      const cwd = join(root, "cwd");
      const previewRoot = "previews/generated";
      await mkdir(join(cwd, previewRoot), { recursive: true });
      await Promise.all([
        writeFile(join(cwd, `${previewRoot}/index.html`), "<h1>shared</h1>", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/theme.css`), "body { color: black; }", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/app.js`), "document.body.dataset.ready = 'true';", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/hero.png`), "image-bytes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/clip.mp4`), "video-bytes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/font.woff2`), "font-bytes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/hero.glb`), "model-bytes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/texture.ktx2`), "texture-bytes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/draco.wasm`), "wasm-bytes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/scene.gltf`), "{}", "utf-8"),
        ...["layers.psd", "plan.dwg", "part.stl", "scan.tif", "photo.heic", "book.djvu"].map((name) =>
          writeFile(join(cwd, `${previewRoot}/${name}`), "private media", "utf-8"),
        ),
        writeFile(join(cwd, `${previewRoot}/notes.md`), "private notes", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/feed.xml`), "<feed/>", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/App.tsx`), "private source", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/theme.scss`), "private source", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/app.js.map`), "{}", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/private.ts`), "private source", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/private.json`), '{"private":true}', "utf-8"),
        writeFile(join(cwd, `${previewRoot}/.env`), "SECRET=private", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/extensionless`), "private", "utf-8"),
        writeFile(join(cwd, `${previewRoot}/notes.html`), "<p>private fragment</p>", "utf-8"),
      ]);

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [`${previewRoot}/index.html`]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      expect(
        (await handler.read(new Request("http://test/x"), session.id, `${previewRoot}/index.html`, anonymousCtx()))
          .status,
      ).toBe(200);
      // The closed list, with what a 3D scene loads: its model, compressed textures and decoder.
      for (const filename of [
        "theme.css",
        "app.js",
        "hero.png",
        "clip.mp4",
        "font.woff2",
        "hero.glb",
        "scene.gltf",
        "texture.ktx2",
        "draco.wasm",
      ]) {
        expect(
          (await handler.read(new Request("http://test/x"), session.id, `${previewRoot}/${filename}`, anonymousCtx()))
            .status,
        ).toBe(200);
      }

      for (const filename of [
        "private.ts",
        "private.json",
        ".env",
        "extensionless",
        "notes.html",
        "notes.md",
        "feed.xml",
        // Bun's MIME table calls these text/javascript, text/x-scss and JSON; still source.
        "App.tsx",
        "theme.scss",
        "app.js.map",
        // Bun's MIME table calls these image or model; nothing on the list, so still private.
        "layers.psd",
        "plan.dwg",
        "part.stl",
        "scan.tif",
        "photo.heic",
        "book.djvu",
      ]) {
        const path = `${previewRoot}/${filename}`;
        await expect(handler.read(new Request("http://test/x"), session.id, path, anonymousCtx())).rejects.toThrow(
          /Authentication required/,
        );
        expect((await handler.read(new Request("http://test/x"), session.id, path, authCtx())).status).toBe(200);
      }
      await expect(
        handler.download(new Request("http://test/x"), session.id, `${previewRoot}/private.json`, anonymousCtx()),
      ).rejects.toThrow(/Authentication required/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public root index sharing covers preview assets without exposing workspace documents", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-root-asset-share-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "images"), { recursive: true });
      await writeFile(join(cwd, "index.html"), '<img src="images/hero.png">', "utf-8");
      await writeFile(join(cwd, "images/hero.png"), "image-bytes", "utf-8");
      await writeFile(join(cwd, "brief.md"), "private brief", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const image = await handler.read(new Request("http://test/x"), session.id, "images/hero.png", anonymousCtx());
      expect(image.status).toBe(200);
      expect(await image.text()).toBe("image-bytes");

      await expect(handler.read(new Request("http://test/x"), session.id, "brief.md", anonymousCtx())).rejects.toThrow(
        /Authentication required/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a shared page under any name shares exactly the files it loads, from any folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-page-loads-"));
    try {
      const cwd = join(root, "cwd");
      await Promise.all(
        ["pages", "assets/css", "assets/fonts", "images"].map((dir) => mkdir(join(cwd, dir), { recursive: true })),
      );
      await Promise.all([
        writeFile(
          join(cwd, "pages/social.html"),
          '<link rel="stylesheet" href="../assets/css/social.css"><img src="../images/archive-01.webp">',
          "utf-8",
        ),
        writeFile(
          join(cwd, "assets/css/social.css"),
          '@font-face { src: url("../fonts/archivo.woff2"); } body { background: url(../../images/bg.png); }',
          "utf-8",
        ),
        writeFile(join(cwd, "assets/fonts/archivo.woff2"), "font-bytes", "utf-8"),
        writeFile(join(cwd, "images/archive-01.webp"), "image-bytes", "utf-8"),
        writeFile(join(cwd, "images/bg.png"), "bg-bytes", "utf-8"),
        writeFile(join(cwd, "images/unused.png"), "unused-bytes", "utf-8"),
        writeFile(join(cwd, "brief.md"), "private brief", "utf-8"),
      ]);

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { "pages/social.html": "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );
      const read = (path: string) => handler.read(new Request("http://test/x"), session.id, path, anonymousCtx());

      for (const path of [
        "assets/css/social.css",
        "assets/fonts/archivo.woff2",
        "images/archive-01.webp",
        "images/bg.png",
      ]) {
        expect((await read(path)).status).toBe(200);
      }
      for (const path of ["images/unused.png", "brief.md"]) {
        await expect(read(path)).rejects.toThrow(/Authentication required/);
      }

      // The Trends freeze reads through the same share link, so the page now passes it.
      const preflight = await runGalleryPreflight(
        createSessionGalleryPreflightSource(handler, session.id),
        "pages/social.html",
      );
      expect(preflight).toEqual({
        ok: true,
        files: [
          "assets/css/social.css",
          "assets/fonts/archivo.woff2",
          "images/archive-01.webp",
          "images/bg.png",
          "pages/social.html",
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a page that is not shared, or an asset its owner made private, stays private", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-page-private-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "images"), { recursive: true });
      await writeFile(
        join(cwd, "social-pack.html"),
        '<link rel="stylesheet" href="kept.css"><img src="images/hero.jpg"><img src="images/team.jpg">',
        "utf-8",
      );
      await writeFile(join(cwd, "kept.css"), "body { background: url(images/behind-kept.jpg); }", "utf-8");
      await writeFile(join(cwd, "draft.html"), '<img src="images/draft.jpg">', "utf-8");
      await Promise.all(
        ["hero.jpg", "team.jpg", "draft.jpg", "behind-kept.jpg"].map((name) =>
          writeFile(join(cwd, "images", name), name, "utf-8"),
        ),
      );

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {
          "social-pack.html": "public",
          "draft.html": "team",
          "images/team.jpg": "private",
          "kept.css": "private",
        }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );
      const read = (path: string) => handler.read(new Request("http://test/x"), session.id, path, anonymousCtx());

      expect(await (await read("images/hero.jpg")).text()).toBe("hero.jpg");
      await expect(read("images/team.jpg")).rejects.toThrow(/Authentication required/);
      await expect(read("images/draft.jpg")).rejects.toThrow(/Authentication required/);
      // A stylesheet kept private stays closed, and so does what only it loads.
      await expect(read("kept.css")).rejects.toThrow(/Authentication required/);
      await expect(read("images/behind-kept.jpg")).rejects.toThrow(/Authentication required/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public slide sharing covers the other slides in the same deck", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-deck-share-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "slides/slide-01"), { recursive: true });
      await mkdir(join(cwd, "slides/slide-02/images"), { recursive: true });
      await mkdir(join(cwd, "images"), { recursive: true });
      await writeFile(join(cwd, "deck-tokens.css"), ":root { --brand: black; }", "utf-8");
      await writeFile(join(cwd, "images/root.png"), "root-image-bytes", "utf-8");
      await writeFile(
        join(cwd, "slides/slide-01/index.html"),
        '<link rel="stylesheet" href="../../deck-tokens.css"><h1>slide 1</h1>',
        "utf-8",
      );
      await writeFile(join(cwd, "slides/slide-02/index.html"), '<img src="images/hero.png">', "utf-8");
      await writeFile(join(cwd, "slides/slide-02/images/hero.png"), "image-bytes", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "slides/slide-01/index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const slide = await handler.read(
        new Request("http://test/x"),
        session.id,
        "slides/slide-02/index.html",
        anonymousCtx(),
      );
      const image = await handler.read(
        new Request("http://test/x"),
        session.id,
        "slides/slide-02/images/hero.png",
        anonymousCtx(),
      );
      const deckTokens = await handler.read(
        new Request("http://test/x"),
        session.id,
        "deck-tokens.css",
        anonymousCtx(),
      );
      const rootImage = await handler.read(new Request("http://test/x"), session.id, "images/root.png", anonymousCtx());
      expect(slide.status).toBe(200);
      expect(await slide.text()).toContain("images/hero.png");
      expect(image.status).toBe(200);
      expect(await image.text()).toBe("image-bytes");
      expect(deckTokens.status).toBe(200);
      expect(await deckTokens.text()).toContain("--brand");
      expect(rootImage.status).toBe(200);
      expect(await rootImage.text()).toBe("root-image-bytes");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["root", ""],
    ["nested", "decks/q3"],
  ])("valid %s bundle manifests keep public deck reads inside the 11 declared slides", async (_label, bundleRoot) => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-manifest-deck-"));
    try {
      const cwd = join(root, "cwd");
      const prefix = bundleRoot ? `${bundleRoot}/` : "";
      for (let index = 1; index <= 20; index += 1) {
        const slide = String(index).padStart(2, "0");
        await mkdir(join(cwd, `${prefix}slides/slide-${slide}`), { recursive: true });
        await writeFile(join(cwd, `${prefix}slides/slide-${slide}/index.html`), `<h1>slide ${slide}</h1>`, "utf-8");
      }
      await mkdir(join(cwd, `${prefix}images`), { recursive: true });
      await writeFile(join(cwd, `${prefix}images/hero.png`), "bundle-image", "utf-8");
      await writeFile(join(cwd, `${prefix}deck-tokens.css`), ":root { --brand: blue; }", "utf-8");
      await writeFile(
        join(cwd, `${prefix}somic-artifacts.json`),
        JSON.stringify({
          previews: Array.from({ length: 11 }, (_, offset) => ({
            path: `slides/slide-${String(offset + 1).padStart(2, "0")}/index.html`,
            kind: "slide",
          })),
        }),
        "utf-8",
      );

      const session = makeSession({ cwdPath: cwd });
      const sharedPath = `${prefix}slides/slide-01/index.html`;
      const pool = new FakeAccessPool(session, { [sharedPath]: "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const declared = await handler.read(
        new Request("http://test/x"),
        session.id,
        `${prefix}slides/slide-11/index.html`,
        anonymousCtx(),
      );
      expect(declared.status).toBe(200);
      expect(await declared.text()).toContain("slide 11");

      for (const supportPath of [`${prefix}images/hero.png`, `${prefix}deck-tokens.css`]) {
        expect((await handler.read(new Request("http://test/x"), session.id, supportPath, anonymousCtx())).status).toBe(
          200,
        );
      }

      await expect(
        handler.read(new Request("http://test/x"), session.id, `${prefix}slides/slide-12/index.html`, anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(
        (await handler.read(new Request("http://test/x"), session.id, `${prefix}slides/slide-12/index.html`, authCtx()))
          .status,
      ).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public root deck reads use the project chat manifest instead of stale root metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-chat-manifest-deck-"));
    try {
      const projectId = randomUUID();
      const cwd = join(root, "projects", projectId);
      for (const directory of [join(cwd, "slides/slide-01"), join(cwd, "slides/slide-02")]) {
        await mkdir(directory, { recursive: true });
      }
      const chatContextRoot = await publishTestChatContext(cwd, "current-chat");
      await writeFile(join(cwd, "slides/slide-01/index.html"), "<h1>stale root slide</h1>", "utf-8");
      await writeFile(join(cwd, "slides/slide-02/index.html"), "<h1>current chat slide</h1>", "utf-8");
      await writeFile(
        join(cwd, "somic-artifacts.json"),
        JSON.stringify({ previews: [{ path: "slides/slide-01/index.html", kind: "slide" }] }),
        "utf-8",
      );
      await writeFile(
        join(chatContextRoot, "somic-artifacts.json"),
        JSON.stringify({ previews: [{ path: "slides/slide-02/index.html", kind: "slide" }] }),
        "utf-8",
      );

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(
        session,
        { "slides/slide-01/index.html": "public" },
        { projectId, chatContextSlug: "current-chat" },
      );
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const response = await handler.read(
        new Request("http://test/x"),
        session.id,
        "slides/slide-02/index.html",
        anonymousCtx(),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("current chat slide");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("malformed bundle manifests preserve public deck fallback compatibility", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-malformed-deck-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "draft/slides/slide-01"), { recursive: true });
      await mkdir(join(cwd, "draft/slides/slide-12"), { recursive: true });
      await writeFile(join(cwd, "draft/slides/slide-01/index.html"), "<h1>one</h1>", "utf-8");
      await writeFile(join(cwd, "draft/slides/slide-12/index.html"), "<h1>twelve</h1>", "utf-8");
      await writeFile(join(cwd, "draft/somic-artifacts.json"), JSON.stringify({ previews: "not-an-array" }), "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "draft/slides/slide-01/index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const staleButFallbackVisible = await handler.read(
        new Request("http://test/x"),
        session.id,
        "draft/slides/slide-12/index.html",
        anonymousCtx(),
      );
      expect(staleButFallbackVisible.status).toBe(200);
      expect(await staleButFallbackVisible.text()).toContain("twelve");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public nested slide sharing stays inside its bundle root", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-nested-deck-share-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "decks/q3/slides/slide-01"), { recursive: true });
      await mkdir(join(cwd, "decks/q3/slides/slide-02/images"), { recursive: true });
      await mkdir(join(cwd, "decks/q4/slides/slide-01"), { recursive: true });
      await writeFile(join(cwd, "decks/q3/slides/slide-01/index.html"), "<h1>q3 one</h1>", "utf-8");
      await writeFile(join(cwd, "decks/q3/slides/slide-02/index.html"), "<h1>q3 two</h1>", "utf-8");
      await writeFile(join(cwd, "decks/q3/slides/slide-02/images/hero.png"), "slide-image", "utf-8");
      await writeFile(join(cwd, "decks/q3/deck-tokens.css"), ":root { --brand: blue; }", "utf-8");
      await writeFile(join(cwd, "decks/q4/slides/slide-01/index.html"), "<h1>q4 secret</h1>", "utf-8");
      const generatedQ3 = await saveImage(
        "data:image/png;base64,aW1hZ2UtYnl0ZXM=",
        await prepareImageOutputStorage("decks/q3/images", cwd),
      );
      const generatedQ4 = await saveImage(
        "data:image/png;base64,cTRzZWNyZXQ=",
        await prepareImageOutputStorage("decks/q4/images", cwd),
      );
      const generatedRoot = await saveImage(
        "data:image/png;base64,d29ya3NwYWNlLXNlY3JldA==",
        await prepareImageOutputStorage(undefined, cwd),
      );

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "decks/q3/slides/slide-01/index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      for (const path of [
        "decks/q3/slides/slide-02/index.html",
        "decks/q3/slides/slide-02/images/hero.png",
        "decks/q3/deck-tokens.css",
        generatedQ3.url,
      ]) {
        expect((await handler.read(new Request("http://test/x"), session.id, path, anonymousCtx())).status).toBe(200);
      }

      for (const path of [
        "decks/q4/slides/slide-01/index.html",
        generatedQ4.url,
        generatedRoot.url,
        "decks/q3/slides/slide-01/../../../../images/root.png",
      ]) {
        await expect(handler.read(new Request("http://test/x"), session.id, path, anonymousCtx())).rejects.toThrow(
          /Authentication required/,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public deck sharing serves the root-share asset set from custom directories only", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-custom-deck-assets-"));
    const recursiveWorkspaceList = spyOn(workspaceModule, "listWorkspaceFiles");
    try {
      const cwd = join(root, "cwd");
      const bundleRoot = "decks/q3";
      const assetDirectory = `${bundleRoot}/src/assets`;
      const assetExtensions = [
        ".avif",
        ".css",
        ".eot",
        ".gif",
        ".glb",
        ".gltf",
        ".ico",
        ".jpeg",
        ".jpg",
        ".ktx2",
        ".m4a",
        ".mov",
        ".mp3",
        ".mp4",
        ".ogg",
        ".otf",
        ".png",
        ".svg",
        ".ttf",
        ".wav",
        ".webm",
        ".webp",
        ".woff",
        ".woff2",
      ];
      await mkdir(join(cwd, `${bundleRoot}/slides/slide-01`), { recursive: true });
      await mkdir(join(cwd, assetDirectory), { recursive: true });
      await writeFile(join(cwd, `${bundleRoot}/slides/slide-01/index.html`), "<h1>shared</h1>", "utf-8");
      await Promise.all(
        assetExtensions.map((extension) =>
          writeFile(join(cwd, `${assetDirectory}/asset${extension}`), extension, "utf-8"),
        ),
      );
      await Promise.all([
        writeFile(join(cwd, `${bundleRoot}/src/app.ts`), "private source", "utf-8"),
        writeFile(join(cwd, `${bundleRoot}/src/app.js`), "private source", "utf-8"),
        writeFile(join(cwd, `${bundleRoot}/vite.config.mjs`), "private config", "utf-8"),
        writeFile(join(cwd, `${bundleRoot}/data.json`), '{"private":true}', "utf-8"),
        writeFile(join(cwd, `${bundleRoot}/.env`), "SECRET=private", "utf-8"),
        writeFile(join(cwd, `${bundleRoot}/extensionless`), "private", "utf-8"),
      ]);

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [`${bundleRoot}/slides/slide-01/index.html`]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      for (const extension of assetExtensions) {
        const response = await handler.read(
          new Request("http://test/x"),
          session.id,
          `${assetDirectory}/asset${extension}`,
          anonymousCtx(),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(extension);
      }

      for (const path of [
        `${bundleRoot}/src/app.ts`,
        `${bundleRoot}/src/app.js`,
        `${bundleRoot}/vite.config.mjs`,
        `${bundleRoot}/data.json`,
        `${bundleRoot}/.env`,
        `${bundleRoot}/extensionless`,
        `${bundleRoot}/slides/slide-01/../../../../.env`,
      ]) {
        await expect(handler.read(new Request("http://test/x"), session.id, path, anonymousCtx())).rejects.toThrow(
          /Authentication required/,
        );
      }
      expect(recursiveWorkspaceList).not.toHaveBeenCalled();
    } finally {
      recursiveWorkspaceList.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public deck sharing keeps slide source and config files private", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-slide-passive-assets-"));
    try {
      const cwd = join(root, "cwd");
      const slideRoot = "decks/q3/slides/slide-01";
      await mkdir(join(cwd, slideRoot), { recursive: true });
      await Promise.all([
        writeFile(join(cwd, `${slideRoot}/index.html`), "<h1>shared</h1>", "utf-8"),
        writeFile(join(cwd, `${slideRoot}/theme.css`), "body { color: black; }", "utf-8"),
        writeFile(join(cwd, `${slideRoot}/app.ts`), "private source", "utf-8"),
        writeFile(join(cwd, `${slideRoot}/app.js`), "private executable", "utf-8"),
        writeFile(join(cwd, `${slideRoot}/app.mjs`), "private executable", "utf-8"),
        writeFile(join(cwd, `${slideRoot}/data.json`), '{"private":true}', "utf-8"),
        writeFile(join(cwd, `${slideRoot}/.env`), "SECRET=private", "utf-8"),
        writeFile(join(cwd, `${slideRoot}/notes.html`), "<p>private fragment</p>", "utf-8"),
      ]);

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [`${slideRoot}/index.html`]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      expect(
        (await handler.read(new Request("http://test/x"), session.id, `${slideRoot}/theme.css`, anonymousCtx())).status,
      ).toBe(200);
      for (const filename of ["app.ts", "app.js", "app.mjs", "data.json", ".env", "notes.html"]) {
        await expect(
          handler.read(new Request("http://test/x"), session.id, `${slideRoot}/${filename}`, anonymousCtx()),
        ).rejects.toThrow(/Authentication required/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    {
      label: "root deck",
      sharedBundleRoot: "",
      nestedBundleRoot: "decks/q3",
    },
    {
      label: "parent deck",
      sharedBundleRoot: "decks/q3",
      nestedBundleRoot: "decks/q3/appendix",
    },
  ])("public $label sharing does not expose assets owned by a nested bundle", async ({
    sharedBundleRoot,
    nestedBundleRoot,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-nested-bundle-assets-"));
    try {
      const cwd = join(root, "cwd");
      const sharedPrefix = sharedBundleRoot ? `${sharedBundleRoot}/` : "";
      const sharedSlide = `${sharedPrefix}slides/slide-01/index.html`;
      const nestedAsset = `${nestedBundleRoot}/src/assets/secret.png`;
      await mkdir(join(cwd, `${sharedPrefix}slides/slide-01`), { recursive: true });
      await mkdir(join(cwd, `${nestedBundleRoot}/src/assets`), { recursive: true });
      await writeFile(join(cwd, sharedSlide), "<h1>shared</h1>", "utf-8");
      await writeFile(
        join(cwd, `${sharedPrefix}somic-artifacts.json`),
        JSON.stringify({ previews: [{ path: "slides/slide-01/index.html", kind: "slide" }] }),
        "utf-8",
      );
      await writeFile(
        join(cwd, `${nestedBundleRoot}/somic-artifacts.json`),
        JSON.stringify({ previews: [], downloads: [{ path: "src/assets/secret.png" }] }),
        "utf-8",
      );
      await writeFile(join(cwd, nestedAsset), "nested-secret", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [sharedSlide]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(handler.read(new Request("http://test/x"), session.id, nestedAsset, anonymousCtx())).rejects.toThrow(
        /Authentication required/,
      );
      expect((await handler.read(new Request("http://test/x"), session.id, nestedAsset, authCtx())).status).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public deck sharing authorizes a symlink's canonical target, not its asset-looking name", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-deck-symlink-"));
    try {
      const cwd = join(root, "cwd");
      const bundleRoot = "decks/q3";
      const sharedSlide = `${bundleRoot}/slides/slide-01/index.html`;
      await mkdir(join(cwd, `${bundleRoot}/slides/slide-01`), { recursive: true });
      await mkdir(join(cwd, `${bundleRoot}/src/assets`), { recursive: true });
      await mkdir(join(cwd, "decks/q4/src/assets"), { recursive: true });
      await writeFile(join(cwd, sharedSlide), "<h1>shared</h1>", "utf-8");
      await writeFile(join(cwd, `${bundleRoot}/.env`), "SECRET=same-bundle", "utf-8");
      await writeFile(join(cwd, `${bundleRoot}/src/assets/actual.png`), "same-bundle-public", "utf-8");
      await writeFile(join(cwd, "decks/q4/src/assets/secret.png"), "other-bundle", "utf-8");
      await symlink("../../.env", join(cwd, `${bundleRoot}/src/assets/env.png`));
      await symlink("../../../q4/src/assets/secret.png", join(cwd, `${bundleRoot}/src/assets/other.png`));
      await symlink("actual.png", join(cwd, `${bundleRoot}/src/assets/alias.png`));

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [sharedSlide]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      for (const path of [`${bundleRoot}/src/assets/env.png`, `${bundleRoot}/src/assets/other.png`]) {
        await expect(handler.read(new Request("http://test/x"), session.id, path, anonymousCtx())).rejects.toThrow(
          /Authentication required/,
        );
        await expect(handler.download(new Request("http://test/x"), session.id, path, anonymousCtx())).rejects.toThrow(
          /Authentication required/,
        );
      }
      expect(
        await (
          await handler.read(
            new Request("http://test/x"),
            session.id,
            `${bundleRoot}/src/assets/alias.png`,
            anonymousCtx(),
          )
        ).text(),
      ).toBe("same-bundle-public");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("public deck sharing rejects hardlinked assets for reads and downloads", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-deck-hardlink-"));
    try {
      const cwd = join(root, "cwd");
      const sharedSlide = "slides/slide-01/index.html";
      const privateAsset = "private/secret.png";
      const publicAsset = "slides/slide-01/images/hero.png";
      await mkdir(join(cwd, "slides/slide-01/images"), { recursive: true });
      await mkdir(join(cwd, "private"), { recursive: true });
      await writeFile(join(cwd, sharedSlide), "<h1>shared</h1>", "utf-8");
      await writeFile(join(cwd, privateAsset), "TOP-SECRET", "utf-8");
      await link(join(cwd, privateAsset), join(cwd, publicAsset));

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [sharedSlide]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, publicAsset, anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        handler.download(new Request("http://test/x"), session.id, publicAsset, anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    "read",
    "download",
  ] as const)("public %s streams the validated open file when its pathname is swapped", async (operation) => {
    const root = await mkdtemp(join(tmpdir(), `cwd-public-${operation}-swap-`));
    try {
      const cwd = join(root, "cwd");
      const publicAsset = "images/hero.png";
      const privateAsset = "private/secret.png";
      await mkdir(join(cwd, "images"), { recursive: true });
      await mkdir(join(cwd, "private"), { recursive: true });
      await writeFile(join(cwd, publicAsset), "SAFE", "utf-8");
      await writeFile(join(cwd, privateAsset), "TOPSECRET", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      let openCalls = 0;
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [publicAsset]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        undefined,
        {
          openReadableFileAt: async (rootFd, path) => {
            const fd = openFileForReadAt(rootFd, path);
            openCalls += 1;
            await rename(join(cwd, path), join(cwd, `${path}.opened`));
            await link(join(cwd, privateAsset), join(cwd, path));
            return fd;
          },
        },
      );

      const response = await handler[operation](new Request("http://test/x"), session.id, publicAsset, anonymousCtx());
      expect(openCalls).toBe(1);
      expect(await response.text()).toBe("SAFE");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    "read",
    "download",
  ] as const)("public %s rejects a parent-directory swap outside the retained workspace", async (operation) => {
    const root = await mkdtemp(join(tmpdir(), `cwd-public-${operation}-parent-swap-`));
    try {
      const cwd = join(root, "cwd");
      const outside = join(root, "outside");
      const publicAsset = "images/hero.png";
      await mkdir(join(cwd, "images"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(cwd, publicAsset), "SAFE", "utf-8");
      await writeFile(join(outside, "hero.png"), "TOPSECRET", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      let openCalls = 0;
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, { [publicAsset]: "public" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        undefined,
        {
          openReadableFileAt: async (rootFd, path) => {
            openCalls += 1;
            await rename(join(cwd, "images"), join(cwd, "images.opened"));
            await symlink(outside, join(cwd, "images"));
            return openFileForReadAt(rootFd, path);
          },
        },
      );

      await expect(
        handler[operation](new Request("http://test/x"), session.id, publicAsset, anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(openCalls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("public index sharing does not allow path traversal outside the shared folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-public-traversal-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "slides/slide-01"), { recursive: true });
      await writeFile(join(cwd, "slides/slide-01/index.html"), "<h1>public</h1>", "utf-8");
      await writeFile(join(cwd, "secret.txt"), "secret", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "slides/slide-01/index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, "slides/slide-01/../../secret.txt", anonymousCtx()),
      ).rejects.toThrow(/Authentication required/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("team visibility rejects anonymous reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-team-anonymous-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>team</h1>", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, "index.html", anonymousCtx()),
      ).rejects.toThrow(/Authentication required/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("private file sharing rejects teammates who are not the task owner", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-private-share-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>private</h1>", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "private" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, "index.html", authCtx("user-2")),
      ).rejects.toThrow(/access/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("read honors byte ranges for public video previews", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-video-range-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "videos"), { recursive: true });
      await writeFile(join(cwd, "videos/launch.mp4"), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "videos/launch.mp4": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const res = await handler.read(
        new Request("http://test/x", { headers: { Range: "bytes=0-3" } }),
        session.id,
        "videos/launch.mp4",
        anonymousCtx(),
      );

      expect(res.status).toBe(206);
      expect(res.headers.get("Content-Type")).toBe("video/mp4");
      expect(res.headers.get("Content-Range")).toBe("bytes 0-3/8");
      expect(res.headers.get("Content-Length")).toBe("4");
      expect(res.headers.get("Accept-Ranges")).toBe("bytes");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0, 1, 2, 3]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("download streams public binary files with attachment hardening headers", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-download-public-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, "deliverables"), { recursive: true });
      await writeFile(join(cwd, "deliverables/final.zip"), new Uint8Array([0x50, 0x4b, 0x03, 0x04]));

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "deliverables/final.zip": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      const res = await handler.download(
        new Request("http://test/x"),
        session.id,
        "deliverables/final.zip",
        anonymousCtx(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/zip");
      expect(res.headers.get("Content-Length")).toBe("4");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="final.zip"');
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("download rejects traversal paths before reading bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-download-traversal-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(root, "secret.zip"), "secret", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.download(new Request("http://test/x"), session.id, "../secret.zip", authCtx()),
      ).rejects.toBeInstanceOf(ValidationError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("download rejects private files for non-owners", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-download-private-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "private.zip"), "zip", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "private.zip": "private" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.download(new Request("http://test/x"), session.id, "private.zip", authCtx("user-2")),
      ).rejects.toThrow(/access/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("download rejects zero-byte files", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-download-empty-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "empty.zip"), "");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "empty.zip": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.download(new Request("http://test/x"), session.id, "empty.zip", anonymousCtx()),
      ).rejects.toBeInstanceOf(ValidationError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("read falls back to durable project_files when the workspace file is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-fallback-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      // index.html is on disk; images/hero.png is NOT (ephemeral workspace lost it)
      await writeFile(join(cwd, "index.html"), '<img src="images/hero.png">', "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" }, { projectId: "proj-1" });
      pool.projectFiles["images/hero.png"] = {
        storage_path: "teams/t/hero.png",
        mime_type: "image/png",
        size: 9,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "images/hero.png",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      const storage = new FakeStorage({ "teams/t/hero.png": new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]) });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      const res = await handler.read(new Request("http://test/x"), session.id, "images/hero.png", anonymousCtx());
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("download saves the same durable copy the preview reads when the workspace file is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-download-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(
        session,
        { "cover/cover-photo.png": "public", "cover/missing.png": "public" },
        { projectId: "proj-1" },
      );
      pool.projectFiles["cover/cover-photo.png"] = {
        storage_path: "teams/t/cover-photo.png",
        mime_type: "image/png",
        size: 3,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "cover/cover-photo.png",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      const storage = new FakeStorage({ "teams/t/cover-photo.png": new Uint8Array([1, 2, 3]) });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      const res = await handler.download(
        new Request("http://test/x"),
        session.id,
        "cover/cover-photo.png",
        anonymousCtx(),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      expect(res.headers.get("Content-Disposition")).toContain("attachment");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 2, 3]);

      await expect(
        handler.download(new Request("http://test/x"), session.id, "cover/missing.png", anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a file a Drive turn just wrote reads from its Files mirror row, not a 404", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-drive-mirror-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "report.md": "public" }, { projectId: "proj-1" });
      pool.projectFiles["report.md"] = {
        storage_path: "teams/t/report.md",
        mime_type: "text/markdown",
        size: 5,
        // The fake row shape carries the writer ids; the read gate ignores them.
        metadata: { task_id: session.task_id, session_id: session.id, ...driveMirrorFileMetadata("report.md") },
      };
      const storage = new FakeStorage({ "teams/t/report.md": new TextEncoder().encode("hello") });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      const res = await handler.read(new Request("http://test/x"), session.id, "report.md", anonymousCtx());
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("hello");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("durable fallback accepts a trusted project file refreshed by a sibling task/session", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-provenance-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      pool.projectFiles["design.md"] = {
        storage_path: "teams/t/design.md",
        mime_type: "text/markdown",
        size: 13,
        metadata: {
          task_id: randomUUID(),
          session_id: randomUUID(),
          source_path: "design.md",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      const storage = new FakeStorage({
        "teams/t/design.md": new TextEncoder().encode("# Shared file"),
      });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      const response = await handler.read(new Request("http://test/x"), session.id, "design.md", authCtx());
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("# Shared file");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("durable fallback fails closed when a canonical source path is ambiguous", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-ambiguous-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      const trustedMetadata = {
        task_id: session.task_id,
        session_id: session.id,
        source_path: "pages/about.html",
        [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
      };
      pool.projectFiles["pages/about.html"] = [
        {
          storage_path: "teams/t/about-v1.html",
          mime_type: "text/html",
          size: 12,
          metadata: trustedMetadata,
        },
        {
          storage_path: "teams/t/about-v2.html",
          mime_type: "text/html",
          size: 12,
          metadata: trustedMetadata,
        },
      ];
      const storage = new FakeStorage({
        "teams/t/about-v1.html": new TextEncoder().encode("<p>one</p>"),
        "teams/t/about-v2.html": new TextEncoder().encode("<p>two</p>"),
      });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "pages/about.html", authCtx()),
        AGENT_CWD_MISS_REASONS.durableCopyAmbiguous,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("durable fallback rejects legacy or untrusted source provenance", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-untrusted-provenance-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "images/public-alias.txt": "public" }, { projectId: "proj-1" });
      pool.projectFiles["images/public-alias.txt"] = {
        storage_path: "teams/t/public-alias.txt",
        mime_type: "text/plain",
        size: 16,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "images/public-alias.txt",
        },
      };
      const storage = new FakeStorage({
        "teams/t/public-alias.txt": new TextEncoder().encode("PLATFORM-PRIVATE"),
      });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "images/public-alias.txt", anonymousCtx()),
        AGENT_CWD_MISS_REASONS.durableCopyNotReadable,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a live workspace without the file says the project has no file there, not that it closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-miss-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), '<img src="images/hero.png">', "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" }, { projectId: "proj-1" });
      const storage = new FakeStorage({});
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "images/missing.png", anonymousCtx()),
        AGENT_CWD_MISS_REASONS.notInProjectFiles,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a torn-down workspace with no durable copy says the workspace closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-gone-"));
    try {
      const cwd = join(root, "cwd");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "images/missing.png": "public" }, { projectId: "proj-1" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
      );

      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "images/missing.png", anonymousCtx()),
        AGENT_CWD_MISS_REASONS.workspaceGoneNoDurableCopy,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a durable row that outlived its blob reports the blob, not a missing file", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-blob-gone-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" }, { projectId: "proj-1" });
      pool.projectFiles["index.html"] = {
        storage_path: "teams/t/index.html",
        mime_type: "text/html",
        size: 24,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "index.html",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      // The row is intact and trusted; only the blob is gone.
      const storage = new FakeStorage({});
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "index.html", anonymousCtx()),
        AGENT_CWD_MISS_REASONS.durableBlobMissing,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a session with no project reports that, not a missing file", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-no-project-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      // No projectId: nothing in project_files is addressable for this session,
      // so the durable path cannot even be attempted.
      const pool = new FakeAccessPool(session, { "index.html": "public" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
      );

      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "index.html", anonymousCtx()),
        AGENT_CWD_MISS_REASONS.sessionHasNoProject,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("durable fallback honors byte ranges for video", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-range-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), '<video><source src="videos/clip.mp4"></video>', "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" }, { projectId: "proj-1" });
      pool.projectFiles["videos/clip.mp4"] = {
        storage_path: "teams/t/clip.mp4",
        mime_type: "video/mp4",
        size: 8,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "videos/clip.mp4",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      const storage = new FakeStorage({ "teams/t/clip.mp4": new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]) });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      const res = await handler.read(
        new Request("http://test/x", { headers: { Range: "bytes=0-3" } }),
        session.id,
        "videos/clip.mp4",
        anonymousCtx(),
      );
      expect(res.status).toBe(206);
      expect(res.headers.get("Content-Range")).toBe("bytes 0-3/8");
      expect(res.headers.get("Content-Length")).toBe("4");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0, 1, 2, 3]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("durable fallback 404s when the project_files row outlived its blob", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-durable-orphan-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), '<img src="images/hero.png">', "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "index.html": "public" }, { projectId: "proj-1" });
      // Row exists, but the blob is gone (deleted / GC'd) — storage has nothing.
      pool.projectFiles["images/hero.png"] = {
        storage_path: "teams/t/hero.png",
        mime_type: "image/png",
        size: 9,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "images/hero.png",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      const storage = new FakeStorage({});
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        storage as unknown as StorageDriver,
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, "images/hero.png", anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    "queued",
    "running",
    "awaiting_user",
    "compacting",
  ] as const)("write rejects %s sessions before touching host bytes or durable sync", async (status) => {
    const root = await mkdtemp(join(tmpdir(), `cwd-write-${status}-`));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd, status });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      let syncCalls = 0;
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async () => {
            syncCalls += 1;
            return durableCommit("design.md");
          },
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_EDIT_IN_PROGRESS,
        statusCode: 409,
      });
      expect(await readFile(join(cwd, "design.md"), "utf-8")).toBe("# Original");
      expect(syncCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write rejects an archived session when a same-cwd sibling session is in flight", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-sibling-running-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd, status: "archived" });
      const sibling = makeSession({ cwdPath: cwd, status: "queued" });
      sibling.task_id = session.task_id;
      const pool = new FakeAccessPool(
        session,
        {},
        {
          projectId: "proj-1",
          siblingSessions: [sibling],
        },
      );
      let syncCalls = 0;
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async () => {
            syncCalls += 1;
            return durableCommit("design.md");
          },
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_EDIT_IN_PROGRESS,
        statusCode: 409,
      });
      expect(await readFile(join(cwd, "design.md"), "utf-8")).toBe("# Original");
      expect(syncCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional write saves only over the bytes the caller read", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-if-match-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>read</h1>", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      let syncCalls = 0;
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => {
            syncCalls += 1;
            return durableCommit(input.path);
          },
        },
      );
      const put = (body: string, ifMatch: string) =>
        handler.write(
          new Request("http://test/x", { method: "PUT", body, headers: { "If-Match": ifMatch } }),
          session.id,
          "index.html",
          authCtx(),
        );
      const readHash = `"${fileContentHash(new TextEncoder().encode("<h1>read</h1>"))}"`;
      // Another chat of the project saves under its own task lock: the check must hold
      // the file's own write lock, the one every project-file writer takes.
      const statements: Array<{ sql: string; params: unknown[] }> = [];
      const query = pool.query.bind(pool);
      pool.query = (async (sql: string, params: unknown[]) => {
        statements.push({ sql, params });
        return query(sql, params);
      }) as typeof pool.query;

      // Someone else saved between this caller's read and its write: refused, nothing touched.
      await writeFile(join(cwd, "index.html"), "<h1>someone else</h1>", "utf-8");
      await expect(put("<h1>mine</h1>", readHash)).rejects.toMatchObject({
        code: SESSION_FILE_CHANGED,
        statusCode: 412,
      });
      expect(await readFile(join(cwd, "index.html"), "utf-8")).toBe("<h1>someone else</h1>");
      expect(syncCalls).toBe(0);
      expect(
        statements.filter((statement) => statement.sql.includes("pg_advisory_xact_lock")).map((s) => s.params),
      ).toEqual([["proj-1", "index.html"]]);

      // Over the bytes it read, the same write lands.
      const currentHash = `"${fileContentHash(new TextEncoder().encode("<h1>someone else</h1>"))}"`;
      expect((await put("<h1>mine</h1>", currentHash)).status).toBe(200);
      expect(await readFile(join(cwd, "index.html"), "utf-8")).toBe("<h1>mine</h1>");
      expect(syncCalls).toBe(1);

      await expect(put("<h1>x</h1>", 'W/"abc"')).rejects.toBeInstanceOf(ValidationError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("every project-file save takes the file's write lock before touching host bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-lock-order-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>before</h1>", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      // An unconditional save that wrote the host file before waiting for the lock could
      // land between a conditional save's check and its commit, leaving host and Files apart.
      const hostAtLock: string[] = [];
      const query = pool.query.bind(pool);
      pool.query = (async (sql: string, params: unknown[]) => {
        if (sql.includes("pg_advisory_xact_lock")) hostAtLock.push(await readFile(join(cwd, "index.html"), "utf-8"));
        return query(sql, params);
      }) as typeof pool.query;
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        { syncWorkspaceFile: async (_pool, input) => durableCommit(input.path) },
      );

      const res = await handler.write(
        new Request("http://test/x", { method: "PUT", body: "<h1>unconditional</h1>" }),
        session.id,
        "index.html",
        authCtx(),
      );
      expect(res.status).toBe(200);
      expect(hostAtLock).toEqual(["<h1>before</h1>"]);
      expect(await readFile(join(cwd, "index.html"), "utf-8")).toBe("<h1>unconditional</h1>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional write over a file read from its durable copy compares that copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-if-match-durable-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      pool.projectFiles["index.html"] = {
        storage_path: "teams/t/index.html",
        mime_type: "text/html",
        size: 13,
        metadata: {
          task_id: session.task_id,
          session_id: session.id,
          source_path: "index.html",
          [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
        },
      };
      const durable = new TextEncoder().encode("<h1>saved</h1>");
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({ "teams/t/index.html": durable }) as unknown as StorageDriver,
        { syncWorkspaceFile: async (_pool, input) => durableCommit(input.path) },
      );
      const put = (ifMatch: string) =>
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "<h1>mine</h1>", headers: { "If-Match": ifMatch } }),
          session.id,
          "index.html",
          authCtx(),
        );

      await expect(put(`"${fileContentHash(new TextEncoder().encode("<h1>older</h1>"))}"`)).rejects.toMatchObject({
        code: SESSION_FILE_CHANGED,
      });
      // The copy compared is read in the save's own transaction, under its save lock.
      expect(pool.clientSql.filter((sql) => sql.includes("metadata ->> 'source_path' = $2"))).toHaveLength(1);
      expect((await put(`"${fileContentHash(durable)}"`)).status).toBe(200);
      expect(await readFile(join(cwd, "index.html"), "utf-8")).toBe("<h1>mine</h1>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional host save never supersedes a newer Files save its caller never saw", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-if-match-files-newer-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>read</h1>", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      // Someone saved this page in the Files editor; the host tree never receives that.
      pool.driveFiles["index.html"] = { storage_path: "teams/t/index-files.html", mime_type: "text/html", size: 22 };
      const filesBytes: Record<string, Uint8Array> = {
        "teams/t/index-files.html": new TextEncoder().encode("<h1>files edit</h1>"),
      };
      const synced: string[] = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage(filesBytes) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => {
            synced.push(new TextDecoder().decode(input.bytes));
            return durableCommit(input.path);
          },
        },
      );
      const put = (body: string, ifMatch: string) =>
        handler.write(
          new Request("http://test/x", { method: "PUT", body, headers: { "If-Match": ifMatch } }),
          session.id,
          "index.html",
          authCtx(),
        );
      const hash = (text: string) => `"${fileContentHash(new TextEncoder().encode(text))}"`;

      // The save lands in the tree it checked, but Files keeps the newer Files save current.
      const res = await put("<h1>mine</h1>", hash("<h1>read</h1>"));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { persistence: string }).persistence).toBe("workspace_only");
      expect(await readFile(join(cwd, "index.html"), "utf-8")).toBe("<h1>mine</h1>");
      expect(synced).toEqual([]);
      expect(pool.clientSql.some((sql) => sql.includes("FROM project_files WHERE id = $1 FOR UPDATE"))).toBe(true);

      // Once Files holds the bytes read, the save is the file's next Files version.
      filesBytes["teams/t/index-files.html"] = new TextEncoder().encode("<h1>mine</h1>");
      expect((await put("<h1>mine, again</h1>", hash("<h1>mine</h1>"))).status).toBe(200);
      expect(synced).toEqual(["<h1>mine, again</h1>"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional host save may drop a set-aside page only when Files holds the bytes it read", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-if-match-files-copy-"));
    const hostWrite = spyOn(conditionalWrite, "writeHostFileIfUnchanged");
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      const filesBytes: Record<string, Uint8Array> = {};
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage(filesBytes) as unknown as StorageDriver,
        { syncWorkspaceFile: async (_pool, input) => durableCommit(input.path) },
      );
      const hash = (text: string) => `"${fileContentHash(new TextEncoder().encode(text))}"`;
      const saveOver = async (read: string) => {
        await writeFile(join(cwd, "index.html"), read, "utf-8");
        const res = await handler.write(
          new Request("http://test/x", { method: "PUT", body: "<h1>mine</h1>", headers: { "If-Match": hash(read) } }),
          session.id,
          "index.html",
          authCtx(),
        );
        expect(res.status).toBe(200);
        return hostWrite.mock.calls.at(-1)?.[4];
      };

      // No Files copy yet: the set-aside page may be the only one.
      expect(await saveOver("<h1>absent</h1>")).toBe(false);
      // Files holds the bytes read.
      pool.driveFiles["index.html"] = { storage_path: "teams/t/index.html", mime_type: "text/html", size: 13 };
      filesBytes["teams/t/index.html"] = new TextEncoder().encode("<h1>held</h1>");
      expect(await saveOver("<h1>held</h1>")).toBe(true);
      // Files holds a newer save the caller never saw.
      filesBytes["teams/t/index.html"] = new TextEncoder().encode("<h1>files edit</h1>");
      expect(await saveOver("<h1>read</h1>")).toBe(false);
    } finally {
      hostWrite.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write consumes the request body before opening the save transaction", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-body-before-lock-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const requestBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          controller = streamController;
        },
      });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      const save = handler.write(
        new Request("http://test/x", { method: "PUT", body: requestBody }),
        session.id,
        "design.md",
        authCtx(),
      );
      await Bun.sleep(10);
      expect(pool.beginCount).toBe(0);
      controller.enqueue(Buffer.from("# Candidate"));
      controller.close();
      expect((await save).status).toBe(200);
      expect(pool.beginCount).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write rejects an oversized body before opening the save transaction", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-oversized-before-lock-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      await expect(
        handler.write(
          new Request("http://test/x", {
            method: "PUT",
            body: Buffer.alloc(8 * 1024 * 1024 + 1),
          }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toThrow(/payload too large/);
      expect(pool.beginCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("list honors private-project roles instead of team membership", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-list-auth-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Design", "utf-8");
      await writeFile(join(cwd, "owner-only.md"), "# Private", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(
        session,
        { "owner-only.md": "private" },
        {
          projectId: "proj-1",
          projectVisibility: "private",
          collaborators: {
            "editor-1": "editor",
            "viewer-1": "viewer",
          },
        },
      );
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
      );

      for (const [ctx, expectedPaths] of [
        [authCtx(), ["design.md", "owner-only.md"]],
        [authCtx("editor-1", "team-2"), ["design.md"]],
        [authCtx("viewer-1", "team-2"), ["design.md"]],
        [{ ...authCtx("admin-1", "admin-team"), userRole: "admin" as const }, ["design.md", "owner-only.md"]],
      ] as const) {
        const res = await handler.list(new Request("http://test/x"), session.id, ctx);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { tree: Array<{ path: string }> };
        expect(body.tree.map((file) => file.path)).toEqual([...expectedPaths]);
      }

      await expect(handler.list(new Request("http://test/x"), session.id, anonymousCtx())).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
      for (const ctx of [authCtx("user-2", "team-1"), authCtx("user-3", "team-3")]) {
        await expect(handler.list(new Request("http://test/x"), session.id, ctx)).rejects.toThrow(/access/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("list preserves invalid and missing session errors", async () => {
    const session = makeSession({ cwdPath: join(tmpdir(), "unused-cwd") });
    const handler = createAgentCwdHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
    );

    await expect(handler.list(new Request("http://test/x"), "nope", authCtx())).rejects.toBeInstanceOf(ValidationError);
    await expect(handler.list(new Request("http://test/x"), randomUUID(), authCtx())).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test("write requires project edit access and returns durable identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-auth-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(
        session,
        {},
        {
          projectId: "proj-1",
          projectVisibility: "private",
          collaborators: {
            "editor-1": "editor",
            "viewer-1": "viewer",
          },
        },
      );
      const syncPaths: string[] = [];
      const syncBodies: string[] = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => {
            syncPaths.push(input.path);
            syncBodies.push(Buffer.from(input.bytes).toString("utf-8"));
            return durableCommit(input.path);
          },
        },
      );

      for (const [ctx, body] of [
        [authCtx(), "# Owner"],
        [authCtx("editor-1", "team-1"), "# Editor"],
        [{ ...authCtx("admin-1", "admin-team"), userRole: "admin" as const }, "# Admin"],
      ] as const) {
        const res = await handler.write(
          new Request("http://test/x", { method: "PUT", body }),
          session.id,
          "design.md",
          ctx,
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          ok: true,
          path: "design.md",
          size: body.length,
          persistence: "durable",
          durable_file_id: "33333333-3333-4333-8333-333333333333",
          durable_version_id: "44444444-4444-4444-8444-444444444444",
          durable_version_number: 7,
        });
      }

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Same-team outsider" }),
          session.id,
          "design.md",
          authCtx("user-2", "team-1"),
        ),
      ).rejects.toThrow(/edit access/);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Viewer" }),
          session.id,
          "design.md",
          authCtx("viewer-1", "team-1"),
        ),
      ).rejects.toThrow(/edit access/);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Unrelated" }),
          session.id,
          "design.md",
          authCtx("user-3", "team-3"),
        ),
      ).rejects.toThrow(/access/);
      expect(syncPaths).toEqual(["design.md", "design.md", "design.md"]);
      expect(syncBodies).toEqual(["# Owner", "# Editor", "# Admin"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write publishes project_file_ready only after the durable commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-ready-event-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      const published: Array<{ projectId: string; event: Parameters<ProjectEventBus["publish"]>[1] }> = [];
      const projectEvents: Pick<ProjectEventBus, "publish"> = {
        publish: async (projectId, event) => {
          expect(pool.commitCount).toBe(1);
          published.push({ projectId, event });
        },
      };
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
          projectEvents,
        },
      );

      const response = await handler.write(
        new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
        session.id,
        "design.md",
        authCtx(),
      );

      expect(response.status).toBe(200);
      expect(published).toEqual([
        {
          projectId: "proj-1",
          event: {
            type: "project_file_ready",
            payload: {
              task_id: session.task_id,
              session_id: session.id,
              paths: ["design.md"],
            },
          },
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write remains successful when the post-commit project hint cannot publish", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-ready-event-failure-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1" });
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
          projectEvents: {
            publish: async () => {
              throw new Error("redis unavailable");
            },
          },
        },
      );

      const response = await handler.write(
        new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
        session.id,
        "design.md",
        authCtx(),
      );

      expect(response.status).toBe(200);
      expect(await readFile(join(cwd, "design.md"), "utf-8")).toBe("# Candidate");
      expect(pool.commitCount).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write restores original host bytes when exact durable sync fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-rollback-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {}, { projectId: "proj-1" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async () => {
            throw new Error("storage unavailable");
          },
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_SYNC_FAILED,
        statusCode: 500,
      });
      expect(await readFile(join(cwd, "design.md"), "utf-8")).toBe("# Original");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write preserves candidate host bytes and reports partial commit when COMMIT outcome is unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-commit-rollback-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "design.md"), "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {}, { projectId: "proj-1", failCommit: true }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_PARTIAL_COMMIT,
        statusCode: 500,
      });
      expect(await readFile(join(cwd, "design.md"), "utf-8")).toBe("# Candidate");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("write reports an explicit partial commit when host restoration fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-partial-"));
    try {
      const cwd = join(root, "cwd");
      const target = join(cwd, "design.md");
      await mkdir(cwd, { recursive: true });
      await writeFile(target, "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {}, { projectId: "proj-1" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async () => {
            throw new Error("storage unavailable");
          },
          removeWorkspaceFileAt: async () => {
            throw new Error("disk read-only");
          },
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_PARTIAL_COMMIT,
        statusCode: 500,
      });
      expect(await readFile(target, "utf-8")).toBe("# Candidate");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("failed durable sync never rolls back over a newer shared-cwd write", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-newer-leaf-"));
    try {
      const cwd = join(root, "cwd");
      const target = join(cwd, "design.md");
      await mkdir(cwd, { recursive: true });
      await writeFile(target, "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {}, { projectId: "proj-1" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async () => {
            await writeFile(target, "# Newer sibling write", "utf-8");
            throw new Error("storage unavailable");
          },
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_PARTIAL_COMMIT,
        statusCode: 500,
      });
      expect(await readFile(target, "utf-8")).toBe("# Newer sibling write");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("failed durable sync never resurrects a concurrently deleted shared-cwd file", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-write-newer-delete-"));
    try {
      const cwd = join(root, "cwd");
      const target = join(cwd, "design.md");
      await mkdir(cwd, { recursive: true });
      await writeFile(target, "# Original", "utf-8");
      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {}, { projectId: "proj-1" }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async () => {
            await rm(target);
            throw new Error("storage unavailable");
          },
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
          session.id,
          "design.md",
          authCtx(),
        ),
      ).rejects.toMatchObject({
        code: SESSION_FILE_PARTIAL_COMMIT,
        statusCode: 500,
      });
      await expect(readFile(target, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("task owner can update file share visibility", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-share-update-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>share</h1>", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session);
      const scheduled: Array<[string, string]> = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (sessionId, file) => scheduled.push([sessionId, file]),
      );

      const req = new Request("http://test/x", { method: "PATCH", body: JSON.stringify({ visibility: "public" }) });
      const res = await handler.updateShare(req, session.id, "index.html", authCtx());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ path: "index.html", visibility: "public" });
      expect(pool.shareVisibility["index.html"]).toBe("public");
      expect(scheduled).toEqual([[session.id, "index.html"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("non-public share does not schedule an OG screenshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-share-team-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>share</h1>", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session);
      const scheduled: Array<[string, string]> = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (sessionId, file) => scheduled.push([sessionId, file]),
      );

      const req = new Request("http://test/x", { method: "PATCH", body: JSON.stringify({ visibility: "team" }) });
      const res = await handler.updateShare(req, session.id, "index.html", authCtx());
      expect(res.status).toBe(200);
      expect(scheduled).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("cwd handler platform path boundary", () => {
  test("hides every context from reads while allowing own-context writes and shared CRUD", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-context-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, ".context/current-chat"), { recursive: true });
      await mkdir(join(cwd, ".context/sibling-chat"), { recursive: true });
      await writeFile(join(cwd, ".context/current-chat/notes.md"), "# Own", "utf-8");
      await writeFile(join(cwd, ".context/sibling-chat/notes.md"), "# Sibling", "utf-8");
      await writeFile(join(cwd, "deliverable.md"), "# Shared", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, {}, { projectId: "proj-1", chatContextSlug: "current-chat" });
      const scheduled: Array<[string, string]> = [];
      const published: Array<{ projectId: string; type: string }> = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (scheduledSessionId, file) => scheduled.push([scheduledSessionId, file]),
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
          projectEvents: {
            publish: async (projectId, event) => {
              published.push({ projectId, type: event.type });
            },
          },
        },
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, ".context/sibling-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.download(new Request("http://test/x"), session.id, ".context/sibling-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.getShare(new Request("http://test/x"), session.id, ".context/sibling-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.updateShare(
          new Request("http://test/x", {
            method: "PATCH",
            body: JSON.stringify({ visibility: "public" }),
          }),
          session.id,
          ".context/sibling-chat/notes.md",
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Replaced" }),
          session.id,
          ".context/sibling-chat/notes.md",
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);

      await expect(
        handler.read(new Request("http://test/x"), session.id, ".context/current-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.download(new Request("http://test/x"), session.id, ".context/current-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.getShare(new Request("http://test/x"), session.id, ".context/current-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.updateShare(
          new Request("http://test/x", {
            method: "PATCH",
            body: JSON.stringify({ visibility: "public" }),
          }),
          session.id,
          ".context/current-chat/notes.md",
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(
        (
          await handler.write(
            new Request("http://test/x", { method: "PUT", body: "# Updated own" }),
            session.id,
            ".context/current-chat/notes.md",
            authCtx(),
          )
        ).status,
      ).toBe(200);
      expect(await readFile(join(cwd, ".context/current-chat/notes.md"), "utf-8")).toBe("# Updated own");
      expect(published).toEqual([]);

      expect(
        await (await handler.read(new Request("http://test/x"), session.id, "deliverable.md", authCtx())).text(),
      ).toBe("# Shared");
      expect(
        (
          await handler.write(
            new Request("http://test/x", { method: "PUT", body: "# Updated shared" }),
            session.id,
            "deliverable.md",
            authCtx(),
          )
        ).status,
      ).toBe(200);
      expect(await readFile(join(cwd, "deliverable.md"), "utf-8")).toBe("# Updated shared");
      expect(published).toEqual([{ projectId: "proj-1", type: "project_file_ready" }]);
      expect(
        await (await handler.download(new Request("http://test/x"), session.id, "deliverable.md", authCtx())).text(),
      ).toBe("# Updated shared");
      expect(scheduled).toEqual([]);
      const list = (await (await handler.list(new Request("http://test/x"), session.id, authCtx())).json()) as {
        tree: Array<{ path: string }>;
      };
      expect(list.tree.map((file) => file.path)).toEqual(["deliverable.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("own-context write stays host-only with the production sync dependency", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-own-write-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, ".context/current-chat"), { recursive: true });
      await writeFile(join(cwd, ".context/current-chat/notes.md"), "# Original", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(
        session,
        {},
        {
          projectId: "proj-1",
          chatContextSlug: "current-chat",
        },
      );
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
      );

      const response = await handler.write(
        new Request("http://test/x", { method: "PUT", body: "# Platform state" }),
        session.id,
        ".context/current-chat/notes.md",
        authCtx(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        path: ".context/current-chat/notes.md",
        size: 16,
        mtime_ms: expect.any(Number),
        persistence: "workspace_only",
      });
      expect(await readFile(join(cwd, ".context/current-chat/notes.md"), "utf-8")).toBe("# Platform state");
      expect(pool.commitCount).toBe(1);
      expect(pool.projectFiles).toEqual({});
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("denies direct provider-state read, download, and write", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-provider-"));
    try {
      const cwd = join(root, "cwd");
      const providerPaths = [
        ".claude/settings.json",
        ".codex/config.toml",
        ".codex-home/config.toml",
        ".cursor/session.json",
        ".opencode/state.json",
        ".session.jsonl",
        ".session.json",
        ".claude.lock",
        ".context/current-chat/.codex/session.json",
      ];
      for (const path of providerPaths) {
        await mkdir(join(cwd, path, ".."), { recursive: true });
        await writeFile(join(cwd, path), "private-state", "utf-8");
      }

      const session = makeSession({ cwdPath: cwd });
      const scheduled: Array<[string, string]> = [];
      const handler = createAgentCwdHandler(
        new FakeAccessPool(
          session,
          {},
          {
            projectId: "proj-1",
            chatContextSlug: "current-chat",
          },
        ) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (scheduledSessionId, file) => scheduled.push([scheduledSessionId, file]),
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      for (const path of providerPaths) {
        await expect(handler.read(new Request("http://test/x"), session.id, path, authCtx())).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(
          handler.download(new Request("http://test/x"), session.id, path, authCtx()),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.getShare(new Request("http://test/x"), session.id, path, authCtx()),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.updateShare(
            new Request("http://test/x", {
              method: "PATCH",
              body: JSON.stringify({ visibility: "public" }),
            }),
            session.id,
            path,
            authCtx(),
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.write(
            new Request("http://test/x", { method: "PUT", body: "overwrite" }),
            session.id,
            path,
            authCtx(),
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);
      }
      expect(scheduled).toEqual([]);
      const list = (await (await handler.list(new Request("http://test/x"), session.id, authCtx())).json()) as {
        tree: Array<{ path: string }>;
      };
      expect(list.tree).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("denies a legacy task-mode chat's provider state on every file route, aliases included", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-legacy-provider-"));
    try {
      // A legacy task-mode chat's own tree: every provider's state sits below one root in it.
      const cwd = join(root, "artifacts", randomUUID());
      const statePaths = [
        `${LEGACY_PROVIDER_STATE_ROOT}/opencode/xdg/data/opencode/auth.json`,
        `${LEGACY_PROVIDER_STATE_ROOT}/claude/.credentials.json`,
        `${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`,
      ];
      for (const path of statePaths) {
        await mkdir(join(cwd, path, ".."), { recursive: true });
        await writeFile(join(cwd, path), "private-state", "utf-8");
      }
      await writeFile(join(cwd, "deliverable.md"), "# Shared", "utf-8");
      // A case-variant directory alias: Linux file systems are case-sensitive, so it is
      // a distinct name that only reaches the state through its canonical target.
      await symlink(LEGACY_PROVIDER_STATE_ROOT, join(cwd, ".Somic-Provider-State"));
      const requestedPaths = [
        ...statePaths,
        `./x/../${LEGACY_PROVIDER_STATE_ROOT}/claude/.credentials.json`,
        ".Somic-Provider-State/codex/auth.json",
        ".Somic-Provider-State/opencode/xdg/data/opencode/auth.json",
      ];

      const session = makeSession({ cwdPath: cwd });
      const scheduled: Array<[string, string]> = [];
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, Object.fromEntries(requestedPaths.map((path) => [path, "public" as const])), {
          projectId: "proj-1",
          chatContextSlug: null,
        }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (scheduledSessionId, file) => scheduled.push([scheduledSessionId, file]),
        undefined,
        { syncWorkspaceFile: async (_pool, input) => durableCommit(input.path) },
      );

      for (const path of requestedPaths) {
        await expect(handler.read(new Request("http://test/x"), session.id, path, authCtx())).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(
          handler.read(new Request("http://test/x"), session.id, path, anonymousCtx()),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.download(new Request("http://test/x"), session.id, path, authCtx()),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.getShare(new Request("http://test/x"), session.id, path, authCtx()),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.updateShare(
            new Request("http://test/x", { method: "PATCH", body: JSON.stringify({ visibility: "public" }) }),
            session.id,
            path,
            authCtx(),
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          handler.write(
            new Request("http://test/x", { method: "PUT", body: "overwrite" }),
            session.id,
            path,
            authCtx(),
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);
      }
      for (const path of statePaths) expect(await readFile(join(cwd, path), "utf-8")).toBe("private-state");
      expect(scheduled).toEqual([]);

      expect(
        await (await handler.read(new Request("http://test/x"), session.id, "deliverable.md", authCtx())).text(),
      ).toBe("# Shared");
      expect(
        await (await handler.download(new Request("http://test/x"), session.id, "deliverable.md", authCtx())).text(),
      ).toBe("# Shared");
      const list = (await (await handler.list(new Request("http://test/x"), session.id, authCtx())).json()) as {
        tree: Array<{ path: string }>;
      };
      expect(list.tree.map((file) => file.path)).toEqual(["deliverable.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["own context", ".context/current-chat", "notes.md"],
    ["sibling context", ".context/sibling-chat", "notes.md"],
    ["provider state", ".codex", "config.toml"],
    ["legacy OpenCode state", `${LEGACY_PROVIDER_STATE_ROOT}/opencode/xdg/data/opencode`, "auth.json"],
    ["legacy Claude state", `${LEGACY_PROVIDER_STATE_ROOT}/claude`, ".credentials.json"],
  ])("denies a public-looking symlink resolved into %s", async (_label, protectedDir, fileName) => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-symlink-"));
    try {
      const cwd = join(root, "cwd");
      const targetDir = join(cwd, protectedDir);
      await mkdir(targetDir, { recursive: true });
      await mkdir(join(cwd, "references"), { recursive: true });
      await writeFile(join(targetDir, fileName), "private-state", "utf-8");
      await symlink(targetDir, join(cwd, "references/public"));
      const aliasPath = `references/public/${fileName}`;

      const session = makeSession({ cwdPath: cwd });
      const scheduled: Array<[string, string]> = [];
      const handler = createAgentCwdHandler(
        new FakeAccessPool(
          session,
          { [aliasPath]: "public" },
          {
            projectId: "proj-1",
            chatContextSlug: "current-chat",
          },
        ) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (scheduledSessionId, file) => scheduled.push([scheduledSessionId, file]),
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, aliasPath, anonymousCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.download(new Request("http://test/x"), session.id, aliasPath, authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.getShare(new Request("http://test/x"), session.id, aliasPath, authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.updateShare(
          new Request("http://test/x", {
            method: "PATCH",
            body: JSON.stringify({ visibility: "public" }),
          }),
          session.id,
          aliasPath,
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "overwrite" }),
          session.id,
          aliasPath,
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(scheduled).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a symlinked parent before creating directories outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-write-parent-"));
    try {
      const cwd = join(root, "cwd");
      const outside = join(root, "outside");
      await mkdir(join(cwd, "references"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(outside, join(cwd, "references/public"));

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(
          session,
          {},
          {
            projectId: "proj-1",
            chatContextSlug: "current-chat",
          },
        ) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "candidate" }),
          session.id,
          "references/public/new/deep/file.txt",
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(stat(join(outside, "new"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    { syncFails: false, expected: "candidate" },
    { syncFails: true, expected: "ordinary original" },
  ])("retains the validated parent across an ancestor swap and rollback", async ({ syncFails, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-write-parent-race-"));
    try {
      const cwd = join(root, "cwd");
      const publicParent = join(cwd, "references");
      const parkedParent = join(cwd, "references-parked");
      const siblingContext = join(cwd, ".context", "sibling-chat");
      await mkdir(publicParent, { recursive: true });
      await mkdir(siblingContext, { recursive: true });
      await writeFile(join(publicParent, "state.txt"), "ordinary original");
      await writeFile(join(siblingContext, "state.txt"), "sibling private");

      const session = makeSession({ cwdPath: cwd });
      let swapped = false;
      const handler = createAgentCwdHandler(
        new FakeAccessPool(
          session,
          {},
          {
            projectId: "proj-1",
            chatContextSlug: "current-chat",
          },
        ) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => {
            if (syncFails) throw new Error("storage unavailable");
            return durableCommit(input.path);
          },
          writeWorkspaceFileAt: async (parentFd, fileName, bytes) => {
            if (!swapped) {
              await rename(publicParent, parkedParent);
              await symlink(siblingContext, publicParent);
              swapped = true;
            }
            return writeFileInDirectoryAt(parentFd, fileName, bytes);
          },
        },
      );

      const write = handler.write(
        new Request("http://test/x", { method: "PUT", body: "candidate" }),
        session.id,
        "references/state.txt",
        authCtx(),
      );
      if (syncFails) {
        await expect(write).rejects.toMatchObject({ code: SESSION_FILE_SYNC_FAILED });
      } else {
        expect((await write).status).toBe(200);
      }

      expect(swapped).toBe(true);
      expect(await readFile(join(parkedParent, "state.txt"), "utf8")).toBe(expected);
      expect(await readFile(join(siblingContext, "state.txt"), "utf8")).toBe("sibling private");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    { syncFails: false, expected: "candidate" },
    { syncFails: true, expected: "ordinary original" },
  ])("atomically replaces a sibling hard link during candidate write and rollback", async ({ syncFails, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-write-hardlink-race-"));
    try {
      const cwd = join(root, "cwd");
      const target = join(cwd, "references", "state.txt");
      const sibling = join(cwd, ".context", "sibling-chat", "state.txt");
      await mkdir(join(cwd, "references"), { recursive: true });
      await mkdir(join(cwd, ".context", "sibling-chat"), { recursive: true });
      await writeFile(target, "ordinary original");
      await writeFile(sibling, "sibling private");

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(
          session,
          {},
          {
            projectId: "proj-1",
            chatContextSlug: "current-chat",
          },
        ) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => {
            if (syncFails) throw new Error("storage unavailable");
            return durableCommit(input.path);
          },
          writeWorkspaceFileAt: async (parentFd, fileName, bytes) => {
            await rm(target);
            await link(sibling, target);
            return writeFileInDirectoryAt(parentFd, fileName, bytes);
          },
        },
      );

      const write = handler.write(
        new Request("http://test/x", { method: "PUT", body: "candidate" }),
        session.id,
        "references/state.txt",
        authCtx(),
      );
      if (syncFails) {
        await expect(write).rejects.toMatchObject({ code: SESSION_FILE_SYNC_FAILED });
      } else {
        expect((await write).status).toBe(200);
      }

      expect(await readFile(target, "utf8")).toBe(expected);
      expect(await readFile(sibling, "utf8")).toBe("sibling private");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("denies and hides hard-linked files, including a public sibling-context alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-hardlink-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, ".context/sibling-chat"), { recursive: true });
      await mkdir(join(cwd, "references"), { recursive: true });
      await writeFile(join(cwd, ".context/sibling-chat/secret.txt"), "private-state", "utf-8");
      const aliasPath = "references/public.txt";
      await link(join(cwd, ".context/sibling-chat/secret.txt"), join(cwd, aliasPath));
      await writeFile(join(cwd, "ordinary.txt"), "ordinary", "utf-8");
      await link(join(cwd, "ordinary.txt"), join(cwd, "references/ordinary-copy.txt"));

      const session = makeSession({ cwdPath: cwd });
      const scheduled: Array<[string, string]> = [];
      const handler = createAgentCwdHandler(
        new FakeAccessPool(
          session,
          { [aliasPath]: "public" },
          {
            projectId: "proj-1",
            chatContextSlug: "current-chat",
          },
        ) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        (scheduledSessionId, file) => scheduled.push([scheduledSessionId, file]),
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, aliasPath, anonymousCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        handler.download(new Request("http://test/x"), session.id, aliasPath, authCtx()),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        handler.getShare(new Request("http://test/x"), session.id, aliasPath, authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.updateShare(
          new Request("http://test/x", {
            method: "PATCH",
            body: JSON.stringify({ visibility: "public" }),
          }),
          session.id,
          aliasPath,
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "overwrite" }),
          session.id,
          aliasPath,
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.read(new Request("http://test/x"), session.id, "ordinary.txt", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      const list = (await (await handler.list(new Request("http://test/x"), session.id, authCtx())).json()) as {
        tree: Array<{ path: string }>;
      };
      expect(list.tree).toEqual([]);
      expect(scheduled).toEqual([]);
      expect(await readFile(join(cwd, ".context/sibling-chat/secret.txt"), "utf-8")).toBe("private-state");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("missing persisted slug fails closed only for context access", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-platform-legacy-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(join(cwd, ".context/current-chat"), { recursive: true });
      await writeFile(join(cwd, ".context/current-chat/notes.md"), "# Context", "utf-8");
      await writeFile(join(cwd, "deliverable.md"), "# Shared", "utf-8");

      const session = makeSession({ cwdPath: cwd });
      const handler = createAgentCwdHandler(
        new FakeAccessPool(session, {}, { projectId: "proj-1", chatContextSlug: null }) as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        undefined,
        {
          syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
        },
      );

      await expect(
        handler.read(new Request("http://test/x"), session.id, ".context/current-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.download(new Request("http://test/x"), session.id, ".context/current-chat/notes.md", authCtx()),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "# Replaced" }),
          session.id,
          ".context/current-chat/notes.md",
          authCtx(),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(
        await (await handler.read(new Request("http://test/x"), session.id, "deliverable.md", authCtx())).text(),
      ).toBe("# Shared");
      expect(
        (
          await handler.write(
            new Request("http://test/x", { method: "PUT", body: "# Updated" }),
            session.id,
            "deliverable.md",
            authCtx(),
          )
        ).status,
      ).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("cwd handler on a project on its project VM", () => {
  const PROJECT = "proj-1";
  const mirrored: string[][] = [];
  let fake = createFakeProjectDriveAccess({ bootstrapped: true });

  beforeEach(() => {
    mirrored.length = 0;
    fake = createFakeProjectDriveAccess({ bootstrapped: true });
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async (projectId) => projectId === PROJECT,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async ({ paths }) => {
        mirrored.push([...paths]);
      },
      proxyOrigin: "https://worker.somic.test",
    });
  });
  afterEach(() => configureDriveWriteThrough(null));

  /** `privateTree`: a legacy chat of the project that kept its own task folder. */
  async function driveSetup(shares: Record<string, "private" | "team" | "public"> = {}, privateTree = false) {
    const root = await mkdtemp(join(tmpdir(), "cwd-drive-project-"));
    const cwd = privateTree ? join(root, "tasks", "task-1") : join(root, "projects", PROJECT);
    await mkdir(cwd, { recursive: true });
    const session = makeSession({ cwdPath: cwd });
    const pool = new FakeAccessPool(session, shares, { projectId: PROJECT });
    const encode = (text: string) => new TextEncoder().encode(text);
    const blobs: Record<string, Uint8Array> = {
      "teams/t/logo-v1.png": encode("PNG-bytes"),
      "teams/t/index-v2.html": encode("<h1>current</h1>"),
    };
    // An upload row (only source_path, no read provenance) and an agent-written mirror row.
    pool.driveFiles["assets/logo.png"] = { storage_path: "teams/t/logo-v1.png", mime_type: "image/png", size: 9 };
    pool.driveFiles["index.html"] = { storage_path: "teams/t/index-v2.html", mime_type: "text/html", size: 16 };
    const handler = createAgentCwdHandler(
      pool as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
      undefined,
      new FakeStorage(blobs) as unknown as StorageDriver,
    );
    return { root, cwd, session, pool, handler };
  }

  test("a legacy private-tree chat of a Drive project reads and lists its own folder, never the project's files", async () => {
    const { root, cwd, session, handler } = await driveSetup({ "index.html": "public" }, true);
    try {
      await writeFile(join(cwd, "index.html"), "<h1>private chat</h1>", "utf-8");
      const page = await handler.read(new Request("http://test/x"), session.id, "index.html", authCtx());
      expect(await page.text()).toBe("<h1>private chat</h1>");
      const download = await handler.download(new Request("http://test/x"), session.id, "index.html", authCtx());
      expect(await download.text()).toBe("<h1>private chat</h1>");
      const list = (await (await handler.list(new Request("http://test/x"), session.id, authCtx())).json()) as {
        tree: Array<{ path: string }>;
      };
      expect(list.tree.map((file) => file.path)).toEqual(["index.html"]);
      expect(fake.state.openInputs).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an upload and an agent-written page both read 200 from Files, with no host copy", async () => {
    const { root, session, handler } = await driveSetup();
    try {
      const logo = await handler.read(new Request("http://test/x"), session.id, "assets/logo.png", authCtx());
      expect(logo.status).toBe(200);
      expect(await logo.text()).toBe("PNG-bytes");
      const page = await handler.read(new Request("http://test/x"), session.id, "index.html", authCtx());
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("<h1>current</h1>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a Drive project's page, image and download all carry the sandbox CSP", async () => {
    const { root, session, handler } = await driveSetup();
    try {
      const responses = [
        await handler.read(new Request("http://test/x"), session.id, "index.html", authCtx()),
        await handler.read(new Request("http://test/x"), session.id, "assets/logo.png", authCtx()),
        await handler.download(new Request("http://test/x"), session.id, "index.html", authCtx()),
      ];
      for (const res of responses) {
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(res.headers.get("Content-Security-Policy")).toBe(ARTIFACT_SANDBOX_CSP);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a stale host copy is never served: read, download and list answer from Files", async () => {
    const { root, cwd, session, handler } = await driveSetup();
    try {
      await writeFile(join(cwd, "index.html"), "<h1>stale host</h1>", "utf-8");
      await writeFile(join(cwd, "host-only.txt"), "gone from the Drive", "utf-8");

      const page = await handler.read(new Request("http://test/x"), session.id, "index.html", authCtx());
      expect(await page.text()).toBe("<h1>current</h1>");
      const download = await handler.download(new Request("http://test/x"), session.id, "index.html", authCtx());
      expect(download.headers.get("Content-Disposition")).toBe('attachment; filename="index.html"');
      expect(await download.text()).toBe("<h1>current</h1>");
      const list = (await (await handler.list(new Request("http://test/x"), session.id, authCtx())).json()) as {
        tree: Array<{ path: string }>;
      };
      expect(list.tree.map((file) => file.path)).toEqual(["assets/logo.png", "index.html"]);
      await expectMissReason(
        handler.read(new Request("http://test/x"), session.id, "host-only.txt", authCtx()),
        AGENT_CWD_MISS_REASONS.notInProjectFiles,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("a file Files has not mirrored yet", () => {
    const PNG = "fresh-png-bytes";

    async function plantOnDrive(path: string, bytes: Uint8Array | string): Promise<void> {
      const lease = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
      await lease.writeFile(path, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
      await lease.release();
      fake.state.openInputs.length = 0;
    }

    test("is read straight off the awake project computer, with the Files headers and no wake", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        await plantOnDrive("images/new.png", PNG);
        const res = await handler.read(new Request("http://test/x"), session.id, "images/new.png", authCtx());
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(PNG);
        expect(res.headers.get("Content-Type")).toBe("image/png");
        expect(res.headers.get("Content-Length")).toBe(String(PNG.length));
        expect(res.headers.get("Accept-Ranges")).toBe("bytes");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(res.headers.get("Content-Security-Policy")).toBe(ARTIFACT_SANDBOX_CSP);
        expect(fake.state.openInputs).toHaveLength(1);
        expect(fake.state.openInputs[0]).toMatchObject({ projectId: PROJECT, reason: "file_read", ifAwake: true });
        expect(fake.state.openInputs[0]?.slotWaitSignal).toBeInstanceOf(AbortSignal);
        expect(fake.state.openLeases).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("answers a byte range and a download from the Drive bytes", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        await plantOnDrive("images/new.png", PNG);
        const ranged = await handler.read(
          new Request("http://test/x", { headers: { Range: "bytes=6-8" } }),
          session.id,
          "images/new.png",
          authCtx(),
        );
        expect(ranged.status).toBe(206);
        expect(ranged.headers.get("Content-Range")).toBe(`bytes 6-8/${PNG.length}`);
        expect(ranged.headers.get("Content-Length")).toBe("3");
        expect(await ranged.text()).toBe("png");
        const unsatisfiable = await handler.read(
          new Request("http://test/x", { headers: { Range: "bytes=99-" } }),
          session.id,
          "images/new.png",
          authCtx(),
        );
        expect(unsatisfiable.status).toBe(416);
        const download = await handler.download(new Request("http://test/x"), session.id, "images/new.png", authCtx());
        expect(download.headers.get("Content-Disposition")).toBe('attachment; filename="new.png"');
        expect(await download.text()).toBe(PNG);
        expect(fake.state.openLeases).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a sleeping project computer is never woken: the read keeps the Files miss", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        await plantOnDrive("images/new.png", PNG);
        fake.state.unavailable = true;
        await expectMissReason(
          handler.read(new Request("http://test/x"), session.id, "images/new.png", authCtx()),
          AGENT_CWD_MISS_REASONS.notInProjectFiles,
        );
        expect(fake.state.openInputs).toHaveLength(1);
        expect(fake.state.openInputs[0]?.ifAwake).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a busy or draining project computer keeps the Files miss", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        await plantOnDrive("images/new.png", PNG);
        for (const state of ["busy", "draining"] as const) {
          fake.state.busy = state === "busy";
          fake.state.draining = state === "draining";
          await expectMissReason(
            handler.read(new Request("http://test/x"), session.id, "images/new.png", authCtx()),
            AGENT_CWD_MISS_REASONS.notInProjectFiles,
          );
        }
        expect(fake.state.openLeases).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a file over the inline read cap, an ignored path or a path through a link keeps the Files miss", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        await plantOnDrive("images/huge.png", new Uint8Array(PROJECT_DRIVE_INLINE_READ_MAX_BYTES + 1));
        await plantOnDrive("somic.runtime.json", JSON.stringify({ ignore: ["scratch/"] }));
        await plantOnDrive("scratch/new.png", PNG);
        fake.plantSymlink(PROJECT, "linked");
        for (const path of ["images/huge.png", "scratch/new.png", "linked/new.png", "images/absent.png"]) {
          await expectMissReason(
            handler.read(new Request("http://test/x"), session.id, path, authCtx()),
            AGENT_CWD_MISS_REASONS.notInProjectFiles,
          );
        }
        expect(fake.state.openLeases).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a conditional save of a Drive-only read checks the Drive copy the read served", async () => {
      const { root, session, pool } = await driveSetup();
      try {
        await plantOnDrive("pages/new.html", "<h1>agent</h1>");
        const synced: string[] = [];
        const handler = createAgentCwdHandler(
          pool as unknown as PgPool,
          new FakeStore(session) as unknown as AgentSessionStore,
          undefined,
          new FakeStorage({}) as unknown as StorageDriver,
          {
            syncWorkspaceFile: async (_pool, input) => {
              synced.push(new TextDecoder().decode(input.bytes));
              return durableCommit(input.path);
            },
          },
        );
        const read = await handler.read(new Request("http://test/x"), session.id, "pages/new.html", authCtx());
        const readHash = `"${fileContentHash(new Uint8Array(await read.arrayBuffer()))}"`;
        const put = (ifMatch: string, body: string) =>
          handler.write(
            new Request("http://test/x", { method: "PUT", body, headers: { "If-Match": ifMatch } }),
            session.id,
            "pages/new.html",
            authCtx(),
          );
        const onDrive = () => new TextDecoder().decode(fake.fileBytes(PROJECT, "pages/new.html") ?? new Uint8Array());

        const stale = `"${fileContentHash(new TextEncoder().encode("<h1>older</h1>"))}"`;
        await expect(put(stale, "<h1>lost</h1>")).rejects.toMatchObject({
          code: SESSION_FILE_CHANGED,
          statusCode: 412,
        });
        expect(synced).toEqual([]);
        expect(onDrive()).toBe("<h1>agent</h1>");

        expect((await put(readHash, "<h1>mine</h1>")).status).toBe(200);
        expect(synced).toEqual(["<h1>mine</h1>"]);
        expect(onDrive()).toBe("<h1>mine</h1>");
        expect(fake.state.openLeases).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a conditional save of a Drive-only read refuses once the agent changed the Drive file", async () => {
      const { root, session, pool } = await driveSetup();
      try {
        await plantOnDrive("pages/new.html", "<h1>agent</h1>");
        const handler = createAgentCwdHandler(
          pool as unknown as PgPool,
          new FakeStore(session) as unknown as AgentSessionStore,
          undefined,
          new FakeStorage({}) as unknown as StorageDriver,
          { syncWorkspaceFile: async (_pool, input) => durableCommit(input.path) },
        );
        const read = await handler.read(new Request("http://test/x"), session.id, "pages/new.html", authCtx());
        const readHash = `"${fileContentHash(new Uint8Array(await read.arrayBuffer()))}"`;
        await plantOnDrive("pages/new.html", "<h1>agent, again</h1>");
        await expect(
          handler.write(
            new Request("http://test/x", { method: "PUT", body: "<h1>mine</h1>", headers: { "If-Match": readHash } }),
            session.id,
            "pages/new.html",
            authCtx(),
          ),
        ).rejects.toMatchObject({ code: SESSION_FILE_CHANGED, statusCode: 412 });
        expect(new TextDecoder().decode(fake.fileBytes(PROJECT, "pages/new.html") ?? new Uint8Array())).toBe(
          "<h1>agent, again</h1>",
        );
        expect(pool.commitCount).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("before the Drive is bootstrapped a Files miss is never read off the Drive", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        fake = createFakeProjectDriveAccess({ bootstrapped: false });
        configureDriveWriteThrough({
          access: fake.access,
          isProjectOnDrive: async (projectId) => projectId === PROJECT,
          holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
          refreshMirror: async () => {},
          proxyOrigin: "https://worker.somic.test",
        });
        await plantOnDrive("images/new.png", PNG);
        await expectMissReason(
          handler.read(new Request("http://test/x"), session.id, "images/new.png", authCtx()),
          AGENT_CWD_MISS_REASONS.notInProjectFiles,
        );
        expect(fake.state.openInputs).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a file Files already holds never touches the project computer", async () => {
      const { root, session, handler } = await driveSetup();
      try {
        await plantOnDrive("assets/logo.png", "drive-bytes");
        const res = await handler.read(new Request("http://test/x"), session.id, "assets/logo.png", authCtx());
        expect(await res.text()).toBe("PNG-bytes");
        expect(fake.state.openInputs).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("a gallery submission freezes the current Files bytes, not the stale host copy", async () => {
    const { root, cwd, session, handler } = await driveSetup({ "index.html": "public" });
    try {
      await writeFile(join(cwd, "index.html"), "<h1>stale host</h1>", "utf-8");
      const source = createSessionGalleryPreflightSource(handler, session.id);
      expect(await source.readText("index.html")).toBe("<h1>current</h1>");
      const logo = await source.readBytes("assets/logo.png");
      expect(new TextDecoder().decode(logo ?? new Uint8Array())).toBe("PNG-bytes");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a shared Drive page shares what its current Files copy loads", async () => {
    const root = await mkdtemp(join(tmpdir(), "cwd-drive-page-loads-"));
    try {
      const cwd = join(root, "projects", PROJECT);
      await mkdir(cwd, { recursive: true });
      const session = makeSession({ cwdPath: cwd });
      const pool = new FakeAccessPool(session, { "pages/social.html": "public" }, { projectId: PROJECT });
      const encode = (text: string) => new TextEncoder().encode(text);
      const page = '<link rel="stylesheet" href="../assets/site.css"><img src="../images/hero.webp">';
      pool.driveFiles["pages/social.html"] = {
        storage_path: "teams/t/social.html",
        mime_type: "text/html",
        size: page.length,
      };
      pool.driveFiles["assets/site.css"] = { storage_path: "teams/t/site.css", mime_type: "text/css", size: 9 };
      pool.driveFiles["images/hero.webp"] = { storage_path: "teams/t/hero.webp", mime_type: "image/webp", size: 10 };
      pool.driveFiles["images/other.webp"] = { storage_path: "teams/t/other.webp", mime_type: "image/webp", size: 10 };
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({
          "teams/t/social.html": encode(page),
          "teams/t/site.css": encode("body {  }"),
          "teams/t/hero.webp": encode("WEBP-bytes"),
          "teams/t/other.webp": encode("WEBP-other"),
        }) as unknown as StorageDriver,
      );
      const read = (path: string) => handler.read(new Request("http://test/x"), session.id, path, anonymousCtx());

      expect(await (await read("images/hero.webp")).text()).toBe("WEBP-bytes");
      expect((await read("assets/site.css")).status).toBe(200);
      await expect(read("images/other.webp")).rejects.toThrow(/Authentication required/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional PUT on a Drive project compares the live Files copy and refuses a stale read", async () => {
    const { root, session, pool } = await driveSetup();
    try {
      // The Drive holds other bytes than Files (another chat's write the mirror has not brought over yet).
      const lease = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
      await lease.writeFile("index.html", new TextEncoder().encode("<h1>agent</h1>"));
      await lease.release();
      const synced: string[] = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({
          "teams/t/index-v2.html": new TextEncoder().encode("<h1>current</h1>"),
        }) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => {
            synced.push(new TextDecoder().decode(input.bytes));
            return durableCommit(input.path);
          },
        },
      );
      const put = (ifMatch: string) =>
        handler.write(
          new Request("http://test/x", { method: "PUT", body: "<h1>mine</h1>", headers: { "If-Match": ifMatch } }),
          session.id,
          "index.html",
          authCtx(),
        );

      // A Files text-editor save serializes on the row: the check waits for it.
      const rowLocks: unknown[] = [];
      const query = pool.query.bind(pool);
      pool.query = (async (sql: string, params: unknown[]) => {
        if (!sql.includes("FROM project_files WHERE id = $1 FOR UPDATE")) return query(sql, params);
        rowLocks.push(params[0]);
        return { rows: [], rowCount: 1 };
      }) as typeof pool.query;

      // A read of the Drive's bytes is stale against Files: refused by the Files
      // check, before the Files write and the Drive placement.
      await expect(put(`"${fileContentHash(new TextEncoder().encode("<h1>agent</h1>"))}"`)).rejects.toMatchObject({
        code: SESSION_FILE_CHANGED,
        statusCode: 412,
      });
      expect(synced).toEqual([]);
      expect(pool.commitCount).toBe(0);
      expect(rowLocks).toHaveLength(1);
      expect(new TextDecoder().decode(fake.fileBytes(PROJECT, "index.html") ?? new Uint8Array())).toBe(
        "<h1>agent</h1>",
      );

      // Once the Drive holds the Files copy again, a read of it lands on both.
      const caughtUp = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
      await caughtUp.writeFile("index.html", new TextEncoder().encode("<h1>current</h1>"));
      await caughtUp.release();
      expect((await put(`"${fileContentHash(new TextEncoder().encode("<h1>current</h1>"))}"`)).status).toBe(200);
      expect(synced).toEqual(["<h1>mine</h1>"]);
      expect(new TextDecoder().decode(fake.fileBytes(PROJECT, "index.html") ?? new Uint8Array())).toBe("<h1>mine</h1>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /** Conditional saves over a Drive file: Files holds `<h1>current</h1>`; the Drive holds `onDrive`. */
  async function conditionalDriveSave(
    onDrive: string | null,
    options: { owed?: boolean; driveFiles?: Record<string, string>; olderVersions?: string[] } = {},
  ) {
    const { root, session, pool } = await driveSetup();
    if (options.owed) pool.owedDrivePaths.add("index.html");
    pool.driveVersionDigests["index.html"] = ["<h1>current</h1>", ...(options.olderVersions ?? [])].map((text) =>
      fileContentHash(new TextEncoder().encode(text)),
    );
    const lease = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
    const planted = { ...options.driveFiles, ...(onDrive !== null && { "index.html": onDrive }) };
    for (const [path, text] of Object.entries(planted)) await lease.writeFile(path, new TextEncoder().encode(text));
    await lease.release();
    const synced: string[] = [];
    const handler = createAgentCwdHandler(
      pool as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
      undefined,
      new FakeStorage({
        "teams/t/index-v2.html": new TextEncoder().encode("<h1>current</h1>"),
      }) as unknown as StorageDriver,
      {
        syncWorkspaceFile: async (_pool, input) => {
          synced.push(new TextDecoder().decode(input.bytes));
          return durableCommit(input.path);
        },
      },
    );
    const save = () =>
      handler.write(
        new Request("http://test/x", {
          method: "PUT",
          body: "<h1>mine</h1>",
          headers: { "If-Match": `"${fileContentHash(new TextEncoder().encode("<h1>current</h1>"))}"` },
        }),
        session.id,
        "index.html",
        authCtx(),
      );
    const onDriveNow = () => new TextDecoder().decode(fake.fileBytes(PROJECT, "index.html") ?? new Uint8Array());
    return { root, pool, synced, save, onDriveNow };
  }

  test("a conditional PUT refuses, and keeps, a newer Drive file another chat wrote before Files mirrored it", async () => {
    const { root, pool, save, onDriveNow } = await conditionalDriveSave("<h1>agent, not mirrored yet</h1>");
    try {
      await expect(save()).rejects.toMatchObject({ code: SESSION_FILE_CHANGED, statusCode: 412 });
      expect(onDriveNow()).toBe("<h1>agent, not mirrored yet</h1>");
      expect(pool.commitCount).toBe(0);
      // The refused path is refreshed, so the caller's next read sees the Drive's bytes.
      expect(mirrored).toEqual([["index.html"]]);
      expect(fake.paths(PROJECT)).toEqual(["index.html"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional PUT replaces a Drive file that still holds the bytes the caller read", async () => {
    const { root, pool, synced, save, onDriveNow } = await conditionalDriveSave("<h1>current</h1>");
    try {
      expect((await save()).status).toBe(200);
      expect(onDriveNow()).toBe("<h1>mine</h1>");
      expect(synced).toEqual(["<h1>mine</h1>"]);
      expect(pool.commitCount).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional PUT refuses a page another chat deleted on the Drive, and never recreates it", async () => {
    const { root, pool, save } = await conditionalDriveSave(null);
    try {
      await expect(save()).rejects.toMatchObject({ code: SESSION_FILE_CHANGED, statusCode: 412 });
      expect(fake.fileBytes(PROJECT, "index.html")).toBeNull();
      expect(pool.commitCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a conditional PUT on a page the ignore setting keeps off the Drive lands as before", async () => {
    const { root, save, onDriveNow } = await conditionalDriveSave(null, {
      driveFiles: { "somic.runtime.json": JSON.stringify({ ignore: ["index.html"] }) },
    });
    try {
      expect((await save()).status).toBe(200);
      expect(onDriveNow()).toBe("<h1>mine</h1>");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const [onDrive, label] of [
    ["<h1>older, before the owed save</h1>", "an older version of it"],
    [null, "nothing"],
  ] as const) {
    test(`a conditional PUT over a Files version still owed to the Drive lands over ${label}`, async () => {
      const { root, save, onDriveNow } = await conditionalDriveSave(onDrive, {
        owed: true,
        olderVersions: ["<h1>older, before the owed save</h1>"],
      });
      try {
        expect((await save()).status).toBe(200);
        expect(onDriveNow()).toBe("<h1>mine</h1>");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test("a conditional PUT over an owed Files version refuses, and keeps, a newer file another chat wrote on the Drive", async () => {
    const { root, pool, save, onDriveNow } = await conditionalDriveSave("<h1>another chat, newer</h1>", {
      owed: true,
      olderVersions: ["<h1>older, before the owed save</h1>"],
    });
    try {
      await expect(save()).rejects.toMatchObject({ code: SESSION_FILE_CHANGED, statusCode: 412 });
      expect(onDriveNow()).toBe("<h1>another chat, newer</h1>");
      expect(pool.commitCount).toBe(0);
      expect(fake.paths(PROJECT)).toEqual(["index.html"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a PUT edit lands on the Drive and in Files at a nested path, never in the host folder", async () => {
    const { root, cwd, session, pool } = await driveSetup();
    try {
      const synced: Array<{ path: string; bytes: string }> = [];
      const handler = createAgentCwdHandler(
        pool as unknown as PgPool,
        new FakeStore(session) as unknown as AgentSessionStore,
        undefined,
        new FakeStorage({}) as unknown as StorageDriver,
        {
          syncWorkspaceFile: async (_pool, input) => {
            synced.push({ path: input.path, bytes: new TextDecoder().decode(input.bytes) });
            return durableCommit(input.path);
          },
        },
      );

      // A slow Drive never holds this chat's task and session row locks: the bytes land before BEGIN.
      const transactionsOpenAtWrite: number[] = [];
      fake.state.beforeWriteFile = async () => {
        transactionsOpenAtWrite.push(pool.beginCount);
      };

      const res = await handler.write(
        new Request("http://test/x", { method: "PUT", body: "<h1>edited</h1>" }),
        session.id,
        "pages/about/index.html",
        authCtx(),
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { persistence: string }).persistence).toBe("durable");
      expect(transactionsOpenAtWrite).toEqual([0]);
      const onDrive = fake.fileBytes(PROJECT, "pages/about/index.html");
      expect(new TextDecoder().decode(onDrive ?? new Uint8Array())).toBe("<h1>edited</h1>");
      expect(synced).toEqual([{ path: "pages/about/index.html", bytes: "<h1>edited</h1>" }]);
      expect(pool.commitCount).toBe(1);
      expect(mirrored).toEqual([["pages/about/index.html"]]);
      expect(await stat(join(cwd, "pages")).catch(() => null)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!DB_AVAILABLE)("cwd handler", () => {
  let pool: PgPool;
  let root: string;
  let sessionId: string;
  let taskId: string;
  let cwdPath: string;
  let ctx: AuthContext;
  let store: AgentSessionStore;
  let handler: ReturnType<typeof createAgentCwdHandler>;

  beforeAll(async () => {
    pool = await getTestPool();
    root = await mkdtemp(join(tmpdir(), "cwd-handler-"));
    const teamId = randomUUID();
    const userId = randomUUID();
    taskId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'cwd', $2)`, [teamId, `cwd-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'cwd', $3)`, [
      userId,
      `cwd-${userId}@test.local`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'cwd', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    const seeded = await seedWorkspace({ taskId, artifactsRoot: root, taskBrief: "hello", designMd: "# d" });
    cwdPath = seeded.cwdPath;
    store = createAgentSessionStore(pool);
    const session = await store.getOrCreate({ taskId, provider: "claude", cwdPath });
    sessionId = session.id;
    ctx = authCtx(userId, teamId);
    handler = createAgentCwdHandler(pool, store, undefined, undefined, {
      syncWorkspaceFile: async (_pool, input) => durableCommit(input.path),
    });
  });

  afterAll(async () => {
    if (taskId) await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("list returns the seeded tree", async () => {
    const res = await handler.list(new Request("http://test/x"), sessionId, ctx);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { tree: { path: string }[] };
    expect(json.tree.map((f) => f.path)).toContain("brief.md");
    expect(json.tree.map((f) => f.path)).toContain("design.md");
  });

  test("read returns the file body with the right mime", async () => {
    const res = await handler.read(new Request("http://test/x"), sessionId, "brief.md", ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/markdown");
    expect(await res.text()).toBe("hello");
  });

  test("read returns 404 for missing files", async () => {
    await expect(handler.read(new Request("http://test/x"), sessionId, "missing.txt", ctx)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test("write persists the body + creates intermediate dirs + returns size", async () => {
    const req = new Request("http://test/x", { method: "PUT", body: "<h1>hi</h1>" });
    const res = await handler.write(req, sessionId, "pages/about/index.html", ctx);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; path: string; size: number };
    expect(json.ok).toBe(true);
    expect(json.path).toBe("pages/about/index.html");
    expect(json.size).toBeGreaterThan(0);
    expect(await readFile(join(cwdPath, "pages/about/index.html"), "utf-8")).toBe("<h1>hi</h1>");
  });

  test("write preserves an explicitly empty file", async () => {
    const req = new Request("http://test/x", { method: "PUT", body: "" });
    const res = await handler.write(req, sessionId, "empty.md", ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, path: "empty.md", size: 0 });
    expect(await readFile(join(cwdPath, "empty.md"))).toHaveLength(0);
  });

  test("an archived-session save excludes a current same-cwd claim until durable sync settles", async () => {
    await writeFile(join(cwdPath, "design.md"), "# Original", "utf-8");
    const archivedSessionId = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'codex', $3, 'archived')`,
      [archivedSessionId, taskId, cwdPath],
    );
    let releaseSync!: () => void;
    let markSyncStarted!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      markSyncStarted = resolve;
    });
    const syncRelease = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const lockedHandler = createAgentCwdHandler(pool, store, undefined, undefined, {
      syncWorkspaceFile: async (_pool, input) => {
        markSyncStarted();
        await syncRelease;
        return durableCommit(input.path);
      },
    });

    const writePromise = lockedHandler.write(
      new Request("http://test/x", { method: "PUT", body: "# Candidate" }),
      archivedSessionId,
      "design.md",
      ctx,
    );
    await syncStarted;

    let claimSettled = false;
    const claimPromise = claimAgentSessionForTurn(pool, {
      turnId: randomUUID(),
      taskId,
      provider: "claude",
      cwdPath,
    }).then((claim) => {
      claimSettled = true;
      return claim;
    });
    await Bun.sleep(25);
    expect(claimSettled).toBe(false);

    releaseSync();
    const [writeResult, claim] = await Promise.all([writePromise, claimPromise]);
    expect(writeResult.status).toBe(200);
    expect(claim.alreadyRunning).toBe(false);
    expect(claim.session.status).toBe("queued");
    await store.setStatus(claim.session.id, "idle");
    await pool.query(`DELETE FROM agent_sessions WHERE id = $1`, [archivedSessionId]);
  });

  test("rejects absolute paths and .. escapes", async () => {
    await expect(handler.read(new Request("http://test/x"), sessionId, "/etc/passwd", ctx)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(handler.read(new Request("http://test/x"), sessionId, "../etc/passwd", ctx)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      handler.read(new Request("http://test/x"), sessionId, "foo/../../etc/passwd", ctx),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("rejects non-UUID session id", async () => {
    await expect(handler.list(new Request("http://test/x"), "nope", ctx)).rejects.toBeInstanceOf(ValidationError);
  });

  test("404 when session not found", async () => {
    await expect(handler.list(new Request("http://test/x"), randomUUID(), ctx)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe.skipIf(!DB_AVAILABLE)("cwd handler — project access model (§37)", () => {
  let pool: PgPool;
  let root: string;
  let sessionId: string;
  let taskId: string;
  let handler: ReturnType<typeof createAgentCwdHandler>;
  const teamA = randomUUID();
  const teamB = randomUUID();
  const owner = randomUUID();
  const crossCollab = randomUUID(); // collaborator from ANOTHER team (Bug A)
  const sameTeamNonCollab = randomUUID(); // teammate, not a collaborator (leak)
  const projectId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    root = await mkdtemp(join(tmpdir(), "cwd-project-"));
    for (const id of [teamA, teamB]) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'p', $2)`, [id, `p-${id}`]);
    }
    const mkUser = (id: string, team: string) =>
      pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `u-${id}@test.local`,
        team,
      ]);
    await mkUser(owner, teamA);
    await mkUser(crossCollab, teamB);
    await mkUser(sameTeamNonCollab, teamA);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'priv', $3, 'private', 'edit', $4)`,
      [projectId, teamA, `priv-${projectId}`, owner],
    );
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      projectId,
      crossCollab,
    ]);
    // The collaborator still belongs to the project's team while working from their own.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      teamA,
      crossCollab,
    ]);
    taskId = randomUUID();
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'p', $2, $3, $4)`, [
      taskId,
      teamA,
      owner,
      projectId,
    ]);
    const seeded = await seedWorkspace({ taskId, artifactsRoot: root, taskBrief: "hi", designMd: "# d" });
    await writeFile(join(seeded.cwdPath, "index.html"), "<h1>preview</h1>", "utf-8");
    const store = createAgentSessionStore(pool);
    const session = await store.getOrCreate({ taskId, provider: "claude", cwdPath: seeded.cwdPath });
    sessionId = session.id;
    handler = createAgentCwdHandler(pool, store);
  });

  afterAll(async () => {
    if (taskId) await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [[teamA, teamB]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[teamA, teamB]]);
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("owner reads the preview", async () => {
    const res = await handler.read(new Request("http://test/x"), sessionId, "index.html", authCtx(owner, teamA));
    expect(res.status).toBe(200);
  });

  test("cross-team collaborator reads the preview (Bug A)", async () => {
    const res = await handler.read(new Request("http://test/x"), sessionId, "index.html", authCtx(crossCollab, teamB));
    expect(res.status).toBe(200);
  });

  test("same-team non-collaborator is denied (private project preview leak)", async () => {
    await expect(
      handler.read(new Request("http://test/x"), sessionId, "index.html", authCtx(sameTeamNonCollab, teamA)),
    ).rejects.toThrow(/access/);
  });
});

function authCtx(userId: string = "user-1", teamId: string = "team-1"): AuthContext {
  return {
    userId,
    email: "user@example.test",
    name: "User",
    userRole: "user",
    sessionToken: "token",
    teamId,
    teamName: "Team",
    teamRole: "member",
  };
}

function anonymousCtx(): AuthContext {
  return {
    userId: "",
    email: "",
    name: "",
    userRole: "user",
    sessionToken: "",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function makeSession({ cwdPath, status = "idle" }: { cwdPath: string; status?: AgentSession["status"] }): AgentSession {
  return {
    id: randomUUID(),
    task_id: randomUUID(),
    provider: "claude",
    provider_session_id: null,
    provider_options: {},
    cwd_path: cwdPath,
    status,
    created_at: new Date(),
    updated_at: new Date(),
    last_message_at: null,
    failure_count: 0,
    turn_count: 0,
    codex_usage_cumulative: null,
  };
}

function durableCommit(path: string) {
  return {
    projectId: "proj-1",
    path,
    fileId: "33333333-3333-4333-8333-333333333333",
    versionId: "44444444-4444-4444-8444-444444444444",
    versionNumber: 7,
    storagePath: "teams/t/design.md",
    changed: true,
  };
}

class FakeStore {
  constructor(private readonly session: AgentSession) {}
  async getById(id: string): Promise<AgentSession | null> {
    return id === this.session.id ? this.session : null;
  }
}

class FakeStorage {
  readonly kind = "local" as const;
  constructor(private readonly files: Record<string, Uint8Array>) {}
  async head(key: string): Promise<{ size: number; etag: string; contentType: string } | null> {
    const bytes = this.files[key];
    return bytes ? { size: bytes.length, etag: "fake", contentType: "application/octet-stream" } : null;
  }
  async getStream(key: string, range?: Range): Promise<ReadableStream> {
    const bytes = this.files[key];
    if (!bytes) throw new Error(`FakeStorage: missing ${key}`);
    const start = range?.start ?? 0;
    const end = range?.end ?? bytes.length - 1;
    const body = new Response(bytes.slice(start, end + 1)).body;
    if (!body) throw new Error("FakeStorage: no body");
    return body;
  }
  async put(): Promise<{ etag: string }> {
    throw new Error("FakeStorage: put not supported");
  }
  async delete(): Promise<void> {}
  async copy(): Promise<void> {}
}

type FakeProjectFileRow = {
  storage_path: string;
  mime_type: string;
  size: number;
  metadata: { task_id: string; session_id: string; source_path: string } & Record<string, string>;
};

class FakeAccessPool {
  readonly projectFiles: Record<string, FakeProjectFileRow | FakeProjectFileRow[]> = {};
  /** A Drive project's live Files rows by resolved path, with no read provenance (an upload). */
  readonly driveFiles: Record<string, { storage_path: string; mime_type: string | null; size: number }> = {};
  /** Paths of `driveFiles` rows whose current version is owed to the Drive. */
  readonly owedDrivePaths = new Set<string>();
  /** The sha256 of each Files version of a `driveFiles` row, by path. */
  readonly driveVersionDigests: Record<string, string[]> = {};
  /** Every statement run on a transaction client (`connect()`), never on the pool itself. */
  readonly clientSql: string[] = [];
  beginCount = 0;
  commitCount = 0;
  constructor(
    private readonly session: AgentSession,
    readonly shareVisibility: Record<string, "private" | "team" | "public"> = {},
    private readonly opts: {
      projectId?: string;
      projectVisibility?: "private" | "team";
      projectDefaultAccess?: "view" | "edit";
      projectCreatorId?: string;
      collaborators?: Record<string, "editor" | "viewer">;
      failCommit?: boolean;
      siblingSessions?: AgentSession[];
      chatContextSlug?: string | null;
    } = {},
  ) {}
  async connect(): Promise<{
    query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount: number }>;
    release: () => void;
  }> {
    return {
      query: <T>(sql: string, params: unknown[] = []) => {
        this.clientSql.push(sql);
        return this.query<T>(sql, params);
      },
      release() {},
    };
  }
  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql === "BEGIN") {
      this.beginCount += 1;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "COMMIT" && this.opts.failCommit) {
      throw new Error("commit unavailable");
    }
    if (sql === "COMMIT") {
      this.commitCount += 1;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      const rows = params[0] === this.session.task_id ? ([{ id: this.session.task_id }] as unknown as T[]) : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM tasks t") && sql.includes("LEFT JOIN task_chat_contexts")) {
      const rows =
        params[0] === this.session.task_id
          ? ([
              {
                project_id: this.opts.projectId ?? null,
                slug: this.opts.chatContextSlug ?? null,
                initialized_at: this.opts.chatContextSlug ? new Date() : null,
              },
            ] as unknown as T[])
          : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM agent_sessions")) {
      const sessions = [this.session, ...(this.opts.siblingSessions ?? [])];
      const matches =
        sql.includes("WHERE task_id = $1") || sql.includes("WHERE s.task_id = $1")
          ? sessions.filter((session) => session.task_id === params[0]).sort((a, b) => a.id.localeCompare(b.id))
          : sessions.filter((session) => session.id === params[0]);
      const rows = matches.map((session) => ({
        id: session.id,
        task_id: session.task_id,
        cwd_path: session.cwd_path,
        status: session.status,
        created_by: "user-1",
        team_id: "team-1",
        project_id: this.opts.projectId ?? null,
        chat_context_slug: this.opts.chatContextSlug ?? null,
      })) as unknown as T[];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM projects") && sql.includes("status = 'active'")) {
      const rows =
        params[0] === this.opts.projectId
          ? ([
              {
                team_id: "team-1",
                status: "active",
                visibility: this.opts.projectVisibility ?? "private",
                default_access: this.opts.projectDefaultAccess ?? "view",
                created_by: this.opts.projectCreatorId ?? "user-1",
              },
            ] as unknown as T[])
          : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM project_collaborators")) {
      const role = this.opts.collaborators?.[String(params[1])];
      const rows = role ? ([{ role }] as unknown as T[]) : [];
      return { rows, rowCount: rows.length };
    }
    // Collaborators working from another current team still belong to the project's team.
    if (sql.includes("AS has_project_team_membership")) {
      const member = String(params[1]) in (this.opts.collaborators ?? {});
      return { rows: [{ has_project_team_membership: member, has_task_as_creator: false }] as T[], rowCount: 1 };
    }
    if (sql.includes("SELECT EXISTS") && sql.includes("FROM tasks")) {
      return { rows: [{ exists: false }] as unknown as T[], rowCount: 1 };
    }
    if (sql.includes("FROM project_files WHERE id = $1 FOR UPDATE")) {
      // Row ids are paths here; the current version is the file's first listed digest.
      const id = String(params[0]);
      const rows = (this.driveVersionDigests[id] ? [{ current_version_id: `${id}#0` }] : []) as unknown as T[];
      return { rows, rowCount: 1 };
    }
    if (sql.includes("FROM project_file_versions WHERE file_id = $1")) {
      // listOlderVersionDigests: the first digest is the current (newest) save.
      const digests = this.driveVersionDigests[String(params[0])] ?? [];
      const rows = digests.map((digest, index) => ({
        id: `${String(params[0])}#${index}`,
        version_number: digests.length - index,
        digest,
      })) as unknown as T[];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("IS DISTINCT FROM pf.current_version_id")) {
      // listDriveExpectedPaths for one row: a row owed to the Drive is not expected there.
      const path = String(params[1]);
      const hit = this.driveFiles[path];
      const rows = (hit && !this.owedDrivePaths.has(path)
        ? [{ id: path, name: path, parent_folder_id: null, metadata: { source_path: path } }]
        : []) as unknown as T[];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM unnest($3::text[]) AS wanted")) {
      // findLiveProjectFilesAtPath's candidate lookup: a whole-path legacy row answers its own path.
      const path = String(params[1]);
      const hit = this.driveFiles[path];
      const rows = (hit
        ? [
            {
              id: path,
              name: path,
              parent_folder_id: null,
              metadata: {},
              storage_path: hit.storage_path,
              mime_type: hit.mime_type,
            },
          ]
        : []) as unknown as T[];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM project_files pf")) {
      const rows = Object.entries(this.driveFiles).map(([path, file]) => ({
        id: path,
        name: path.split("/").at(-1),
        parent_folder_id: null,
        metadata: { source_path: path },
        size_bytes: file.size,
        updated_at: new Date(0),
      })) as unknown as T[];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM project_files")) {
      expect(sql).toContain("metadata ->> 'source_path' = $2");
      expect(sql).not.toContain("parent_folder_id IS NULL");
      expect(sql).not.toContain("metadata ->> 'task_id'");
      expect(sql).not.toContain("metadata ->> 'session_id'");
      const configured = this.projectFiles[String(params[1])];
      const hits = configured ? (Array.isArray(configured) ? configured : [configured]) : [];
      const rows = hits.map((hit) => ({
        storage_path: hit.storage_path,
        mime_type: hit.mime_type,
        size_bytes: hit.size,
        metadata: hit.metadata,
      })) as unknown as T[];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM agent_session_file_shares")) {
      if (sql.includes("visibility = 'public'")) {
        const rows = Object.entries(this.shareVisibility)
          .filter(([, visibility]) => visibility === "public")
          .map(([path, visibility]) => ({ path, visibility })) as unknown as T[];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("SELECT path, visibility")) {
        const rows = Object.entries(this.shareVisibility).map(([path, visibility]) => ({
          path,
          visibility,
        })) as unknown as T[];
        return { rows, rowCount: rows.length };
      }
      const visibility = this.shareVisibility[String(params[1])];
      const rows = visibility ? ([{ visibility }] as unknown as T[]) : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("INSERT INTO agent_session_file_shares")) {
      this.shareVisibility[String(params[1])] = params[2] as "private" | "team" | "public";
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
}
