/**
 * Offline PDF sidecars for prompt-attached project files.
 *
 * Vercel workspaces intentionally cannot install packages or navigate a PDF in
 * Chromium headless shell. The worker already ships pdf-parse, so derive a
 * bounded text file and bounded PNG page set before the workspace bridge runs.
 * All failures are file-local and fail open: the raw PDF remains available.
 */

import { createLogger } from "@/shared/logger.ts";
import type { WorkspaceSeedFile } from "./workspace.ts";

export const PDF_PREVIEW_MAX_PAGES = 12;
export const PDF_PREVIEW_WIDTH_PX = 960;
export const PDF_PREVIEW_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const PDF_DERIVED_SUFFIX = ".derived";
export const PDF_DERIVED_MANIFEST_FILE = "manifest.json";
export const PDF_DERIVED_MANIFEST_PARSE_FAILED_KEY = "parseFailed";
export const PDF_DERIVED_TEXT_FILE = "document.txt";
export const PDF_DERIVED_PAGES_DIR = "pages";
const PDF_PREVIEW_MAX_TEXT_BYTES = 256 * 1024;
const PDF_PREVIEW_MANIFEST_RESERVE_BYTES = 1024;
const PNG_SIGNATURE_HEX = "89504e470d0a1a0a";

const log = createLogger("workspace-pdf-preview");

interface PdfTextResult {
  text: string;
}

interface PdfScreenshotPage {
  data: Uint8Array;
  pageNumber: number;
}

interface PdfScreenshotResult {
  total: number;
  pages: PdfScreenshotPage[];
}

interface PdfParserShape {
  getText: (options: { first: number }) => Promise<PdfTextResult>;
  getScreenshot: (options: {
    first: number;
    desiredWidth: number;
    imageDataUrl: false;
    imageBuffer: true;
  }) => Promise<PdfScreenshotResult>;
  destroy: () => Promise<void>;
}

export interface DerivePdfWorkspaceSeedsOptions {
  maxBytes: number;
}

export function pdfDerivedRoot(pdfPath: string): string {
  return `${pdfPath}${PDF_DERIVED_SUFFIX}`;
}

export async function derivePdfWorkspaceSeeds(
  pdf: WorkspaceSeedFile,
  options: DerivePdfWorkspaceSeedsOptions,
): Promise<WorkspaceSeedFile[]> {
  if (!(pdf.content instanceof Uint8Array) || options.maxBytes <= 0) return [];

  let parser: PdfParserShape | null = null;
  try {
    const mod = (await import("pdf-parse")) as unknown as {
      PDFParse: new (options: { data: Uint8Array }) => PdfParserShape;
    };
    // PDF.js may transfer parser input to its worker and detach the buffer.
    // Preserve the raw attachment for the later workspace write + checksum.
    parser = new mod.PDFParse({ data: new Uint8Array(pdf.content) });

    const textResult = await parser.getText({ first: PDF_PREVIEW_MAX_PAGES }).catch(() => ({ text: "" }));
    const screenshots = await parser.getScreenshot({
      first: PDF_PREVIEW_MAX_PAGES,
      desiredWidth: PDF_PREVIEW_WIDTH_PX,
      imageDataUrl: false,
      imageBuffer: true,
    });

    return fitDerivedSeeds(pdf, textResult.text, screenshots, options.maxBytes);
  } catch (error) {
    log.warn("prompt-attached PDF preview derivation failed", {
      path: pdf.path,
      error: error instanceof Error ? error.message : String(error),
    });
    return fitParseFailureSeed(pdf, options.maxBytes);
  } finally {
    try {
      await parser?.destroy();
    } catch {
      // Best-effort parser cleanup; the raw PDF is still seeded.
    }
  }
}

