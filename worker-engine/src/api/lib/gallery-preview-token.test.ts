import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  confineGalleryPreviewFile,
  GALLERY_PREVIEW_TOKEN_TTL_MS,
  galleryPreviewTokenKey,
  issueGalleryPreviewToken,
  resolveGalleryPreviewContentPath,
  splitGalleryPreviewPath,
  verifyGalleryPreviewToken,
} from "./gallery-preview-token.ts";

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);
const NOW = 1_800_000_000_000;
const CLAIMS = {
  itemId: "11111111-1111-4111-8111-111111111111",
  publishId: "22222222-2222-4222-8222-222222222222",
  userId: "33333333-3333-4333-8333-333333333333",
  exp: Math.floor((NOW + GALLERY_PREVIEW_TOKEN_TTL_MS) / 1000),
};

/** A correctly signed token over an arbitrary payload, to prove the claim checks run after the signature check. */
function forge(payload: Record<string, unknown>, key: Uint8Array = KEY): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", key).update(`gallery-preview-token-v1.${body}`).digest("base64url");
  return `${body}.${signature}`;
}

describe("gallery preview tokens", () => {
  test("a valid token verifies to its claims", () => {
    const token = issueGalleryPreviewToken(KEY, CLAIMS);
    expect(verifyGalleryPreviewToken(KEY, token, NOW)).toEqual({ purpose: "gallery-preview", ...CLAIMS });
  });

  test("the worker's own key exists in tests and signs round-trip", () => {
    const key = galleryPreviewTokenKey();
    expect(key.byteLength).toBe(32);
    expect(verifyGalleryPreviewToken(key, issueGalleryPreviewToken(key, CLAIMS), NOW)?.itemId).toBe(CLAIMS.itemId);
  });

  test("an expired token is refused", () => {
    const token = issueGalleryPreviewToken(KEY, CLAIMS);
    expect(verifyGalleryPreviewToken(KEY, token, CLAIMS.exp * 1000)).toBeNull();
    expect(verifyGalleryPreviewToken(KEY, token, CLAIMS.exp * 1000 + 1)).toBeNull();
  });

  test("a wrong purpose is refused even when correctly signed", () => {
    expect(verifyGalleryPreviewToken(KEY, forge({ ...CLAIMS, purpose: "share" }), NOW)).toBeNull();
    expect(verifyGalleryPreviewToken(KEY, forge({ ...CLAIMS, purpose: "gallery-preview" }), NOW)).not.toBeNull();
  });

  test("a tampered body, a tampered signature, or another key is refused", () => {
    const token = issueGalleryPreviewToken(KEY, CLAIMS);
    const [body = "", signature = ""] = token.split(".");
    const otherItem = Buffer.from(
      JSON.stringify({ purpose: "gallery-preview", ...CLAIMS, itemId: "44444444-4444-4444-8444-444444444444" }),
    ).toString("base64url");
    expect(verifyGalleryPreviewToken(KEY, `${otherItem}.${signature}`, NOW)).toBeNull();
    const flipped = `${signature.slice(0, -2)}${signature.endsWith("AA") ? "BA" : "AA"}`;
    expect(verifyGalleryPreviewToken(KEY, `${body}.${flipped}`, NOW)).toBeNull();
    expect(verifyGalleryPreviewToken(OTHER_KEY, token, NOW)).toBeNull();
    expect(verifyGalleryPreviewToken(KEY, "not-a-token", NOW)).toBeNull();
    expect(verifyGalleryPreviewToken(KEY, `${body}.${signature}.extra`, NOW)).toBeNull();
  });

  test("malformed claims are refused even when signed", () => {
    expect(verifyGalleryPreviewToken(KEY, forge({ ...CLAIMS, purpose: "gallery-preview", itemId: "x" }), NOW)).toBe(
      null,
    );
    expect(
      verifyGalleryPreviewToken(KEY, forge({ ...CLAIMS, purpose: "gallery-preview", exp: "soon" }), NOW),
    ).toBeNull();
  });

  test("a token names one item and one publish; it carries nothing that widens to another", () => {
    // Cross-item use is refused by the gate, which compares these claims to the
    // publish row; here we only prove the claims cannot be swapped without the key.
    const claims = verifyGalleryPreviewToken(KEY, issueGalleryPreviewToken(KEY, CLAIMS), NOW);
    expect(claims?.itemId).toBe(CLAIMS.itemId);
    expect(claims?.publishId).toBe(CLAIMS.publishId);
  });
});

describe("splitGalleryPreviewPath", () => {
  test("splits the token from the still-encoded file path", () => {
    expect(splitGalleryPreviewPath("gallery-preview/abc.def/css/main%20x.css")).toEqual({
      token: "abc.def",
      encodedPath: "css/main%20x.css",
    });
    expect(splitGalleryPreviewPath("gallery-preview/abc.def/")).toBeNull();
    expect(splitGalleryPreviewPath("gallery-preview/abc.def")).toBeNull();
    expect(splitGalleryPreviewPath("gallery/abc/def")).toBeNull();
  });
});

describe("gallery preview path confinement", () => {
  let root = "";
  let content = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "gallery-preview-token-"));
    content = join(root, "content");
    await mkdir(join(content, "css"), { recursive: true });
    await writeFile(join(content, "index.html"), "<h1>hi</h1>");
    await writeFile(join(content, "css", "main x.css"), "body{}");
    await writeFile(join(root, "secret.txt"), "outside");
    await symlink(join(root, "secret.txt"), join(content, "escape.txt"));
    await symlink(join(content, "index.html"), join(content, "inside-link.html"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("decodes once and stays inside the content directory", () => {
    expect(resolveGalleryPreviewContentPath(content, "css/main%20x.css")).toBe(join(content, "css", "main x.css"));
    expect(resolveGalleryPreviewContentPath(content, "../secret.txt")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "%2e%2e/secret.txt")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "css/%2E%2E/%2e%2e/secret.txt")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "%2Fetc%2Fpasswd")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "css%5C..%5Csecret.txt")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "a%00b")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "./index.html")).toBeNull();
    expect(resolveGalleryPreviewContentPath(content, "%E0%A4%A")).toBeNull();
    // Decoded exactly once: a double-encoded dot-dot is a literal name, not a parent.
    expect(resolveGalleryPreviewContentPath(content, "%252e%252e/x")).toBe(join(content, "%2e%2e", "x"));
  });

  test("a symlink that leaves the content directory is refused; one that stays inside is served", async () => {
    expect(await confineGalleryPreviewFile(content, "index.html")).toBe(join(content, "index.html"));
    expect(await confineGalleryPreviewFile(content, "escape.txt")).toBeNull();
    expect(await confineGalleryPreviewFile(content, "inside-link.html")).toBe(join(content, "index.html"));
    expect(await confineGalleryPreviewFile(content, "css")).toBeNull();
    expect(await confineGalleryPreviewFile(content, "missing.html")).toBeNull();
  });
});
