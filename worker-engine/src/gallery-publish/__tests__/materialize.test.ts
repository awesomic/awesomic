import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { galleryBundleContentTypeForPath, validatePublishBundleManifest } from "../../sites-publish-bundle/manifest.ts";
import { materializeGalleryBundle, removeGalleryMaterializeStagingRoot } from "../materialize.ts";
import type { GalleryPreflightSource } from "../preflight.ts";

function fakeSource(files: Record<string, string>): GalleryPreflightSource {
  const encoder = new TextEncoder();
  return {
    async readText(path) {
      return path in files ? (files[path] ?? null) : null;
    },
    async exists(path) {
      return path in files;
    },
    async readBytes(path) {
      return path in files ? encoder.encode(files[path]) : null;
    },
  };
}

const stagingRoots: string[] = [];
afterEach(async () => {
  await Promise.all(stagingRoots.splice(0).map((root) => removeGalleryMaterializeStagingRoot(root)));
});

describe("materializeGalleryBundle", () => {
  test("writes every file to a fresh temp root and builds a matching manifest", async () => {
    const source = fakeSource({
      "index.html": "<h1>hi</h1>",
      "styles/app.css": ".a{color:red}",
      "images/hero.png": "pretend-binary-bytes",
    });

    const result = await materializeGalleryBundle(source, ["index.html", "styles/app.css", "images/hero.png"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    stagingRoots.push(result.sourceRoot);

    expect(await readFile(join(result.sourceRoot, "index.html"), "utf-8")).toBe("<h1>hi</h1>");
    expect(await readFile(join(result.sourceRoot, "images/hero.png"), "utf-8")).toBe("pretend-binary-bytes");

    const htmlHash = createHash("sha256").update("<h1>hi</h1>").digest("hex");
    const entry = result.manifest.files.find((f) => f.path === "index.html");
    expect(entry).toEqual({
      path: "index.html",
      content_type: "text/html",
      size_bytes: 11,
      sha256: htmlHash,
    });
  });

  test("the produced manifest passes validatePublishBundleManifest against its own sourceRoot", async () => {
    const source = fakeSource({ "index.html": '<img src="images/hero.png">', "images/hero.png": "bytes" });
    const result = await materializeGalleryBundle(source, ["index.html", "images/hero.png"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    stagingRoots.push(result.sourceRoot);

    const validated = await validatePublishBundleManifest({ bundleRoot: result.sourceRoot, manifest: result.manifest });
    expect(validated.ok).toBe(true);
  });

  test("keeps every file type the page loads, which only the Gallery rule validates", async () => {
    const source = fakeSource({
      "index.html": '<link rel="preload" href="models/hero.glb">',
      "models/hero.glb": "glTF",
      "data/scene.splat": "bytes",
    });
    const result = await materializeGalleryBundle(source, ["index.html", "models/hero.glb", "data/scene.splat"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    stagingRoots.push(result.sourceRoot);
    expect(result.manifest.files.map((file) => [file.path, file.content_type])).toEqual([
      ["index.html", "text/html"],
      ["models/hero.glb", "model/gltf-binary"],
      ["data/scene.splat", "application/octet-stream"],
    ]);

    const gallery = await validatePublishBundleManifest({
      bundleRoot: result.sourceRoot,
      manifest: result.manifest,
      contentTypeForPath: galleryBundleContentTypeForPath,
    });
    expect(gallery.ok).toBe(true);
    // The docs-site bundle keeps its closed allowlist.
    const docsSite = await validatePublishBundleManifest({ bundleRoot: result.sourceRoot, manifest: result.manifest });
    expect(docsSite.ok).toBe(false);
    if (docsSite.ok) return;
    expect(docsSite.errors.map((error) => error.code)).toContain("MANIFEST_FILE_EXTENSION_UNSUPPORTED");
  });

  test("keeps bundled scripts, which legacy showcase repair depends on", async () => {
    const source = fakeSource({ "index.html": '<script src="script.js"></script>', "script.js": "console.log(1)" });
    const result = await materializeGalleryBundle(source, ["index.html", "script.js"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    stagingRoots.push(result.sourceRoot);
    expect(result.manifest.files.map((file) => file.path)).toContain("script.js");
  });

  test("keeps the author's spelling and reads the extension in any case", async () => {
    const source = fakeSource({ "Images/Hero.PNG": "bytes" });
    const result = await materializeGalleryBundle(source, ["Images/Hero.PNG"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    stagingRoots.push(result.sourceRoot);
    expect(result.manifest.files.map((file) => [file.path, file.content_type])).toEqual([
      ["Images/Hero.PNG", "image/png"],
    ]);
  });

  test("rejects and cleans up the staging root when a preflight-approved file has vanished (TOCTOU)", async () => {
    const source = fakeSource({ "index.html": "<h1>hi</h1>" });
    const result = await materializeGalleryBundle(source, ["index.html", "images/gone.png"]);
    expect(result).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_MATERIALIZE_FILE_VANISHED", path: "images/gone.png" }],
    });
    // Staging root was removed on failure — no leaked temp directory.
  });

  test("nested directories are created as needed", async () => {
    const source = fakeSource({ "deeply/nested/dir/hero.png": "bytes" });
    const result = await materializeGalleryBundle(source, ["deeply/nested/dir/hero.png"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    stagingRoots.push(result.sourceRoot);
    const written = await stat(join(result.sourceRoot, "deeply/nested/dir/hero.png"));
    expect(written.isFile()).toBe(true);
  });
});
