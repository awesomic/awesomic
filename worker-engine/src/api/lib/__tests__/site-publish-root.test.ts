import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { AmbiguousSitePublishAssetsError } from "../site-publish-errors.ts";
import type { LiveSitePublishFile, SitePublishPageSnapshot } from "../site-publish-pages.ts";
import {
  listSitePublishRootFiles,
  materializeSitePublishRoot,
  mergeConfiguredSitePages,
} from "../site-publish-root.ts";

function row(path: string, storage = `storage/${path}`) {
  return {
    id: `id-${path}-${storage}`,
    name: path.split("/").at(-1) ?? path,
    mime_type: path.endsWith(".html") ? "text/html" : "application/javascript",
    storage_path: storage,
    size_bytes: 3,
    source_run_id: null,
    metadata: {},
    parent_folder_id: null,
    resolved_path: path,
    from_folder_chain: true,
    current_version_written_us: "1000" as string | null,
  };
}

function pool(rows: ReturnType<typeof row>[], publishRoot = "dist") {
  return {
    query: async (sql: string, params: readonly unknown[]) => {
      expect(sql).toContain("left(COALESCE(");
      expect(params).toEqual(["project", publishRoot]);
      return { rows };
    },
  } as unknown as Pick<PgPool, "query">;
}

function storageFor(files: Record<string, string>): {
  storage: StorageDriver;
  stored: Map<string, string>;
  copies: Array<{ source: string; destination: string }>;
} {
  const stored = new Map(Object.entries(files));
  const copies: Array<{ source: string; destination: string }> = [];
  const storage: StorageDriver = {
    kind: "local",
    put: async () => ({ etag: "unused" }),
    copy: async (source, destination) => {
      const body = stored.get(source);
      if (body === undefined) throw new Error(`missing source: ${source}`);
      copies.push({ source, destination });
      stored.set(destination, body);
    },
    head: async (path) => {
      const body = stored.get(path);
      return body === undefined
        ? null
        : {
            size: body.length,
            etag: createHash("sha256").update(body).digest("hex"),
            contentType: "application/octet-stream",
          };
    },
    getStream: async (path) => new Response(stored.get(path)).body as ReadableStream,
    delete: async () => {},
  };
  return { storage, stored, copies };
}

const context = {
  teamId: "team",
  projectId: "project",
  siteId: "site",
  publishId: "publish",
  homepagePath: "/",
};

function page(path: string, marker: string): SitePublishPageSnapshot {
  const slug = path === "/" ? "index" : path.slice(1);
  return {
    slug,
    path,
    title: marker,
    sourceRunId: `run-${marker}`,
    sourcePhase: marker,
    sourceStoragePath: `source/${marker}.html`,
    storagePath: `published/${marker}.html`,
    contentType: "text/html; charset=utf-8",
    sizeBytes: marker.length,
    checksumSha256: marker,
  };
}

