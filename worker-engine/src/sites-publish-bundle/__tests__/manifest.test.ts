import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  isPublishBundleTextContentType,
  PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION,
  PUBLISH_BUNDLE_DIGEST_ALGORITHM,
  PUBLISH_BUNDLE_ERROR_CODES,
  PUBLISH_BUNDLE_MANIFEST_VERSION,
  PUBLISH_BUNDLE_MAX_FILE_BYTES,
  PUBLISH_BUNDLE_MAX_FILES,
  PUBLISH_BUNDLE_MAX_PATH_BYTES,
  PUBLISH_BUNDLE_MAX_TOTAL_BYTES,
} from "../constants.ts";
import {
  type PublishBundleManifestInput,
  type PublishBundleValidationResult,
  publishBundleContentTypeForPath,
  publishBundlePathCollisionKey,
  publishBundlePathPolicyErrors,
  validatePublishBundleManifest,
} from "../manifest.ts";

const VALID_FIXTURE_ROOT = join(import.meta.dir, "../__fixtures__/valid");
const VALID_FIXTURE_PATHS = ["assets/site.css", "content.json", "index.html", "readme.md", "robots.txt"] as const;
const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function createBundleRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "studio-publish-bundle-test-"));
  tempDirectories.push(root);
  await cp(VALID_FIXTURE_ROOT, root, { recursive: true });
  return root;
}

