import { describe, expect, test } from "bun:test";
import { inferMimeType, resolveUploadParentFolderId } from "../use-file-upload";

function makeFile(name: string, type: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type });
}

describe("inferMimeType — empty-MIME fallback (Codex /review 2026-04-22)", () => {
  test("prefers the curated extension mapping over a non-allowlisted browser MIME", () => {
    // Fonts: the OS reports a MIME the server allowlist rejects with 415; the
    // extension mapping must win so the upload uses font/woff(2).
    expect(inferMimeType(makeFile("Cosmica-Bold.woff", "application/octet-stream"))).toBe("font/woff");
    expect(inferMimeType(makeFile("Cosmica-Bold.woff2", "application/font-woff"))).toBe("font/woff2");
    expect(inferMimeType(makeFile("Cosmica-Book.woff", "application/x-font-woff"))).toBe("font/woff");
    // .ts is TypeScript here, not an MPEG transport stream — don't trust the OS.
    expect(inferMimeType(makeFile("module.ts", "video/mp2t"))).toBe("text/plain");
    // A known image extension keeps its allowlisted type.
    expect(inferMimeType(makeFile("photo.png", "image/png"))).toBe("image/png");
  });

  test("uses the browser MIME only when the extension is unknown", () => {
    expect(inferMimeType(makeFile("photo.random", "image/png"))).toBe("image/png");
    expect(inferMimeType(makeFile("clip.unknownext", "video/webm"))).toBe("video/webm");
  });

  test("falls back to extension for common allowlist types", () => {
    expect(inferMimeType(makeFile("photo.png", ""))).toBe("image/png");
    expect(inferMimeType(makeFile("deck.pdf", ""))).toBe("application/pdf");
    expect(inferMimeType(makeFile("clip.mp4", ""))).toBe("video/mp4");
    expect(inferMimeType(makeFile("README.md", ""))).toBe("text/markdown");
    expect(inferMimeType(makeFile("FONT.WOFF2", ""))).toBe("font/woff2"); // case-insensitive
  });

  test("stores renderable code files as text/plain so project uploads pass the backend XSS allowlist", () => {
    expect(inferMimeType(makeFile("index.html", "text/html"))).toBe("text/plain");
    expect(inferMimeType(makeFile("styles.css", "text/css"))).toBe("text/plain");
    expect(inferMimeType(makeFile("app.js", "text/javascript"))).toBe("text/plain");
    expect(inferMimeType(makeFile("component.tsx", ""))).toBe("text/plain");
  });

  test("sends an Illustrator .ai as a PDF whatever the browser reports (issue #4951)", () => {
    expect(inferMimeType(makeFile("awesomic flyer_8,5×11in_print.ai", "application/postscript"))).toBe(
      "application/pdf",
    );
    expect(inferMimeType(makeFile("flyer.ai", ""))).toBe("application/pdf");
    expect(inferMimeType(makeFile("FLYER.AI", "application/illustrator"))).toBe("application/pdf");
    // PostScript under any other name keeps the browser type, which the server refuses.
    expect(inferMimeType(makeFile("poster.eps", "application/postscript"))).toBe("application/postscript");
  });

  test("returns null for unknown or missing extension (caller must surface as unsupported)", () => {
    expect(inferMimeType(makeFile("mystery", ""))).toBeNull();
    expect(inferMimeType(makeFile("blob.xyz", ""))).toBeNull();
  });

  test("allows SVG — server reject-validates it at ingest and never serves it inline", () => {
    expect(inferMimeType(makeFile("icon.svg", "image/svg+xml"))).toBe("image/svg+xml");
    expect(inferMimeType(makeFile("icon.svg", ""))).toBe("image/svg+xml");
  });

  test("falls back to text/plain for empty-MIME html/css/js drops", () => {
    expect(inferMimeType(makeFile("index.html", ""))).toBe("text/plain");
    expect(inferMimeType(makeFile("styles.css", ""))).toBe("text/plain");
    expect(inferMimeType(makeFile("app.js", ""))).toBe("text/plain");
  });
});

describe("resolveUploadParentFolderId", () => {
  test("uses the hook default when a start call has no destination override", () => {
    expect(resolveUploadParentFolderId("default-folder", undefined)).toBe("default-folder");
  });

  test("lets each start call override the destination, including project root", () => {
    expect(resolveUploadParentFolderId("default-folder", { parentFolderId: "nested-folder" })).toBe("nested-folder");
    expect(resolveUploadParentFolderId("default-folder", { parentFolderId: null })).toBeNull();
  });
});
