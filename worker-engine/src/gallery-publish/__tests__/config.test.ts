import { describe, expect, test } from "bun:test";
import { galleryFrozenContentUrl } from "../config.ts";

describe("galleryFrozenContentUrl", () => {
  test("matches activateFilesystemBundle's on-disk layout under the worker-internal gallery/ artifact prefix", () => {
    expect(galleryFrozenContentUrl("item-123", "abc123", "index.html")).toBe(
      "/artifacts/gallery/item-123/bundles/abc123/content/index.html",
    );
  });

  test("nested relative paths keep their folders, and each segment is URL-encoded once", () => {
    expect(galleryFrozenContentUrl("item-123", "abc123", "images/hero.png")).toBe(
      "/artifacts/gallery/item-123/bundles/abc123/content/images/hero.png",
    );
    expect(galleryFrozenContentUrl("item-123", "abc123", "my pages/a#b.html")).toBe(
      "/artifacts/gallery/item-123/bundles/abc123/content/my%20pages/a%23b.html",
    );
  });
});