async function writeBundleFile(root: string, path: string, bytes: string | Uint8Array): Promise<void> {
  const absolutePath = join(root, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, bytes);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function mimeForPath(path: string): string {
  const extension = `.${path.split(".").at(-1)}` as keyof typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION;
  const mime = PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION[extension];
  if (!mime) throw new Error(`Missing test MIME mapping for ${extension}`);
  return mime;
}

async function validManifest(root: string): Promise<PublishBundleManifestInput> {
  const files = await Promise.all(
    VALID_FIXTURE_PATHS.map(async (path) => {
      const bytes = await readFile(join(root, path));
      return {
        path,
        content_type: mimeForPath(path),
        size_bytes: bytes.byteLength,
        sha256: sha256(bytes),
      };
    }),
  );
  return { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files };
}

function errorsOf(result: PublishBundleValidationResult) {
  if (result.ok) throw new Error("Expected bundle validation to fail");
  return result.errors;
}

function expectError(result: PublishBundleValidationResult, code: string, field?: string): void {
  const errors = errorsOf(result);
  expect(errors.some((error) => error.code === code && (field === undefined || error.field === field))).toBe(true);
}

function requireManifestFile(
  manifest: PublishBundleManifestInput,
  predicate: (file: PublishBundleManifestInput["files"][number]) => boolean = () => true,
): PublishBundleManifestInput["files"][number] {
  const file = manifest.files.find(predicate);
  if (!file) throw new Error("Expected manifest test fixture file");
  return file;
}

describe("publish-bundle named contracts", () => {
  test("pins the version, limits, digest algorithm, MIME policy, and error vocabulary", () => {
    expect(PUBLISH_BUNDLE_MANIFEST_VERSION).toBe(1);
    expect(PUBLISH_BUNDLE_MAX_FILES).toBe(512);
    expect(PUBLISH_BUNDLE_MAX_FILE_BYTES).toBe(40 * 1024 * 1024);
    expect(PUBLISH_BUNDLE_MAX_TOTAL_BYTES).toBe(200 * 1024 * 1024);
    expect(PUBLISH_BUNDLE_MAX_PATH_BYTES).toBe(200);
    expect(PUBLISH_BUNDLE_DIGEST_ALGORITHM).toBe("sha256");
    expect(PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION).toEqual({
      ".css": "text/css",
      ".html": "text/html",
      ".js": "text/javascript",
      ".json": "application/json",
      ".markdown": "text/markdown",
      ".md": "text/markdown",
      ".mjs": "text/javascript",
      ".txt": "text/plain",
      ".avif": "image/avif",
      ".gif": "image/gif",
      ".ico": "image/x-icon",
      ".jpeg": "image/jpeg",
      ".jpg": "image/jpeg",
      ".mp4": "video/mp4",
      ".otf": "font/otf",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".ttf": "font/ttf",
      ".webm": "video/webm",
      ".webp": "image/webp",
      ".woff": "font/woff",
      ".woff2": "font/woff2",
    });
    expect(PUBLISH_BUNDLE_ERROR_CODES).toContain("MANIFEST_UNKNOWN_FIELD");
    expect(PUBLISH_BUNDLE_ERROR_CODES).toContain("BUNDLE_FILE_HASH_MISMATCH");
  });
});

describe("publish-bundle manifest shape", () => {
  test("accepts a complete manifest and returns a sorted validated contract", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.schemaVersion).toBe(PUBLISH_BUNDLE_MANIFEST_VERSION);
    expect(result.manifest.files.map((file) => file.path)).toEqual([...VALID_FIXTURE_PATHS].sort());
    expect(result.bundleDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  test("rejects unsupported versions, non-objects, unknown root fields, and empty file arrays", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);

    expectError(
      await validatePublishBundleManifest({
        bundleRoot: root,
        manifest: { ...manifest, schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION + 1 },
      }),
      "MANIFEST_VERSION_UNSUPPORTED",
      "schema_version",
    );
    expectError(await validatePublishBundleManifest({ bundleRoot: root, manifest: [] }), "MANIFEST_NOT_OBJECT", "$");
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: { ...manifest, surprise: true } }),
      "MANIFEST_UNKNOWN_FIELD",
      "surprise",
    );
    expectError(
      await validatePublishBundleManifest({
        bundleRoot: root,
        manifest: { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files: [] },
      }),
      "MANIFEST_FILES_EMPTY",
      "files",
    );
  });

  test("deeply rejects unknown and malformed nested fields instead of auto-passing", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);
    const malformed = structuredClone(manifest) as unknown as Record<string, unknown>;
    malformed.files = [
      {
        path: "index.html",
        content_type: "text/html",
        size_bytes: 1,
        sha256: "not-a-hash",
        nested_surprise: true,
      },
      [],
    ];

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest: malformed });

    expectError(result, "MANIFEST_FILE_UNKNOWN_FIELD", "files[0].nested_surprise");
    expectError(result, "MANIFEST_FILE_HASH_INVALID", "files[0].sha256");
    expectError(result, "MANIFEST_FILE_NOT_OBJECT", "files[1]");
  });

  test("rejects pollution-shaped keys as unknown fields", async () => {
    const root = await createBundleRoot();
    const manifest = JSON.parse(
      `{"schema_version":1,"files":[],"__proto__":{"polluted":true}}`,
    ) as PublishBundleManifestInput;

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expectError(result, "MANIFEST_UNKNOWN_FIELD", "__proto__");
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("publish-bundle path and MIME policy", () => {
  test("exposes the same path and extension policy for admission checks", () => {
    expect(publishBundlePathPolicyErrors("images/hero.png")).toEqual([]);
    expect(publishBundlePathPolicyErrors("scripts/app.js")).toEqual([]);
    expect(publishBundlePathPolicyErrors("scripts/app.exe")).toEqual(["MANIFEST_FILE_EXTENSION_UNSUPPORTED"]);
  });

  // The file names authors actually submit: stock footage, browser
  // duplicates, design-tool exports, non-Latin names.
  test.each([
    "Images/Hero.PNG",
    "images/B4LL3R.jpg",
    "shelfish logo.svg",
    "1 (2).svg",
    "1. Real-time cost counter (1).svg",
    "videos/0_Woman_Exercise_1920x1080.mp4",
    "логотип.svg",
    "café.md",
    "Index.html",
  ])("admits the author's own spelling %s", (path) => {
    expect(publishBundlePathPolicyErrors(path)).toEqual([]);
  });

  // Two names a case-insensitive filesystem (macOS, Windows) stores as one
  // file. Lowercasing alone misses the ones whose lowercase forms differ.
  test.each([
    ["Hero.png", "hero.png"],
    ["ς.svg", "σ.svg"],
    ["Σ.svg", "ς.svg"],
    ["straße.png", "STRASSE.png"],
  ])("gives %s and %s one collision key", (left, right) => {
    expect(publishBundlePathCollisionKey(left)).toBe(publishBundlePathCollisionKey(right));
  });

  test("keeps different names on different collision keys", () => {
    expect(publishBundlePathCollisionKey("logo.svg")).not.toBe(publishBundlePathCollisionKey("logo-2.svg"));
    expect(publishBundlePathCollisionKey("лого.svg")).not.toBe(publishBundlePathCollisionKey("логотип.svg"));
  });

  test("matches the extension in any case", () => {
    expect(publishBundleContentTypeForPath("photo.JPG")).toBe("image/jpeg");
    expect(publishBundleContentTypeForPath("photo.jpg")).toBe("image/jpeg");
    expect(publishBundleContentTypeForPath("app.EXE")).toBeUndefined();
  });

  test.each([
    ["", "MANIFEST_FILE_PATH_EMPTY"],
    ["/index.html", "MANIFEST_FILE_PATH_ABSOLUTE"],
    ["C:\\index.html", "MANIFEST_FILE_PATH_ABSOLUTE"],
    ["../index.html", "MANIFEST_FILE_PATH_TRAVERSAL"],
    ["pages/../index.html", "MANIFEST_FILE_PATH_TRAVERSAL"],
    ["./index.html", "MANIFEST_FILE_PATH_DOT_SEGMENT"],
    ["pages/./index.html", "MANIFEST_FILE_PATH_DOT_SEGMENT"],
    ["pages//index.html", "MANIFEST_FILE_PATH_EMPTY_SEGMENT"],
    ["pages\\index.html", "MANIFEST_FILE_PATH_BACKSLASH"],
    ["index%2ehtml", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["index.html?draft=1", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["index.html#top", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["logo&copy;.svg", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["javascript:x.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["page*.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ['say "hi".html', "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["a<b>.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["a|b.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["line\nbreak.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["\u202Elmth.exe.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    [".env.txt", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    [".hidden/index.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    [" index.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["pages /index.html", "MANIFEST_FILE_PATH_NON_CANONICAL"],
    ["cafe\u0301.md", "MANIFEST_FILE_PATH_NON_CANONICAL"],
  ])("rejects unsafe path %s", async (path, expectedCode) => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);
    manifest.files[0] = { ...requireManifestFile(manifest), path };

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expectError(result, expectedCode, "files[0].path");
  });

  test("rejects overlong paths by UTF-8 byte length", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);
    manifest.files[0] = {
      ...requireManifestFile(manifest),
      path: `${"a".repeat(PUBLISH_BUNDLE_MAX_PATH_BYTES - ".html".length + 1)}.html`,
    };

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expectError(result, "MANIFEST_FILE_PATH_TOO_LONG", "files[0].path");
  });

  test("rejects exact, case-fold, and Unicode-normalization collisions", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);
    const index = requireManifestFile(manifest, (file) => file.path === "index.html");

    for (const collidingPath of ["index.html", "INDEX.HTML", "cafe\u0301.md"]) {
      const firstPath = collidingPath === "cafe\u0301.md" ? "café.md" : "index.html";
      const result = await validatePublishBundleManifest({
        bundleRoot: root,
        manifest: {
          schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
          files: [
            { ...index, path: firstPath },
            { ...index, path: collidingPath },
          ],
        },
      });
      expectError(result, "MANIFEST_FILE_PATH_COLLISION", "files[1].path");
    }
  });

  test("validates a bundle on disk whose files keep the author's names", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-publish-bundle-test-"));
    tempDirectories.push(root);
    const entries = [
      ["index.html", '<img src="shelfish%20logo.svg">', "text/html"],
      ["shelfish logo.svg", "<svg/>", "image/svg+xml"],
      ["images/B4LL3R.JPG", "jpeg-bytes", "image/jpeg"],
      ["логотип.svg", "<svg/>", "image/svg+xml"],
    ] as const;
    const files = [];
    for (const [path, body, contentType] of entries) {
      const bytes = new TextEncoder().encode(body);
      await writeBundleFile(root, path, bytes);
      files.push({ path, content_type: contentType, size_bytes: bytes.byteLength, sha256: sha256(bytes) });
    }

    const result = await validatePublishBundleManifest({
      bundleRoot: root,
      manifest: { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files },
    });

    expect(result.ok).toBe(true);
  });

  test("accepts only the named text MIME enum and requires extension agreement", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);

    const unsupported = structuredClone(manifest);
    unsupported.files[0] = { ...requireManifestFile(unsupported), content_type: "application/javascript" };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: unsupported }),
      "MANIFEST_FILE_MIME_UNSUPPORTED",
      "files[0].content_type",
    );

    const mismatch = structuredClone(manifest);
    mismatch.files[0] = { ...requireManifestFile(mismatch), content_type: "text/plain" };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: mismatch }),
      "MANIFEST_FILE_MIME_MISMATCH",
      "files[0].content_type",
    );

    const unknownExtension = structuredClone(manifest);
    unknownExtension.files[0] = { ...requireManifestFile(unknownExtension), path: "site.xml" };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: unknownExtension }),
      "MANIFEST_FILE_EXTENSION_UNSUPPORTED",
      "files[0].path",
    );
  });
});

