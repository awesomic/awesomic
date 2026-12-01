import { describe, expect, test } from "bun:test";
import { inspectGalleryMigrationCandidate } from "../migrate.ts";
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

describe("inspectGalleryMigrationCandidate", () => {
  test("returns the validated candidate manifest hash without activating or persisting", async () => {
    const source = fakeSource({
      "index.html": '<link rel="stylesheet" href="styles.css"><img src="hero.png">',
      "styles.css": "body { color: black; }",
      "hero.png": "image-bytes",
    });

    const first = await inspectGalleryMigrationCandidate(source, "index.html");
    const second = await inspectGalleryMigrationCandidate(source, "index.html");

    expect(first.outcome).toBe("ready");
    expect(second).toEqual(first);
    if (first.outcome !== "ready") return;
    expect(first.bundleDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.files.map((file) => file.path)).toEqual(["hero.png", "index.html", "styles.css"]);
  });

  test("reports a missing dependency as unrecoverable instead of would-freeze", async () => {
    const result = await inspectGalleryMigrationCandidate(
      fakeSource({ "index.html": '<img src="images/missing.png">' }),
      "index.html",
    );

    expect(result).toEqual({
      outcome: "unrecoverable",
      reason: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY",
    });
  });

  test("reports a file type no copy carries as unrecoverable", async () => {
    const result = await inspectGalleryMigrationCandidate(
      fakeSource({ "index.html": '<link rel="preload" href="notes.md" as="fetch">' }),
      "index.html",
    );

    expect(result).toEqual({ outcome: "unrecoverable", reason: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE" });
  });

  test("reports a file URL as unrecoverable without reading or writing its bytes", async () => {
    let byteReads = 0;
    const source = fakeSource({ "index.html": '<video src="file:///Users/me/video.mp4"></video>' });
    const originalReadBytes = source.readBytes;
    source.readBytes = async (path) => {
      byteReads += 1;
      return originalReadBytes(path);
    };

    const result = await inspectGalleryMigrationCandidate(source, "index.html");

    expect(result).toEqual({
      outcome: "unrecoverable",
      reason: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
    });
    expect(byteReads).toBe(0);
  });

  test("runs manifest validation after materialization and surfaces its exact failure", async () => {
    const result = await inspectGalleryMigrationCandidate(
      fakeSource({ "index.html": '<img src="images/hero.png">', "images/hero.png": "" }),
      "index.html",
    );

    expect(result).toEqual({
      outcome: "failed",
      failureCode: "MANIFEST_FILE_SIZE_INVALID",
    });
  });
});
