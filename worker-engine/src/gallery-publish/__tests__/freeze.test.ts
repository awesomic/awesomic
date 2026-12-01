import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveArtifactFileWithFallback } from "../../api/routes/artifact-static.ts";
import { galleryFrozenContentUrl } from "../config.ts";
import { freezeGalleryShowcase, sourceShaForGalleryItem } from "../freeze.ts";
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

// A well-formed-hex "UUID" so sourceShaForGalleryItem produces valid hex.
const GALLERY_ITEM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ACTOR = { kind: "runner", principal: "gallery-publish-test" } as const;

const publishRoots: string[] = [];
afterEach(async () => {
  await Promise.all(publishRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshPublishRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gallery-publish-root-"));
  publishRoots.push(root);
  return root;
}

describe("sourceShaForGalleryItem", () => {
  test("strips dashes and stays within the 7-64 hex char bound", () => {
    const sha = sourceShaForGalleryItem(GALLERY_ITEM_ID);
    expect(sha).toBe("aaaaaaaabbbbccccddddeeeeeeeeeeee");
    expect(/^[a-f0-9]{7,64}$/.test(sha)).toBe(true);
  });
});

describe("freezeGalleryShowcase", () => {
  test("activates a clean showcase and returns its bundle digest and file manifest", async () => {
    const source = fakeSource({
      "index.html": '<link rel="stylesheet" href="app.css"><img src="hero.png">',
      "app.css": ".a{color:red}",
      "hero.png": "pretend-image-bytes",
    });
    const publishRoot = await freshPublishRoot();

    const result = await freezeGalleryShowcase(source, {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "publish-1",
      actor: ACTOR,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entryPath).toBe("index.html");
    expect(result.bundleDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.files.map((f) => f.path).sort()).toEqual(["app.css", "hero.png", "index.html"]);
  });

  test("publishes files under the author's names and serves them at the URL a browser requests", async () => {
    const artifactsDir = await freshPublishRoot();
    const page = [
      '<img src="shelfish logo.svg">',
      '<img src="images/B4LL3R.JPG">',
      '<video><source src="videos/CL34T (1).webm"></video>',
      '<img src="лого.svg">',
    ].join("");
    const source = fakeSource({
      "index.html": page,
      "shelfish logo.svg": "<svg/>",
      "images/B4LL3R.JPG": "jpeg-bytes",
      "videos/CL34T (1).webm": "webm-bytes",
      "лого.svg": "<svg/>",
    });

    const result = await freezeGalleryShowcase(source, {
      publishRoot: join(artifactsDir, "gallery"),
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "publish-author-names",
      actor: ACTOR,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files.map((f) => f.path).sort()).toEqual(
      ["images/B4LL3R.JPG", "index.html", "shelfish logo.svg", "videos/CL34T (1).webm", "лого.svg"].sort(),
    );
    // The page is published byte for byte: nothing renamed, nothing rewritten.
    const pageUrl = new URL(galleryFrozenContentUrl(GALLERY_ITEM_ID, result.bundleDigest, "index.html"), "http://x");
    const served = await resolveArtifactFileWithFallback(artifactsDir, pageUrl.pathname.slice("/artifacts/".length));
    expect(served.kind === "found" && (await served.file.text())).toBe(page);
    // Each reference resolves the way a browser does it (percent-encoding the
    // space and the Cyrillic letters) and the static route finds the file,
    // typed by its extension whatever its case (the route sends nosniff).
    const refs = {
      "shelfish logo.svg": "image/svg+xml",
      "images/B4LL3R.JPG": "image/jpeg",
      "videos/CL34T (1).webm": "video/webm",
      "лого.svg": "image/svg+xml",
    };
    for (const [ref, type] of Object.entries(refs)) {
      const requested = new URL(ref, pageUrl).pathname;
      const lookup = await resolveArtifactFileWithFallback(artifactsDir, requested.slice("/artifacts/".length));
      expect({
        ref,
        kind: lookup.kind,
        stripped: lookup.kind === "found" && lookup.stripped,
        type: lookup.kind === "found" && lookup.file.type,
      }).toEqual({ ref, kind: "found", stripped: false, type });
    }
  });

  test("a landing page with mailto:/tel:/data: contact links freezes end to end", async () => {
    // The everyday shape: nearly every generated landing page carries a contact
    // link. Rejecting those schemes failed the whole freeze, breaking both
    // submission and the migration pass for the common case.
    const source = fakeSource({
      "index.html": [
        '<link rel="stylesheet" href="app.css">',
        '<img src="hero.png">',
        '<a href="mailto:hello@acme.com">Email</a>',
        '<a href="tel:+15550100">Call</a>',
        '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
      ].join(""),
      "app.css": ".a{color:red}",
      "hero.png": "pretend-image-bytes",
    });
    const publishRoot = await freshPublishRoot();

    const result = await freezeGalleryShowcase(source, {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "publish-contact-links",
      actor: ACTOR,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The links are left in the frozen HTML and nothing extra is copied.
    expect(result.files.map((f) => f.path).sort()).toEqual(["app.css", "hero.png", "index.html"]);
  });

  test("surfaces preflight rejections without touching the filesystem-proof layer", async () => {
    const source = fakeSource({ "index.html": '<img src="file:///etc/passwd">' });
    const publishRoot = await freshPublishRoot();

    const result = await freezeGalleryShowcase(source, {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "publish-1",
      actor: ACTOR,
    });

    expect(result).toEqual({
      ok: false,
      rejections: [
        {
          code: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
          referencedFrom: "index.html",
          ref: "file:///etc/passwd",
          scheme: "file",
        },
      ],
    });
  });

  test("surfaces materialize rejections when a preflight-approved file vanishes", async () => {
    const source = fakeSource({
      "index.html": '<img src="images/hero.png">',
      "images/hero.png": "image-bytes",
    });
    const originalReadBytes = source.readBytes;
    source.readBytes = async (path) => (path === "images/hero.png" ? null : originalReadBytes(path));
    const publishRoot = await freshPublishRoot();

    const result = await freezeGalleryShowcase(source, {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "publish-1",
      actor: ACTOR,
    });

    expect(result).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_MATERIALIZE_FILE_VANISHED", path: "images/hero.png" }],
    });
  });

  test("a page that loads a 3D model freezes, and a replay re-validates the stored copy", async () => {
    const source = fakeSource({
      "dist/index.html": '<link rel="preload" href="assets/hero.glb" as="fetch" crossorigin><h1>card</h1>',
      "dist/assets/hero.glb": "glTF-binary-bytes",
    });
    const options = {
      publishRoot: await freshPublishRoot(),
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "dist/index.html",
      idempotencyKey: "publish-1",
      actor: ACTOR,
    };

    const first = await freezeGalleryShowcase(source, options);
    const replay = await freezeGalleryShowcase(source, options);

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.files.map((file) => [file.path, file.contentType])).toEqual([
      ["dist/assets/hero.glb", "model/gltf-binary"],
      ["dist/index.html", "text/html"],
    ]);
    expect(replay.ok && replay.bundleDigest).toBe(first.bundleDigest);
  });

  test("rerunning with the same idempotency key against the same content does not duplicate a copy", async () => {
    const source = fakeSource({ "index.html": "<h1>hi</h1>" });
    const publishRoot = await freshPublishRoot();
    const options = {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "publish-1",
      actor: ACTOR,
    };

    const first = await freezeGalleryShowcase(source, options);
    const second = await freezeGalleryShowcase(source, options);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.bundleDigest).toBe(first.bundleDigest);
  });

  test("a second freeze of the SAME item with DIFFERENT content and a fresh idempotency key succeeds", async () => {
    // Regression: activateFilesystemBundle tracks one active bundle per
    // proofRoot, and every freeze of this item (not just approved ones)
    // activates into the same proofRoot. A hardcoded expectedActiveBundleId
    // of null broke every second freeze of the same item with
    // EXPECTED_ACTIVE_BUNDLE_CONFLICT, since the pointer is no longer null
    // after the first freeze. This is the exact shape of a resubmission,
    // an admin edit, or a migration rerun after the source changed.
    const publishRoot = await freshPublishRoot();

    const first = await freezeGalleryShowcase(fakeSource({ "index.html": "<h1>v1</h1>" }), {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "attempt-1",
      actor: ACTOR,
    });
    const second = await freezeGalleryShowcase(fakeSource({ "index.html": "<h1>v2</h1>" }), {
      publishRoot,
      galleryItemId: GALLERY_ITEM_ID,
      entryPath: "index.html",
      idempotencyKey: "attempt-2",
      actor: ACTOR,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.bundleDigest).not.toBe(first.bundleDigest);
  });

  test("each gallery item gets its own proofRoot — two items never collide", async () => {
    const publishRoot = await freshPublishRoot();
    const sourceA = fakeSource({ "index.html": "<h1>A</h1>" });
    const sourceB = fakeSource({ "index.html": "<h1>B</h1>" });

    const resultA = await freezeGalleryShowcase(sourceA, {
      publishRoot,
      galleryItemId: "11111111-1111-1111-1111-111111111111",
      entryPath: "index.html",
      idempotencyKey: "a-1",
      actor: ACTOR,
    });
    const resultB = await freezeGalleryShowcase(sourceB, {
      publishRoot,
      galleryItemId: "22222222-2222-2222-2222-222222222222",
      entryPath: "index.html",
      idempotencyKey: "b-1",
      actor: ACTOR,
    });

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
    if (!resultA.ok || !resultB.ok) return;
    expect(resultA.bundleDigest).not.toBe(resultB.bundleDigest);
  });
});