describe("publish-bundle limits and exact bytes", () => {
  test("rejects non-positive, unsafe, and over-limit declared file sizes", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);

    for (const size of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, PUBLISH_BUNDLE_MAX_FILE_BYTES + 1]) {
      const candidate = structuredClone(manifest);
      candidate.files[0] = { ...requireManifestFile(candidate), size_bytes: size };
      const result = await validatePublishBundleManifest({ bundleRoot: root, manifest: candidate });
      expectError(
        result,
        size > PUBLISH_BUNDLE_MAX_FILE_BYTES && Number.isSafeInteger(size)
          ? "MANIFEST_FILE_SIZE_EXCEEDED"
          : "MANIFEST_FILE_SIZE_INVALID",
        "files[0].size_bytes",
      );
    }
  });

  test("rejects declared file-count and aggregate-byte limits before filesystem reads", async () => {
    const root = await createBundleRoot();
    const template = requireManifestFile(await validManifest(root));
    const tooManyFiles = Array.from({ length: PUBLISH_BUNDLE_MAX_FILES + 1 }, (_, index) => ({
      ...template,
      path: `pages/page-${index}.html`,
    }));
    expectError(
      await validatePublishBundleManifest({
        bundleRoot: root,
        manifest: { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files: tooManyFiles },
      }),
      "MANIFEST_FILE_COUNT_EXCEEDED",
      "files",
    );

    const aggregateOverflow = Array.from(
      { length: Math.floor(PUBLISH_BUNDLE_MAX_TOTAL_BYTES / PUBLISH_BUNDLE_MAX_FILE_BYTES) + 1 },
      (_, index) => ({
        ...template,
        path: `pages/page-${index}.html`,
        content_type: "text/html",
        size_bytes: PUBLISH_BUNDLE_MAX_FILE_BYTES,
      }),
    );
    expectError(
      await validatePublishBundleManifest({
        bundleRoot: root,
        manifest: { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files: aggregateOverflow },
      }),
      "MANIFEST_TOTAL_SIZE_EXCEEDED",
      "files",
    );
  });

  test("rejects exact declared-size and SHA-256 mismatches", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);

    const wrongSize = structuredClone(manifest);
    const wrongSizeFile = requireManifestFile(wrongSize);
    wrongSize.files[0] = { ...wrongSizeFile, size_bytes: wrongSizeFile.size_bytes + 1 };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: wrongSize }),
      "BUNDLE_FILE_SIZE_MISMATCH",
      "files[0]",
    );

    const wrongHash = structuredClone(manifest);
    wrongHash.files[0] = { ...requireManifestFile(wrongHash), sha256: "0".repeat(64) };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: wrongHash }),
      "BUNDLE_FILE_HASH_MISMATCH",
      "files[0]",
    );
  });

  test.each(
    Object.entries(PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION).filter(([, contentType]) =>
      isPublishBundleTextContentType(contentType),
    ),
  )("rejects invalid UTF-8 for %s files", async (extension, contentType) => {
    const root = await mkdtemp(join(tmpdir(), "studio-publish-bundle-invalid-utf8-"));
    tempDirectories.push(root);
    const path = `invalid${extension}`;
    await writeBundleFile(root, path, Uint8Array.from([0xc3, 0x28]));
    const bytes = await readFile(join(root, path));
    const manifest: PublishBundleManifestInput = {
      schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
      files: [
        {
          path,
          content_type: contentType,
          size_bytes: bytes.byteLength,
          sha256: sha256(bytes),
        },
      ],
    };

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expectError(result, "BUNDLE_FILE_INVALID_UTF8", "files[0]");
  });

  test.each(
    Object.entries(PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION).filter(
      ([, contentType]) => !isPublishBundleTextContentType(contentType),
    ),
  )("accepts non-UTF-8 binary bytes for %s files", async (extension, contentType) => {
    const root = await mkdtemp(join(tmpdir(), "studio-publish-bundle-binary-"));
    tempDirectories.push(root);
    const path = `asset${extension}`;
    // 0xc3 0x28 is invalid UTF-8; real image/video/font bytes are not
    // UTF-8-shaped either, so a binary content type must never run the
    // UTF-8 decode check that only makes sense for the original text types.
    await writeBundleFile(root, path, Uint8Array.from([0xc3, 0x28, 0x00, 0xff, 0xd8, 0xff]));
    const bytes = await readFile(join(root, path));
    const manifest: PublishBundleManifestInput = {
      schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
      files: [
        {
          path,
          content_type: contentType,
          size_bytes: bytes.byteLength,
          sha256: sha256(bytes),
        },
      ],
    };

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expect(result.ok).toBe(true);
  });
});