function fitParseFailureSeed(pdf: WorkspaceSeedFile, maxBytes: number): WorkspaceSeedFile[] {
  const manifest = seedFile(
    `${pdfDerivedRoot(pdf.path)}/${PDF_DERIVED_MANIFEST_FILE}`,
    pdf.source,
    "application/json",
    `${JSON.stringify({ [PDF_DERIVED_MANIFEST_PARSE_FAILED_KEY]: true })}\n`,
  );
  return seedBytes(manifest) <= maxBytes ? [manifest] : [];
}

function fitDerivedSeeds(
  pdf: WorkspaceSeedFile,
  rawText: string,
  screenshots: PdfScreenshotResult,
  maxBytes: number,
): WorkspaceSeedFile[] {
  const root = pdfDerivedRoot(pdf.path);
  const source = pdf.source;
  const text = truncateUtf8(rawText.trim(), Math.min(PDF_PREVIEW_MAX_TEXT_BYTES, Math.floor(maxBytes / 4)));
  let textSeed = text ? seedFile(`${root}/${PDF_DERIVED_TEXT_FILE}`, source, "text/plain", `${text}\n`) : null;
  const pageSeeds: WorkspaceSeedFile[] = [];
  let pageBytes = 0;
  let usedBytes = textSeed ? seedBytes(textSeed) : 0;
  const pageBudget = Math.max(0, maxBytes - usedBytes - PDF_PREVIEW_MANIFEST_RESERVE_BYTES);

  for (const page of screenshots.pages) {
    if (!hasPngSignature(page.data)) continue;
    const pageSeed = seedFile(
      `${root}/${PDF_DERIVED_PAGES_DIR}/page-${String(page.pageNumber).padStart(3, "0")}.png`,
      source,
      "image/png",
      page.data,
    );
    const bytes = seedBytes(pageSeed);
    if (pageBytes + bytes > pageBudget) break;
    pageSeeds.push(pageSeed);
    pageBytes += bytes;
  }

  const manifestFor = (pages: readonly WorkspaceSeedFile[]) =>
    seedFile(
      `${root}/${PDF_DERIVED_MANIFEST_FILE}`,
      source,
      "application/json",
      `${JSON.stringify(
        {
          sourcePdf: pdf.path,
          totalPages: screenshots.total,
          renderedPages: pages.map(pageNumberFromSeedPath),
          truncated: pages.length < screenshots.total,
          widthPx: PDF_PREVIEW_WIDTH_PX,
          maxPages: PDF_PREVIEW_MAX_PAGES,
        },
        null,
        2,
      )}\n`,
    );

  let manifest = manifestFor(pageSeeds);
  while (pageSeeds.length > 0 && usedBytes + seedBytes(manifest) + totalSeedBytes(pageSeeds) > maxBytes) {
    pageSeeds.pop();
    manifest = manifestFor(pageSeeds);
  }
  if (usedBytes + seedBytes(manifest) + totalSeedBytes(pageSeeds) > maxBytes) {
    textSeed = null;
    usedBytes = 0;
  }
  if (seedBytes(manifest) + totalSeedBytes(pageSeeds) > maxBytes) return [];

  return [...(textSeed ? [textSeed] : []), manifest, ...pageSeeds];
}

function seedFile(path: string, source: string, mimeType: string, content: string | Uint8Array): WorkspaceSeedFile {
  return {
    path,
    source,
    mimeType,
    content,
    size: typeof content === "string" ? Buffer.byteLength(content) : content.byteLength,
  };
}

function seedBytes(file: WorkspaceSeedFile): number {
  if (typeof file.content === "string") return Buffer.byteLength(file.content);
  return file.content?.byteLength ?? 0;
}

function totalSeedBytes(files: readonly WorkspaceSeedFile[]): number {
  return files.reduce((sum, file) => sum + seedBytes(file), 0);
}

function pageNumberFromSeedPath(file: WorkspaceSeedFile): number {
  return Number(file.path.match(/page-(\d+)\.png$/)?.[1] ?? 0);
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 8)).toString("hex") === PNG_SIGNATURE_HEX;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  if (bytes.byteLength <= maxBytes) return value;
  return bytes
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD$/, "");
}
