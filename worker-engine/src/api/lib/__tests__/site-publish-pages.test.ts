import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/index.ts";
import {
  artifactAssetPath,
  artifactHtmlPath,
  materializeSitePublishAssets,
  materializeSitePublishPages,
  pageSlugFromPublicPath,
  publicPathForPageSlug,
  resolvePageSourceStoragePath,
  sitePublishAssetKey,
  sitePublishPageKey,
} from "../site-publish-pages.ts";

function makeStorage() {
  const puts: Array<{ key: string; bytes: string; sizeBytes: number; idempotencyKey?: string }> = [];
  const copies: Array<{ src: string; dst: string }> = [];
  const stored = new Map<string, string>();
  const storage: StorageDriver = {
    kind: "local",
    put: mock(async (key, stream, opts) => {
      const bytes = await new Response(stream).text();
      puts.push({ key, bytes, sizeBytes: opts.sizeBytes, idempotencyKey: opts.idempotencyKey });
      stored.set(key, bytes);
      return { etag: "etag" };
    }),
    getStream: mock(async (key) => new Response(stored.get(key) ?? "").body as ReadableStream),
    head: mock(async (key) => {
      const bytes = stored.get(key);
      return bytes == null ? null : { size: bytes.length, etag: "etag", contentType: "text/html" };
    }),
    delete: mock(async () => {}),
    copy: mock(async (src, dst) => {
      copies.push({ src, dst });
      stored.set(dst, stored.get(src) ?? "<html>copied</html>");
    }),
  };
  return { storage, puts, copies, stored };
}

async function writePage(root: string, runId: string, phase: string, html: string) {
  const dir = join(root, runId, phase);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.html"), html);
}

describe("resolvePageSourceStoragePath", () => {
  const live = new Map<string, string>([["file-1", "teams/t/p/files/file-1/v15.html"]]);

  test("uses the backing file's CURRENT version, not the frozen html_storage_path", () => {
    // The bug: html_storage_path pointed at an old v13 snapshot (arrow-*); the
    // live file id resolves to v15 (correct images).
    expect(
      resolvePageSourceStoragePath({
        pagePath: "/",
        sourceFileId: "file-1",
        htmlStoragePath: "teams/t/p/files/file-1/v13.html",
        rootStoragePath: "teams/t/p/files/file-1/v15.html",
        liveStorageByFileId: live,
      }),
    ).toBe("teams/t/p/files/file-1/v15.html");
  });

  test("resolves a non-homepage page from its own backing file's current version", () => {
    expect(
      resolvePageSourceStoragePath({
        pagePath: "/about",
        sourceFileId: "file-1",
        htmlStoragePath: "teams/t/p/files/file-1/v9.html",
        rootStoragePath: "teams/t/p/files/root/v2.html",
        liveStorageByFileId: live,
      }),
    ).toBe("teams/t/p/files/file-1/v15.html");
  });

  test("falls back to the current root artifact for a homepage with no backing file", () => {
    expect(
      resolvePageSourceStoragePath({
        pagePath: "/",
        sourceFileId: null,
        htmlStoragePath: "teams/t/p/frozen.html",
        rootStoragePath: "teams/t/p/root-current.html",
        liveStorageByFileId: live,
      }),
    ).toBe("teams/t/p/root-current.html");
  });

  test("falls back to html_storage_path for a non-homepage page with no backing file", () => {
    expect(
      resolvePageSourceStoragePath({
        pagePath: "/pricing",
        sourceFileId: null,
        htmlStoragePath: "teams/t/p/pricing-relpath.html",
        rootStoragePath: "teams/t/p/root.html",
        liveStorageByFileId: live,
      }),
    ).toBe("teams/t/p/pricing-relpath.html");
  });

  test("falls back gracefully when the backing file was deleted (not in the live map)", () => {
    expect(
      resolvePageSourceStoragePath({
        pagePath: "/",
        sourceFileId: "missing-file",
        htmlStoragePath: "teams/t/p/frozen.html",
        rootStoragePath: "teams/t/p/root-current.html",
        liveStorageByFileId: live,
      }),
    ).toBe("teams/t/p/root-current.html");
  });
});