describe("publish-bundle filesystem completeness", () => {
  test("rejects missing and extra regular files", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);

    const missing = structuredClone(manifest);
    missing.files.push({
      path: "missing.txt",
      content_type: "text/plain",
      size_bytes: 1,
      sha256: sha256(new TextEncoder().encode("x")),
    });
    expectError(
      await validatePublishBundleManifest({ bundleRoot: root, manifest: missing }),
      "BUNDLE_FILE_MISSING",
      `files[${missing.files.length - 1}]`,
    );

    await writeBundleFile(root, "unlisted.txt", "extra");
    expectError(await validatePublishBundleManifest({ bundleRoot: root, manifest }), "BUNDLE_EXTRA_FILE", "$bundle");
  });

  test("rejects an actual source tree above the file-count limit when the manifest stays within its limit", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);
    const extraFileCount = PUBLISH_BUNDLE_MAX_FILES - VALID_FIXTURE_PATHS.length + 1;

    await Promise.all(
      Array.from({ length: extraFileCount }, (_, index) =>
        writeFile(join(root, `extra-${index.toString().padStart(3, "0")}.txt`), "x"),
      ),
    );

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expect(manifest.files.length).toBeLessThanOrEqual(PUBLISH_BUNDLE_MAX_FILES);
    expectError(result, "BUNDLE_FILE_COUNT_EXCEEDED", "$bundle");
  });

  test("rejects actual source bytes above the aggregate limit when declared metadata stays within its limit", async () => {
    const root = await createBundleRoot();
    const manifest = await validManifest(root);
    const sparseOverflowPath = join(root, "overflow.txt");
    await writeFile(sparseOverflowPath, "");
    await truncate(sparseOverflowPath, PUBLISH_BUNDLE_MAX_TOTAL_BYTES + 1);

    const result = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expect(manifest.files.reduce((total, file) => total + file.size_bytes, 0)).toBeLessThanOrEqual(
      PUBLISH_BUNDLE_MAX_TOTAL_BYTES,
    );
    expectError(result, "BUNDLE_TOTAL_SIZE_EXCEEDED", "$bundle");
  });

  test("rejects symlinked files and symlinked directory components without following them", async () => {
    const externalRoot = await mkdtemp(join(tmpdir(), "studio-publish-bundle-external-"));
    tempDirectories.push(externalRoot);
    await writeBundleFile(externalRoot, "outside.txt", "outside");

    const fileLinkRoot = await mkdtemp(join(tmpdir(), "studio-publish-bundle-link-"));
    tempDirectories.push(fileLinkRoot);
    await symlink(join(externalRoot, "outside.txt"), join(fileLinkRoot, "linked.txt"));
    const outsideBytes = await readFile(join(externalRoot, "outside.txt"));
    const linkedManifest: PublishBundleManifestInput = {
      schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
      files: [
        {
          path: "linked.txt",
          content_type: "text/plain",
          size_bytes: outsideBytes.byteLength,
          sha256: sha256(outsideBytes),
        },
      ],
    };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: fileLinkRoot, manifest: linkedManifest }),
      "BUNDLE_PATH_SYMLINK",
      "files[0].path",
    );

    const directoryLinkRoot = await mkdtemp(join(tmpdir(), "studio-publish-bundle-dir-link-"));
    tempDirectories.push(directoryLinkRoot);
    await symlink(externalRoot, join(directoryLinkRoot, "linked"));
    const directoryManifest = structuredClone(linkedManifest);
    directoryManifest.files[0] = {
      ...requireManifestFile(directoryManifest),
      path: "linked/outside.txt",
    };
    expectError(
      await validatePublishBundleManifest({ bundleRoot: directoryLinkRoot, manifest: directoryManifest }),
      "BUNDLE_PATH_SYMLINK",
      "files[0].path",
    );
  });

  test("returns deterministic errors without exposing the absolute bundle root", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-publish-bundle-secret-root-"));
    tempDirectories.push(root);
    const manifest: PublishBundleManifestInput = {
      schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION,
      files: [
        {
          path: "missing.txt",
          content_type: "text/plain",
          size_bytes: 1,
          sha256: sha256(new TextEncoder().encode("x")),
        },
      ],
    };

    const first = await validatePublishBundleManifest({ bundleRoot: root, manifest });
    const second = await validatePublishBundleManifest({ bundleRoot: root, manifest });

    expect(first).toEqual(second);
    expect(JSON.stringify(first)).not.toContain(root);
  });
});

describe("publish-bundle digest", () => {
  test("is independent of input order and changes when declared bytes change", async () => {
    const firstRoot = await createBundleRoot();
    const firstManifest = await validManifest(firstRoot);
    const first = await validatePublishBundleManifest({ bundleRoot: firstRoot, manifest: firstManifest });
    const reordered = await validatePublishBundleManifest({
      bundleRoot: firstRoot,
      manifest: { ...firstManifest, files: [...firstManifest.files].reverse() },
    });

    expect(first.ok).toBe(true);
    expect(reordered.ok).toBe(true);
    if (!first.ok || !reordered.ok) return;
    expect(reordered.bundleDigest).toBe(first.bundleDigest);

    const secondRoot = await createBundleRoot();
    await writeBundleFile(secondRoot, "robots.txt", "User-agent: *\nDisallow: /private\n");
    const secondManifest = await validManifest(secondRoot);
    const changed = await validatePublishBundleManifest({ bundleRoot: secondRoot, manifest: secondManifest });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.bundleDigest).not.toBe(first.bundleDigest);
  });
});
