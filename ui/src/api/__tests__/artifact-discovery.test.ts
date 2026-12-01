import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { ArtifactDiscoveryResponseSchema } from "../artifact-discovery";

function parseDiscovery(data: unknown) {
  const parsed = v.safeParse(ArtifactDiscoveryResponseSchema, data);
  if (!parsed.success) {
    throw new Error(`schema mismatch: ${parsed.issues.map((issue) => issue.message).join("; ")}`);
  }
  return parsed.output;
}

describe("ArtifactDiscoveryResponseSchema", () => {
  it("accepts the old preview-only response shape", () => {
    const parsed = parseDiscovery({
      previews: [{ path: "index.html", kind: "single", label: "index" }],
      preferredPath: "index.html",
    });

    expect(parsed.previews).toHaveLength(1);
    expect(parsed.downloads).toEqual([]);
    expect(parsed.items).toEqual([]);
    expect(parsed.preferredPath).toBe("index.html");
    expect(parsed.preferredDownloadPath).toBeNull();
    expect(parsed.preferredItem).toBeNull();
    expect(parsed.manifestPreferredPath).toBeNull();
    expect(parsed.previews[0]?.bundleRoot).toBeUndefined();
  });

  it("accepts the new response shape with downloads and mixed items", () => {
    const parsed = parseDiscovery({
      previews: [
        {
          path: "sales-deck/index.html",
          bundleRoot: "sales-deck",
          kind: "single",
          label: "index",
          source: "v2",
        },
      ],
      downloads: [
        {
          path: "deliverables/final bundle.zip",
          label: "Final bundle",
          mimeType: "application/zip",
          size: 42,
          source: "v2",
          downloadUrl: "/agent/sessions/session-1/files/deliverables/final%20bundle.zip/download",
        },
      ],
      items: [
        {
          type: "download",
          path: "deliverables/final bundle.zip",
          label: "Final bundle",
          mimeType: "application/zip",
          size: 42,
          source: "v2",
          downloadUrl: "/agent/sessions/session-1/files/deliverables/final%20bundle.zip/download",
        },
        {
          type: "preview",
          path: "sales-deck/index.html",
          bundleRoot: "sales-deck",
          label: "index",
          mimeType: "text/html",
          size: 123,
          source: "v2",
          previewKind: "single",
        },
      ],
      preferredPath: null,
      preferredDownloadPath: "deliverables/final bundle.zip",
      preferredItem: {
        type: "download",
        path: "deliverables/final bundle.zip",
        label: "Final bundle",
        mimeType: "application/zip",
        size: 42,
        source: "v2",
        downloadUrl: "/agent/sessions/session-1/files/deliverables/final%20bundle.zip/download",
      },
      manifestPreferredPath: "deliverables/final bundle.zip",
    });

    expect(parsed.downloads[0]?.path).toBe("deliverables/final bundle.zip");
    expect(parsed.items.map((item) => item.type)).toEqual(["download", "preview"]);
    expect(parsed.preferredPath).toBeNull();
    expect(parsed.preferredDownloadPath).toBe("deliverables/final bundle.zip");
    expect(parsed.preferredItem?.type).toBe("download");
    expect(parsed.previews[0]?.bundleRoot).toBe("sales-deck");
    expect(parsed.items[1]?.bundleRoot).toBe("sales-deck");
  });

  it("rejects malformed item types instead of shallow-passing", () => {
    const parsed = v.safeParse(ArtifactDiscoveryResponseSchema, {
      previews: [],
      preferredPath: null,
      items: [{ type: "asset", path: "final.zip" }],
    });

    expect(parsed.success).toBe(false);
  });
});