describe("site publish pages", () => {
  test("maps page slugs and release storage keys", () => {
    expect(publicPathForPageSlug("index")).toBe("/");
    expect(publicPathForPageSlug("about")).toBe("/about");
    expect(pageSlugFromPublicPath("/")).toBe("index");
    expect(pageSlugFromPublicPath("/Pricing/")).toBe("pricing");
    expect(
      sitePublishPageKey({
        teamId: "t",
        projectId: "p",
        siteId: "s",
        publishId: "r",
        homepagePath: "/",
        slug: "about",
      }),
    ).toBe("teams/t/projects/p/sites/s/publishes/r/pages/about/index.html");
    expect(
      sitePublishAssetKey({
        teamId: "t",
        projectId: "p",
        siteId: "s",
        publishId: "r",
        homepagePath: "/",
        path: "/assets/app.css",
      }),
    ).toBe("teams/t/projects/p/sites/s/publishes/r/assets/assets/app.css");
  });

  test("rejects unsafe artifact HTML paths", () => {
    const runId = "11111111-1111-4111-8111-111111111111";
    expect(artifactHtmlPath({ runId, relPath: "ui_design_p_index/index.html" })).toContain(
      "ui_design_p_index/index.html",
    );
    expect(artifactHtmlPath({ runId, relPath: `${runId}/ui_design_p_index/index.html` })).toContain(
      "ui_design_p_index/index.html",
    );
    expect(artifactHtmlPath({ runId, relPath: "../secret.html" })).toBeNull();
    expect(artifactHtmlPath({ runId, relPath: "ui_design_p_index/data.json" })).toBeNull();
    expect(artifactHtmlPath({ runId: "not-a-uuid", relPath: "ui_design/index.html" })).toBeNull();
    expect(artifactAssetPath({ runId, relPath: "ui_design/assets/app.css" })).toContain("ui_design/assets/app.css");
    expect(artifactAssetPath({ runId, relPath: "../secret.css" })).toBeNull();
    expect(artifactAssetPath({ runId, relPath: "ui_design/index.html" })).toBeNull();
  });

  test("materializes every page of a multi-page run into immutable publish storage", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-publish-pages-"));
    const runId = "22222222-2222-4222-8222-222222222222";
    try {
      await writePage(root, runId, "ui_design_p_index", "<html>Home</html>");
      await writePage(root, runId, "ui_design_p_about", "<html>About</html>");
      await writePage(root, runId, "ui_design_p_pricing", "<html>Pricing</html>");
      const { storage, puts, copies } = makeStorage();

      const pages = await materializeSitePublishPages({
        storage,
        sourceFile: {
          id: "file-1",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 123,
          source_run_id: runId,
          metadata: { artifactPhase: "ui_design_p_index" },
        },
        context: {
          teamId: "team",
          projectId: "project",
          siteId: "site",
          publishId: "publish",
          homepagePath: "/",
        },
        artifactsRoot: root,
      });

      expect(copies).toHaveLength(0);
      expect(puts.map((put) => put.key).sort()).toEqual([
        "teams/team/projects/project/sites/site/publishes/publish/pages/about/index.html",
        "teams/team/projects/project/sites/site/publishes/publish/pages/index/index.html",
        "teams/team/projects/project/sites/site/publishes/publish/pages/pricing/index.html",
      ]);
      expect(pages.map((page) => page.path)).toEqual(["/", "/about", "/pricing"]);
      expect(pages.map((page) => page.sourcePhase)).toEqual([
        "ui_design_p_index",
        "ui_design_p_about",
        "ui_design_p_pricing",
      ]);
      expect(pages.every((page) => page.checksumSha256?.length === 64)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("materializes sibling assets referenced by generated pages", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-publish-assets-"));
    const runId = "66666666-6666-4666-8666-666666666666";
    try {
      await writePage(root, runId, "ui_design", '<html><link rel="stylesheet" href="assets/app.css"></html>');
      await mkdir(join(root, runId, "ui_design", "assets"), { recursive: true });
      await writeFile(join(root, runId, "ui_design", "assets", "app.css"), "body{color:red}");
      await writeFile(join(root, runId, "ui_design", "assets", "logo.svg"), "<svg />");
      const { storage, puts } = makeStorage();
      const context = {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "publish",
        homepagePath: "/",
      };

      const pages = await materializeSitePublishPages({
        storage,
        sourceFile: {
          id: "file-1",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 123,
          source_run_id: runId,
          metadata: { artifactPhase: "ui_design" },
        },
        context,
        artifactsRoot: root,
      });
      const assets = await materializeSitePublishAssets({
        storage,
        sourceFile: {
          id: "file-1",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 123,
          source_run_id: runId,
          metadata: { artifactPhase: "ui_design" },
        },
        pages,
        context,
        artifactsRoot: root,
      });

      expect(assets.map((asset) => asset.path)).toEqual(["/assets/app.css", "/assets/logo.svg"]);
      expect(assets.map((asset) => asset.storagePath)).toEqual([
        "teams/team/projects/project/sites/site/publishes/publish/assets/assets/app.css",
        "teams/team/projects/project/sites/site/publishes/publish/assets/assets/logo.svg",
      ]);
      expect(assets.map((asset) => asset.sourceStoragePath)).toEqual([
        "ui_design/assets/app.css",
        "ui_design/assets/logo.svg",
      ]);
      expect(assets.every((asset) => asset.checksumSha256?.length === 64)).toBe(true);
      expect(puts.map((put) => put.key)).toContain(
        "teams/team/projects/project/sites/site/publishes/publish/assets/assets/app.css",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("materializes storage-backed sibling assets from synced project files", async () => {
    const { storage, copies, stored } = makeStorage();
    stored.set("teams/team/projects/project/files/assets/app/v1.css", "body{color:red}");
    const assets = await materializeSitePublishAssets({
      storage,
      sourceFile: {
        id: "file-1",
        storage_path: "teams/team/projects/project/files/index/v1.html",
        size_bytes: 17,
        source_run_id: null,
        metadata: { source_path: "index.html" },
      },
      pages: [
        {
          slug: "index",
          path: "/",
          title: "Home",
          sourceRunId: null,
          sourcePhase: null,
          sourceStoragePath: "teams/team/projects/project/files/index/v1.html",
          storagePath: "teams/team/projects/project/sites/site/publishes/publish/pages/index/index.html",
          contentType: "text/html; charset=utf-8",
          sizeBytes: 17,
          checksumSha256: null,
        },
      ],
      configuredAssets: [
        {
          path: "/assets/app.css",
          sourceRunId: null,
          sourcePhase: null,
          sourceStoragePath: "teams/team/projects/project/files/assets/app/v1.css",
          contentType: "text/css",
          sizeBytes: 15,
        },
      ],
      context: {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "publish",
        homepagePath: "/",
      },
    });

    expect(copies).toEqual([
      {
        src: "teams/team/projects/project/files/assets/app/v1.css",
        dst: "teams/team/projects/project/sites/site/publishes/publish/assets/assets/app.css",
      },
    ]);
    expect(assets).toMatchObject([
      {
        path: "/assets/app.css",
        storagePath: "teams/team/projects/project/sites/site/publishes/publish/assets/assets/app.css",
        contentType: "text/css",
        sizeBytes: 15,
      },
    ]);
    expect(assets[0]?.checksumSha256).toHaveLength(64);
  });

  test("single-page publish snapshots the current project file version", async () => {
    const { storage, copies, stored } = makeStorage();
    stored.set(
      "teams/team/projects/project/files/file/v2.html",
      '<html><video><source src="videos/demo.mp4" type="video/mp4"></video></html>',
    );

    const pages = await materializeSitePublishPages({
      storage,
      sourceFile: {
        id: "file-1",
        storage_path: "teams/team/projects/project/files/file/v2.html",
        size_bytes: 26,
        source_run_id: "33333333-3333-4333-8333-333333333333",
        metadata: { artifactPhase: "ui_design" },
      },
      context: {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "publish",
        homepagePath: "/",
      },
    });

    expect(copies).toHaveLength(0);
    expect(stored.get("teams/team/projects/project/sites/site/publishes/publish/pages/index/index.html")).toContain(
      'src="videos/demo.mp4?v=publish"',
    );
    expect(pages).toMatchObject([
      {
        slug: "index",
        path: "/",
        sourcePhase: "ui_design",
        sourceStoragePath: "teams/team/projects/project/files/file/v2.html",
      },
    ]);
    expect(pages[0]?.checksumSha256).toHaveLength(64);
  });

  test("versions safe parent asset refs from a nested storage-backed page", async () => {
    const { storage, stored } = makeStorage();
    const sourceStoragePath = "teams/team/projects/project/files/slide/v1.html";
    stored.set(sourceStoragePath, '<link href="../../deck-tokens.css"><link href="../../../secrets.css">');

    await materializeSitePublishPages({
      storage,
      sourceFile: {
        id: "slide-file",
        storage_path: sourceStoragePath,
        size_bytes: 80,
        source_run_id: null,
        metadata: { source_path: "slides/slide-001/index.html" },
      },
      context: {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "publish",
        homepagePath: "/",
      },
    });

    const published = stored.get("teams/team/projects/project/sites/site/publishes/publish/pages/index/index.html");
    expect(published).toContain('href="../../deck-tokens.css?v=publish"');
    expect(published).toContain('href="../../../secrets.css"');
  });

  test("configured page mappings override artifact phase scanning", async () => {
    const { storage, copies, stored } = makeStorage();
    stored.set("teams/team/projects/project/files/about/v3.html", "<html>Custom About</html>");

    const pages = await materializeSitePublishPages({
      storage,
      sourceFile: {
        id: "file-1",
        storage_path: "teams/team/projects/project/files/index/v1.html",
        size_bytes: 26,
        source_run_id: "33333333-3333-4333-8333-333333333333",
        metadata: { artifactPhase: "ui_design" },
      },
      configuredPages: [
        {
          slug: "about",
          path: "/about",
          title: "About",
          sourceRunId: "44444444-4444-4444-8444-444444444444",
          sourcePhase: "ui_design",
          sourceStoragePath: "teams/team/projects/project/files/about/v3.html",
          status: "ready",
        },
      ],
      context: {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "publish",
        homepagePath: "/",
      },
    });

    expect(copies).toEqual([
      {
        src: "teams/team/projects/project/files/about/v3.html",
        dst: "teams/team/projects/project/sites/site/publishes/publish/pages/about/index.html",
      },
    ]);
    expect(pages).toMatchObject([
      {
        slug: "about",
        path: "/about",
        title: "About",
        sourceStoragePath: "teams/team/projects/project/files/about/v3.html",
      },
    ]);
  });

  test("configured legacy artifact paths may include the run id prefix", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-publish-legacy-"));
    const runId = "77777777-7777-4777-8777-777777777777";
    try {
      await writePage(root, runId, "ui_design", "<html>Legacy</html>");
      const { storage, puts } = makeStorage();

      const pages = await materializeSitePublishPages({
        storage,
        sourceFile: {
          id: "file-1",
          storage_path: `${runId}/ui_design/index.html`,
          size_bytes: 19,
          source_run_id: runId,
          metadata: { artifactPhase: "ui_design" },
        },
        configuredPages: [
          {
            slug: "index",
            path: "/",
            title: "Home",
            sourceRunId: runId,
            sourcePhase: "ui_design",
            sourceStoragePath: `${runId}/ui_design/index.html`,
            status: "ready",
          },
        ],
        context: {
          teamId: "team",
          projectId: "project",
          siteId: "site",
          publishId: "publish",
          homepagePath: "/",
        },
        artifactsRoot: root,
      });

      expect(puts).toHaveLength(1);
      expect(puts[0]?.bytes).toBe("<html>Legacy</html>");
      expect(pages[0]?.sourceStoragePath).toBe("ui_design/index.html");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a default root mapping does not hide a generated multi-page manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-publish-pages-"));
    const runId = "55555555-5555-4555-8555-555555555555";
    try {
      await writePage(root, runId, "ui_design_p_index", "<html>Home</html>");
      await writePage(root, runId, "ui_design_p_about", "<html>About</html>");
      const { storage } = makeStorage();

      const pages = await materializeSitePublishPages({
        storage,
        sourceFile: {
          id: "file-1",
          storage_path: "teams/team/projects/project/files/file/v1.html",
          size_bytes: 123,
          source_run_id: runId,
          metadata: { artifactPhase: "ui_design_p_index" },
        },
        configuredPages: [
          {
            slug: "index",
            path: "/",
            title: "Home",
            sourceRunId: runId,
            sourcePhase: "ui_design_p_index",
            sourceStoragePath: "teams/team/projects/project/files/file/v1.html",
            status: "ready",
          },
        ],
        context: {
          teamId: "team",
          projectId: "project",
          siteId: "site",
          publishId: "publish",
          homepagePath: "/",
        },
        artifactsRoot: root,
      });

      expect(pages.map((page) => page.path)).toEqual(["/", "/about"]);
      expect(pages.map((page) => page.sourceStoragePath)).toEqual([
        "ui_design_p_index/index.html",
        "ui_design_p_about/index.html",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a publish reuses the live version's unchanged files", () => {
  const SOURCE = "teams/team/projects/project/files/assets/app/v1.css";
  const LIVE = "teams/team/projects/project/sites/site/publishes/live/assets/assets/app.css";
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  function contentAddressedStorage() {
    const copies: Array<{ src: string; dst: string }> = [];
    const stored = new Map<string, string>([[SOURCE, "body{color:red}"]]);
    const storage: StorageDriver = {
      kind: "local",
      put: mock(async () => ({ etag: "unused" })),
      getStream: mock(async (key) => new Response(stored.get(key) ?? "").body as ReadableStream),
      head: mock(async (key) => {
        const bytes = stored.get(key);
        return bytes == null ? null : { size: bytes.length, etag: sha256(bytes), contentType: "text/css" };
      }),
      delete: mock(async () => {}),
      copy: mock(async (src, dst) => {
        copies.push({ src, dst });
        stored.set(dst, stored.get(src) ?? "");
      }),
    };
    return { storage, copies };
  }

  async function publishCss(storage: StorageDriver, liveChecksum: string | null, currentContentType = "text/css") {
    return materializeSitePublishAssets({
      storage,
      sourceFile: { id: "file-1", storage_path: null, size_bytes: 0, source_run_id: null, metadata: {} },
      pages: [],
      configuredAssets: [
        {
          path: "/assets/app.css",
          sourceRunId: null,
          sourcePhase: null,
          sourceStoragePath: SOURCE,
          contentType: currentContentType,
          sizeBytes: 15,
        },
      ],
      context: {
        teamId: "team",
        projectId: "project",
        siteId: "site",
        publishId: "next",
        homepagePath: "/",
        liveFiles:
          liveChecksum === null
            ? new Map()
            : new Map([
                [
                  "/assets/app.css",
                  { storagePath: LIVE, checksumSha256: liveChecksum, sizeBytes: 15, contentType: "text/css" },
                ],
              ]),
      },
    });
  }

  test("points an unchanged file at the object the live version already stored", async () => {
    const { storage, copies } = contentAddressedStorage();

    const [asset] = await publishCss(storage, sha256("body{color:red}"));

    expect(copies).toEqual([]);
    expect(asset).toMatchObject({
      path: "/assets/app.css",
      storagePath: LIVE,
      checksumSha256: sha256("body{color:red}"),
      sizeBytes: 15,
    });
  });

  test("copies a file whose bytes changed since the live version", async () => {
    const { storage, copies } = contentAddressedStorage();

    const [asset] = await publishCss(storage, sha256("body{color:blue}"));

    expect(copies).toEqual([
      {
        src: SOURCE,
        dst: sitePublishAssetKey({
          teamId: "team",
          projectId: "project",
          siteId: "site",
          publishId: "next",
          homepagePath: "/",
          path: "/assets/app.css",
        }),
      },
    ]);
    expect(asset?.storagePath).toContain("/publishes/next/");
  });

  test("copies unchanged bytes when the effective content type changed", async () => {
    const { storage, copies } = contentAddressedStorage();

    const [asset] = await publishCss(storage, sha256("body{color:red}"), "text/plain");

    expect(copies).toHaveLength(1);
    expect(asset?.storagePath).toContain("/publishes/next/");
    expect(asset?.contentType).toBe("text/plain");
  });

  test("copies a file the live version does not have", async () => {
    const { storage, copies } = contentAddressedStorage();

    const [asset] = await publishCss(storage, null);

    expect(copies).toHaveLength(1);
    expect(asset?.storagePath).toContain("/publishes/next/");
  });
});