describe("listSitePublishRootFiles", () => {
  test("strips the configured root and includes every storage-backed file", async () => {
    const result = await listSitePublishRootFiles(
      pool([row("dist/index.html"), row("dist/assets/x.js"), row("elsewhere/private.txt")]),
      "project",
      "dist",
    );

    expect(result.homepage.resolved_path).toBe("dist/index.html");
    expect(result.assets.map((asset) => asset.path)).toEqual(["/assets/x.js", "/index.html"]);
  });

  test("never publishes a hidden path from the folder, but keeps .well-known", async () => {
    const result = await listSitePublishRootFiles(
      pool(
        [
          row("site/index.html"),
          row("site/.env"),
          row("site/.git/config"),
          row("site/.htaccess"),
          row("site/assets/.secret/key.txt"),
          row("site/.well-known/security.txt"),
          row("site/.well-known/.hidden"),
          row("site/.well-known"),
          row("site/assets/.well-known/key.txt"),
          row("site/logo.png"),
        ],
        "site",
      ),
      "project",
      "site",
    );

    expect(result.assets.map((asset) => asset.path)).toEqual(["/.well-known/security.txt", "/index.html", "/logo.png"]);
  });

  test("publishes a chat attachment the user moved into the folder like any other site file", async () => {
    const attachment = { ...row("site/uploads/photo.png", "storage/attachment"), purpose: "chat_attachment" };
    const result = await listSitePublishRootFiles(
      pool([row("site/index.html"), attachment], "site"),
      "project",
      "site",
    );

    expect(result.assets.map((asset) => asset.path)).toEqual(["/index.html", "/uploads/photo.png"]);
    expect(result.assets.find((asset) => asset.path === "/uploads/photo.png")?.sourceStoragePath).toBe(
      "storage/attachment",
    );
  });

  test("publishes a folder that is itself hidden, because only paths below the root are checked", async () => {
    const result = await listSitePublishRootFiles(
      pool([row("build/.site/index.html"), row("build/.site/app.js")], "build/.site"),
      "project",
      "build/.site",
    );

    expect(result.assets.map((asset) => asset.path)).toEqual(["/app.js", "/index.html"]);
  });

  test("derives the root index.html as the homepage and removes it from assets", async () => {
    const { storage, stored } = storageFor({
      "storage/dist/index.html": '<script src="app.js"></script>',
      "storage/dist/app.js": "console.log('ok')",
    });
    const result = await materializeSitePublishRoot({
      pool: pool([row("dist/index.html"), row("dist/app.js")]),
      projectId: "project",
      publishRoot: "dist",
      storage,
      context,
    });

    expect(result.pages).toMatchObject([{ path: "/", sourceStoragePath: "storage/dist/index.html" }]);
    expect(result.assets).toMatchObject([{ path: "/app.js", sourceStoragePath: "storage/dist/app.js" }]);
    const homepage = result.pages[0];
    if (!homepage) throw new Error("expected homepage");
    expect(stored.get(homepage.storagePath)).toBe('<script src="app.js"></script>');
  });

  test("derives nested index pages and leaves css, scripts, and images as assets", async () => {
    const files = {
      "storage/dist/index.html": "home",
      "storage/dist/about/index.html": "about",
      "storage/dist/blog/post-1/index.html": "post",
      "storage/dist/styles.css": "body {}",
      "storage/dist/app.js": "export {}",
      "storage/dist/logo.png": "png",
    };
    const { storage } = storageFor(files);
    const result = await materializeSitePublishRoot({
      pool: pool(Object.keys(files).map((path) => row(path.replace("storage/", ""), path))),
      projectId: "project",
      publishRoot: "dist",
      storage,
      context,
    });

    expect(result.pages.map(({ path, slug, title }) => ({ path, slug, title }))).toEqual([
      { path: "/", slug: "index", title: "Home" },
      { path: "/about", slug: "about", title: "About" },
      { path: "/blog/post-1", slug: "post-1", title: "Post 1" },
    ]);
    expect(result.assets.map((asset) => asset.path).sort()).toEqual(["/app.js", "/logo.png", "/styles.css"]);
  });

  test("reuses unchanged folder HTML pages on a second publish while copying an edited asset", async () => {
    const { storage, stored, copies } = storageFor({
      "storage/dist/index.html": "home",
      "storage/dist/about/index.html": "about",
      "storage/dist/app.js": "old",
    });
    const files = pool([row("dist/index.html"), row("dist/about/index.html"), row("dist/app.js")]);
    const first = await materializeSitePublishRoot({
      pool: files,
      projectId: "project",
      publishRoot: "dist",
      storage,
      context,
    });
    expect(copies).toHaveLength(3);
    stored.set("storage/dist/app.js", "new");
    const liveFiles = new Map<string, LiveSitePublishFile>();
    for (const file of [...first.pages, ...first.assets]) {
      if (!file.checksumSha256) throw new Error("expected published checksum");
      const path = file.path.endsWith(".js")
        ? file.path
        : file.path === "/"
          ? "/index.html"
          : `${file.path}/index.html`;
      liveFiles.set(path, {
        storagePath: file.storagePath,
        checksumSha256: file.checksumSha256,
        sizeBytes: file.sizeBytes,
        contentType: file.contentType,
      });
    }
    const second = await materializeSitePublishRoot({
      pool: files,
      projectId: "project",
      publishRoot: "dist",
      storage,
      context: { ...context, publishId: "next", liveFiles },
    });

    expect(copies).toHaveLength(4);
    expect(copies.at(-1)?.source).toBe("storage/dist/app.js");
    expect(second.pages.map((page) => page.storagePath)).toEqual(first.pages.map((page) => page.storagePath));
    expect(second.assets[0]?.storagePath).toContain("/publishes/next/");
  });

  test("keeps bare html and paths containing an index.html directory segment as assets", async () => {
    const files = {
      "storage/dist/index.html": "home",
      "storage/dist/pricing.html": "pricing",
      "storage/dist/index.html/foo.txt": "nested file",
    };
    const { storage } = storageFor(files);
    const result = await materializeSitePublishRoot({
      pool: pool(Object.keys(files).map((path) => row(path.replace("storage/", ""), path))),
      projectId: "project",
      publishRoot: "dist",
      storage,
      context,
    });

    expect(result.pages.map((entry) => entry.path)).toEqual(["/"]);
    expect(result.assets.map((asset) => asset.path).sort()).toEqual(["/index.html/foo.txt", "/pricing.html"]);
  });

  test("overlays registered pages on the derived pages during materialization", async () => {
    const files = {
      "storage/dist/index.html": "home",
      "storage/dist/about/index.html": "about",
    };
    const { storage } = storageFor(files);
    const registeredAbout = page("/about", "registered-about");
    const result = await materializeSitePublishRoot({
      pool: pool(Object.keys(files).map((path) => row(path.replace("storage/", ""), path))),
      projectId: "project",
      publishRoot: "dist",
      storage,
      context,
    });
    const merged = mergeConfiguredSitePages(result.pages, [registeredAbout]);

    expect(merged.map((entry) => entry.path)).toEqual(["/", "/about"]);
    expect(merged[1]).toBe(registeredAbout);
    expect(result.assets).toEqual([]);
  });

  test("fails when the output has no homepage or two objects claim one URL", async () => {
    await expect(listSitePublishRootFiles(pool([row("dist/app.js")]), "project", "dist")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      listSitePublishRootFiles(
        pool([row("dist/index.html"), row("dist/app.js", "storage/a"), row("dist/app.js", "storage/b")]),
        "project",
        "dist",
      ),
    ).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
  });

  test("keeps somic.site.json out of the public files and refuses two different ones", async () => {
    const selected = await listSitePublishRootFiles(
      pool([row("dist/index.html"), row("dist/somic.site.json")]),
      "project",
      "dist",
    );
    expect(selected.assets.map((asset) => asset.path)).toEqual(["/index.html"]);
    expect(selected.configFile?.storage_path).toBe("storage/dist/somic.site.json");
    await expect(
      listSitePublishRootFiles(
        pool([
          row("dist/index.html"),
          row("dist/somic.site.json", "storage/a"),
          row("dist/somic.site.json", "storage/b"),
        ]),
        "project",
        "dist",
      ),
    ).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
  });

  test("a path Files holds twice is refused with that path named, so the agent knows which file to fix", async () => {
    await expect(
      listSitePublishRootFiles(
        pool(
          [
            row("out/index.html"),
            row("out/blog/a/index.html", "storage/a-v1"),
            row("out/blog/a/index.html", "storage/a-v2"),
          ],
          "out",
        ),
        "project",
        "out",
      ),
    ).rejects.toThrow(
      'ambiguous_assets: ["/blog/a/index.html"]\n/blog/a/index.html is saved more than once in Files, with different content: delete the extra copy in Files',
    );
  });

  /** `out/app.js` held by a flat twin (stamp-resolved) and a folder copy, each last written at the given time. */
  function flatTwinAndFolderCopy(flatWritten: string, folderWritten: string) {
    return pool(
      [
        row("out/index.html", "storage/out/index.html"),
        { ...row("out/app.js", "storage/a-flat"), from_folder_chain: false, current_version_written_us: flatWritten },
        { ...row("out/app.js", "storage/a-folder"), current_version_written_us: folderWritten },
      ],
      "out",
    );
  }

  test("a folder copy saved after its flat twin publishes", async () => {
    const files = { "storage/out/index.html": "<h1>home</h1>", "storage/a-folder": "new", "storage/a-flat": "old" };
    const result = await materializeSitePublishRoot({
      pool: flatTwinAndFolderCopy("1000", "2000"),
      projectId: "project",
      publishRoot: "out",
      storage: storageFor(files).storage,
      context,
    });

    expect(result.assets.map((asset) => [asset.path, asset.sourceStoragePath])).toEqual([
      ["/app.js", "storage/a-folder"],
    ]);
  });

  test("a leftover that reaches the path only by its stamp, written at the same time, does not block the folder file", async () => {
    const files = { "storage/out/index.html": "<h1>home</h1>", "storage/a-folder": "live", "storage/a-flat": "old" };
    const result = await materializeSitePublishRoot({
      pool: flatTwinAndFolderCopy("2000", "2000"),
      projectId: "project",
      publishRoot: "out",
      storage: storageFor(files).storage,
      context,
    });

    expect(result.assets.map((asset) => [asset.path, asset.sourceStoragePath])).toEqual([
      ["/app.js", "storage/a-folder"],
    ]);
  });

  test("a flat twin saved after the folder copy refuses the publish instead of serving the older folder copy", async () => {
    await expect(listSitePublishRootFiles(flatTwinAndFolderCopy("3000", "2000"), "project", "out")).rejects.toThrow(
      'ambiguous_assets: ["/app.js"]\n/app.js is saved more than once in Files, with different content',
    );
  });

  test("a folder copy with no known write time never wins over a flat twin", async () => {
    const twins = pool(
      [
        row("out/index.html"),
        { ...row("out/app.js", "storage/a-flat"), from_folder_chain: false },
        { ...row("out/app.js", "storage/a-folder"), current_version_written_us: null },
      ],
      "out",
    );

    await expect(listSitePublishRootFiles(twins, "project", "out")).rejects.toBeInstanceOf(
      AmbiguousSitePublishAssetsError,
    );
  });

  // Two rules, two layers: the file tie picks which saved copy of `out/blog/post/index.html` builds the
  // folder page; only then does an old record at that page's own `index.html` give way to the folder page.
  test("a folder page built from the newer of two saved copies still wins over an old record at its index.html", async () => {
    const files = {
      "storage/out/index.html": "<h1>home</h1>",
      "storage/post-flat": "<h1>post, older copy</h1>",
      "storage/post-folder": "<h1>post, newer copy</h1>",
    };
    const rootFiles = pool(
      [
        row("out/index.html", "storage/out/index.html"),
        { ...row("out/blog/post/index.html", "storage/post-flat"), from_folder_chain: false },
        { ...row("out/blog/post/index.html", "storage/post-folder"), current_version_written_us: "2000" },
      ],
      "out",
    );
    const result = await materializeSitePublishRoot({
      pool: rootFiles,
      projectId: "project",
      publishRoot: "out",
      storage: storageFor(files).storage,
      context,
    });
    const oldRecord = page("/blog/post/index.html", "september-post");

    const pages = mergeConfiguredSitePages(result.pages, [oldRecord]);

    expect(pages.map((entry) => [entry.path, entry.folderIndex === true, entry.sourceStoragePath])).toEqual([
      ["/", false, "storage/out/index.html"],
      ["/blog/post", true, "storage/post-folder"],
    ]);
  });

  test("a Next export nested by a script keeps both a.html and a/index.html and publishes each once", async () => {
    const files = {
      "storage/out/index.html": "<h1>home</h1>",
      "storage/out/blog/a.html": "<h1>a, as built</h1>",
      "storage/out/blog/a/index.html": "<h1>a, nested</h1>",
    };
    const { storage } = storageFor(files);
    const result = await materializeSitePublishRoot({
      pool: pool(
        Object.keys(files).map((path) => row(path.replace("storage/", ""), path)),
        "out",
      ),
      projectId: "project",
      publishRoot: "out",
      storage,
      context,
    });

    expect(result.pages.map((entry) => [entry.path, entry.sourcePath])).toEqual([
      ["/", "out/index.html"],
      ["/blog/a", "out/blog/a/index.html"],
    ]);
    expect(result.assets.map((asset) => asset.path)).toEqual(["/blog/a.html"]);
  });

  test.each([
    "",
    "/dist",
    "dist/../private",
    "dist\\private",
    "dist/\0private",
  ])("rejects unsafe publish root %s", async (publishRoot) => {
    await expect(listSitePublishRootFiles(pool([]), "project", publishRoot)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("mergeConfiguredSitePages", () => {
  test("registered pages replace path collisions and append new paths with the homepage first", () => {
    const autoPages = [page("/", "auto-home"), page("/about", "auto-about")];
    const registeredAbout = page("/about", "registered-about");
    const registeredCustom = page("/custom", "registered-custom");

    const result = mergeConfiguredSitePages(autoPages, [registeredCustom, registeredAbout]);

    expect(result.map((entry) => entry.path)).toEqual(["/", "/about", "/custom"]);
    expect(result.find((entry) => entry.path === "/about")).toBe(registeredAbout);
    expect(result.find((entry) => entry.path === "/custom")).toBe(registeredCustom);
    expect(autoPages.map((entry) => entry.title)).toEqual(["auto-home", "auto-about"]);
  });

  test("a record at a folder page's own index.html gives way to the folder page; other records still overlay", () => {
    const folderPage = (path: string, marker: string) => ({ ...page(path, marker), folderIndex: true });
    const autoPages = [
      page("/", "auto-home"),
      folderPage("/blog/post", "build-post"),
      folderPage("/team", "build-team"),
    ];
    const oldPostRecord = page("/blog/post/index.html", "september-post");
    const registeredTeam = folderPage("/team", "registered-team");
    const flatPageRecord = page("/pricing/index.html", "registered-pricing");

    const result = mergeConfiguredSitePages(autoPages, [oldPostRecord, registeredTeam, flatPageRecord]);

    expect(result.map((entry) => entry.title)).toEqual([
      "auto-home",
      "build-post",
      "registered-pricing",
      "registered-team",
    ]);

    // A flat page registered at `/blog/post` takes the folder page's place, so no folder page owns
    // `/blog/post/index.html` and the record there keeps its own address.
    const flatPost = page("/blog/post", "registered-flat-post");
    expect(mergeConfiguredSitePages(autoPages, [flatPost, oldPostRecord]).map((entry) => entry.title)).toEqual([
      "auto-home",
      "registered-flat-post",
      "september-post",
      "build-team",
    ]);
  });

  test("returns the auto-derived list unchanged when registered pages are omitted or empty", () => {
    const autoPages = [page("/", "auto-home"), page("/about", "auto-about")];

    expect(mergeConfiguredSitePages(autoPages)).toBe(autoPages);
    expect(mergeConfiguredSitePages(autoPages, [])).toBe(autoPages);
  });
});
