import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseWorkspacePullManifestEntries, workspacePullArchiveMatchesManifest } from "../workspace-pull-delta.ts";

const CONTENT = Buffer.from("hello");
const DIGEST = createHash("sha256").update(CONTENT).digest("hex");

function manifest(path: string, size = CONTENT.byteLength, digest = DIGEST): Buffer {
  return Buffer.from(`${path}\0${size}\0${digest}\0`);
}

describe("workspace pull diagnostics", () => {
  test("separates a disallowed path from malformed manifest syntax", () => {
    const disallowed = parseWorkspacePullManifestEntries(
      manifest(".next/cache/webpack.pack"),
      "project",
      (path) => !path.startsWith(".next/cache/"),
    );
    const malformed = parseWorkspacePullManifestEntries(
      Buffer.from(`src/index.ts\0five\0${DIGEST}\0`),
      "project",
      () => true,
    );

    expect(disallowed).toEqual({ ok: false, reason: "manifest_path_disallowed" });
    expect(malformed).toEqual({ ok: false, reason: "manifest_malformed" });
  });

  test("returns validated entries without changing their payload", () => {
    expect(parseWorkspacePullManifestEntries(manifest("src/index.ts"), "project", () => true)).toEqual({
      ok: true,
      entries: [{ path: "src/index.ts", size: CONTENT.byteLength, digest: DIGEST }],
    });
  });

  test("separates archive size and digest mismatches", () => {
    const base = {
      manifestComplete: true,
      manifestDigestComplete: true,
      files: [{ path: "src/index.ts", content: CONTENT }],
    } as const;

    expect(
      workspacePullArchiveMatchesManifest({
        ...base,
        manifestEntries: [{ path: "src/index.ts", size: CONTENT.byteLength + 1, digest: DIGEST }],
      }),
    ).toEqual({ ok: false, reason: "archive_size_mismatch" });
    expect(
      workspacePullArchiveMatchesManifest({
        ...base,
        manifestEntries: [{ path: "src/index.ts", size: CONTENT.byteLength, digest: "0".repeat(64) }],
      }),
    ).toEqual({ ok: false, reason: "archive_digest_mismatch" });
  });

  test("treats an archived path absent from the manifest as malformed manifest state", () => {
    expect(
      workspacePullArchiveMatchesManifest({
        manifestEntries: [],
        manifestComplete: true,
        manifestDigestComplete: true,
        files: [{ path: "src/index.ts", content: CONTENT }],
      }),
    ).toEqual({ ok: false, reason: "manifest_malformed" });
  });

  test("does not claim a digest mismatch when the producer could not provide digests", () => {
    expect(
      workspacePullArchiveMatchesManifest({
        manifestEntries: [{ path: "src/index.ts", size: CONTENT.byteLength, digest: "0".repeat(64) }],
        manifestComplete: true,
        manifestDigestComplete: false,
        files: [{ path: "src/index.ts", content: CONTENT }],
      }),
    ).toEqual({ ok: true });
  });
});
