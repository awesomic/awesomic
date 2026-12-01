import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { WorkspaceSeedFile } from "../workspace.ts";
import {
  derivePdfWorkspaceSeeds,
  PDF_DERIVED_MANIFEST_PARSE_FAILED_KEY,
  PDF_PREVIEW_MAX_PAGES,
  PDF_PREVIEW_WIDTH_PX,
} from "../workspace-pdf-preview.ts";

const PDF_FIXTURE = "test-fixtures/imports/brand-guideline.pdf";

function pdfSeed(content: Uint8Array): WorkspaceSeedFile {
  return {
    path: ".studio/refs/project-files/source-brand.pdf",
    source: "project_files:source-brand",
    mimeType: "application/pdf",
    content,
    size: content.byteLength,
  };
}

describe("derivePdfWorkspaceSeeds", () => {
  test("derives offline text, a manifest, and bounded PNG page previews from a real PDF", async () => {
    const content = new Uint8Array(await readFile(PDF_FIXTURE));
    const originalSize = content.byteLength;
    const originalSha256 = createHash("sha256").update(content).digest("hex");
    const derived = await derivePdfWorkspaceSeeds(pdfSeed(content), { maxBytes: 4 * 1024 * 1024 });

    const text = derived.find((file) => file.path.endsWith("/document.txt"));
    const manifestFile = derived.find((file) => file.path.endsWith("/manifest.json"));
    const page = derived.find((file) => file.path.endsWith("/pages/page-001.png"));

    expect(text?.content).toContain("Brand Guideline");
    expect(page?.content).toBeInstanceOf(Uint8Array);
    expect(
      Buffer.from(page?.content as Uint8Array)
        .subarray(0, 8)
        .toString("hex"),
    ).toBe("89504e470d0a1a0a");
    expect(derived.every((file) => file.source === "project_files:source-brand")).toBe(true);
    expect(content.byteLength).toBe(originalSize);
    expect(createHash("sha256").update(content).digest("hex")).toBe(originalSha256);

    const manifest = JSON.parse(String(manifestFile?.content)) as {
      sourcePdf: string;
      totalPages: number;
      renderedPages: number[];
      truncated: boolean;
      widthPx: number;
      maxPages: number;
    };
    expect(manifest).toEqual({
      sourcePdf: ".studio/refs/project-files/source-brand.pdf",
      totalPages: 1,
      renderedPages: [1],
      truncated: false,
      widthPx: PDF_PREVIEW_WIDTH_PX,
      maxPages: PDF_PREVIEW_MAX_PAGES,
    });
  });

  test("fails open with a safe manifest signal for malformed PDF bytes", async () => {
    const derived = await derivePdfWorkspaceSeeds(pdfSeed(new TextEncoder().encode("not a pdf")), {
      maxBytes: 4 * 1024 * 1024,
    });

    expect(PDF_DERIVED_MANIFEST_PARSE_FAILED_KEY).toBe("parseFailed");
    expect(derived).toHaveLength(1);
    expect(derived[0]?.path).toBe(".studio/refs/project-files/source-brand.pdf.derived/manifest.json");
    expect(derived[0]?.mimeType).toBe("application/json");
    expect(JSON.parse(String(derived[0]?.content))).toEqual({
      [PDF_DERIVED_MANIFEST_PARSE_FAILED_KEY]: true,
    });
  });

  test("keeps derived files within the caller's byte budget", async () => {
    const content = new Uint8Array(await readFile(PDF_FIXTURE));
    const derived = await derivePdfWorkspaceSeeds(pdfSeed(content), { maxBytes: 512 });
    const totalBytes = derived.reduce(
      (sum, file) =>
        sum + (typeof file.content === "string" ? Buffer.byteLength(file.content) : (file.content?.byteLength ?? 0)),
      0,
    );

    expect(totalBytes).toBeLessThanOrEqual(512);
    expect(derived.some((file) => file.path.endsWith("/pages/page-001.png"))).toBe(false);
    expect(derived.some((file) => file.path.endsWith("/manifest.json"))).toBe(true);
  });
});
