/**
 * Binary doc text extraction — PDF / DOCX / PPTX.
 *
 * The intake + run-start path used to refuse these as `unparseable_binary`.
 * That was the right safety net while no parser was wired in (better
 * "ask the user" than garbled UTF-8) but the real fix is to read the text.
 *
 * Strategy:
 *   - PDF: `pdf-parse` v2 (PDFParse class, getText())
 *   - DOCX: ZIP container, text in `word/document.xml` between `<w:t>` tags.
 *           Parse with `jszip` (already a dep — no new package needed).
 *   - PPTX: ZIP container, slides at `ppt/slides/slide{N}.xml`, text in
 *           `<a:t>` tags. Parse with `jszip`.
 *
 * Output is plain text (newline-separated runs / slides). Caller is
 * responsible for any further trimming (UTF-8 byte caps live in the
 * extractors that consume this).
 *
 * Error handling: every extractor catches and returns null on failure
 * (corrupt file, password-protected, parser exception). The dispatcher
 * surfaces a clear error string the caller can pass to the LLM. We do
 * NOT throw — silent garble is the failure mode we're trying to kill,
 * but a thrown exception inside `read_import_file` is just as bad.
 *
 * AGENTS.md § Large-file rule: registered in helpers-registry.md.
 */

import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("binary-doc-extract");

export type BinaryDocKind = "pdf" | "docx" | "pptx" | null;

const PDF_EXT_RE = /\.pdf$/i;
const DOCX_EXT_RE = /\.docx$/i;
const PPTX_EXT_RE = /\.pptx$/i;

/**
 * Zip-bomb guards. The upload route caps compressed bytes at 20 MB per
 * file, but a small high-ratio Office ZIP can inflate XML by 1000:1
 * (DEFLATE max ratio ≈ 1032:1). Without these caps `entry.async("string")`
 * happily allocates gigabytes during brief-chat or run-start extraction.
 *
 * 10 MB per entry covers any realistic single slide / DOCX document body
 * with an order-of-magnitude headroom. 25 MB total covers a long deck
 * without letting one file pin tens of MB resident.
 *
 * Codex review #6 (2026-05-06).
 */
const MAX_UNCOMPRESSED_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_UNCOMPRESSED_TOTAL_BYTES = 25 * 1024 * 1024;

/**
 * JSZip's StreamHelper interface — not exported from JSZip's .d.ts but
 * documented at https://stuk.github.io/jszip/documentation/api_zipobject/internalstream.html.
 * `pause()` halts the worker chain so no more chunks decompress.
 */
interface JsZipStreamHelper {
  on(event: "data", cb: (chunk: string) => void): JsZipStreamHelper;
  on(event: "error", cb: (err: unknown) => void): JsZipStreamHelper;
  on(event: "end", cb: () => void): JsZipStreamHelper;
  resume(): JsZipStreamHelper;
  pause(): JsZipStreamHelper;
}

/**
 * Probe a JSZip entry's declared uncompressed size from the central
 * directory. JSZip exposes this on the internal `_data` object after
 * `loadAsync`. Returns null if the field isn't populated (older JSZip
 * versions, streaming entries).
 *
 * NOTE: this is from the central directory, which is attacker-controlled.
 * A forged ZIP can claim `uncompressedSize=1` while inflating to 2 GB.
 * Used as a CHEAP REJECT for honest oversized ZIPs only — the streaming
 * inflater below is the authoritative guard.
 */
function declaredUncompressedSizeOf(entry: JSZip.JSZipObject): number | null {
  const data = (entry as unknown as { _data?: { uncompressedSize?: number } })._data;
  const size = data?.uncompressedSize;
  return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null;
}

/**
 * Inflate a ZIP entry to a string with a hard BYTE cap that's authoritative
 * regardless of what the central directory claims.
 *
 * Streams chunks from JSZip's `internalStream("string")` and aborts the
 * worker chain via `pause()` once accumulated UTF-8 bytes exceed `entryCap`.
 * Memory peak is bounded by `entryCap` (~10 MB) — never the full inflated
 * payload — so a forged ZIP that lies in its central directory
 * (`uncompressedSize=1`) but inflates to 2 GB cannot OOM the worker.
 *
 * NOTE on the cap unit: `string.length` is UTF-16 code units, NOT bytes.
 * A multi-byte UTF-8 payload (CJK, emoji) packed in XML can produce a
 * code-unit count well below the actual byte count. We accumulate
 * `Buffer.byteLength(chunk, "utf8")` so the cap means real on-the-wire
 * bytes (Codex review #10, 2026-05-06).
 *
 * Codex review #9 (2026-05-06) closed the bypass: prior implementation
 * called `entry.async("string")` after a pre-check on the attacker-controlled
 * declared size, which allocated the full payload before the post-inflation
 * length check could fire.
 *
 * Exported for unit tests so a regression to `entry.async("string")` can
 * be caught directly against this helper, not just at the integration
 * boundary (Codex review #10 informational #4).
 */
export function inflateToStringCapped(
  entry: JSZip.JSZipObject,
  entryCap: number,
  contextPath: string,
): Promise<string | null> {
  // Cheap reject for honest oversized entries — saves a streaming round-trip.
  // Not authoritative (central directory is attacker-controlled); the
  // streaming guard below is what actually keeps memory bounded.
  const declared = declaredUncompressedSizeOf(entry);
  if (declared !== null && declared > entryCap) {
    log.warn("ZIP entry declares oversized uncompressed payload — refusing", {
      path: contextPath,
      entry: entry.name,
      declared,
      cap: entryCap,
    });
    return Promise.resolve(null);
  }

  return new Promise<string | null>((resolve) => {
    const chunks: string[] = [];
    let totalBytes = 0;
    let bailed = false;
    // JSZip ships no .d.ts entry for `internalStream` even though it's part
    // of the public API; cast through unknown to expose the StreamHelper.
    const helper = (
      entry as unknown as {
        internalStream(type: "string"): JsZipStreamHelper;
      }
    ).internalStream("string");
    helper
      .on("data", (chunk: string) => {
        if (bailed) return;
        totalBytes += Buffer.byteLength(chunk, "utf8");
        if (totalBytes > entryCap) {
          // Drop accumulated chunks immediately so we don't hold the
          // partial payload longer than necessary; rely on GC to free.
          chunks.length = 0;
          bailed = true;
          log.warn("ZIP entry inflated above cap mid-stream — refusing", {
            path: contextPath,
            entry: entry.name,
            bytes: totalBytes,
            cap: entryCap,
          });
          // pause() halts the JSZip worker chain so the inflate worker
          // stops queueing further ticks; no more chunks decompress.
          try {
            helper.pause();
          } catch {
            // best-effort — even without pause, bailed flag drops future chunks.
          }
          resolve(null);
          return;
        }
        chunks.push(chunk);
      })
      .on("error", (err: unknown) => {
        if (bailed) return;
        bailed = true;
        log.warn("ZIP entry stream error", {
          path: contextPath,
          entry: entry.name,
          error: err instanceof Error ? err.message : String(err),
        });
        resolve(null);
      })
      .on("end", () => {
        if (bailed) return;
        resolve(chunks.join(""));
      })
      .resume();
  });
}

/** Map a path to the parsable kind, or null if not a supported binary doc. */
export function classifyBinaryDocByPath(path: string): BinaryDocKind {
  if (PDF_EXT_RE.test(path)) return "pdf";
  if (DOCX_EXT_RE.test(path)) return "docx";
  if (PPTX_EXT_RE.test(path)) return "pptx";
  return null;
}

// ────────────────────────────────────────────────────────────────────
// PDF
// ────────────────────────────────────────────────────────────────────

interface PdfParserShape {
  getText: () => Promise<{ text: string }>;
  destroy: () => Promise<void>;
}

/**
 * Extract plain text from a PDF on disk. Returns null on any failure
 * (corrupt PDF, password-protected, parser crash). The caller decides
 * how to surface the failure to the agent.
 */
export async function extractPdfText(absPath: string): Promise<string | null> {
  let parser: PdfParserShape | null = null;
  try {
    const buf = await readFile(absPath);
    // Dynamic import keeps the (sizeable) pdfjs-dist payload off the cold-path
    // for runs that never touch a PDF, and lets bun warm-load it on demand.
    const mod = (await import("pdf-parse")) as unknown as {
      PDFParse: new (options: { data: Uint8Array }) => PdfParserShape;
    };
    parser = new mod.PDFParse({ data: new Uint8Array(buf) });
    const result = await parser.getText();
    return typeof result.text === "string" ? result.text : null;
  } catch (err) {
    log.warn("PDF text extraction failed", {
      path: absPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    try {
      await parser?.destroy();
    } catch {
      // best-effort cleanup
    }
  }
}

// ────────────────────────────────────────────────────────────────────
// DOCX (ZIP + word/document.xml)
// ────────────────────────────────────────────────────────────────────

/**
 * Pull text runs out of a DOCX. The container is a ZIP; the document
 * XML lives at `word/document.xml`. Each text run sits inside `<w:t>`,
 * separated by `<w:p>` paragraph breaks. We don't preserve formatting —
 * just emit one paragraph per `<w:p>`, joined by newlines.
 *
 * No mammoth dep — jszip is already in package.json (PPTX/PDF rendering
 * pipeline). Adding mammoth would give us better formatting fidelity
 * (lists, headings) but a regex extractor is sufficient for "what does
 * this brief say" intake.
 */
export async function extractDocxText(absPath: string): Promise<string | null> {
  try {
    const buf = await readFile(absPath);
    const zip = await JSZip.loadAsync(buf);
    const docFile = zip.file("word/document.xml");
    if (!docFile) {
      log.warn("DOCX missing word/document.xml — not a Word document?", { path: absPath });
      return null;
    }
    const xml = await inflateToStringCapped(docFile, MAX_UNCOMPRESSED_ENTRY_BYTES, absPath);
    if (xml === null) return null;
    return paragraphsFromOoxml(xml, "w");
  } catch (err) {
    log.warn("DOCX text extraction failed", {
      path: absPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────
// PPTX (ZIP + ppt/slides/slide{N}.xml)
// ────────────────────────────────────────────────────────────────────

/**
 * Pull text runs out of a PPTX. The container is a ZIP; slides live at
 * `ppt/slides/slide1.xml`, `slide2.xml`, ... Each text run sits inside
 * `<a:t>`. We emit one slide per double-newline block, headed by
 * `Slide N:` so the agent can reason about ordering.
 */
export async function extractPptxText(absPath: string): Promise<string | null> {
  try {
    const buf = await readFile(absPath);
    const zip = await JSZip.loadAsync(buf);
    const slidePaths = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => slideIndexFromName(a) - slideIndexFromName(b));
    if (slidePaths.length === 0) {
      log.warn("PPTX has no ppt/slides/*.xml — not a PowerPoint file?", { path: absPath });
      return null;
    }
    const sections: string[] = [];
    let totalBytes = 0;
    for (const slidePath of slidePaths) {
      const slideFile = zip.file(slidePath);
      if (!slideFile) continue;
      const xml = await inflateToStringCapped(slideFile, MAX_UNCOMPRESSED_ENTRY_BYTES, absPath);
      if (xml === null) return null;
      // Same byte-count semantics as the per-entry cap: count UTF-8 bytes,
      // not UTF-16 code units, so a CJK/emoji-heavy deck doesn't slip
      // past the 25 MB cumulative cap (Codex review #10).
      totalBytes += Buffer.byteLength(xml, "utf8");
      if (totalBytes > MAX_UNCOMPRESSED_TOTAL_BYTES) {
        log.warn("PPTX cumulative slide XML exceeds total cap", {
          path: absPath,
          totalBytes,
          cap: MAX_UNCOMPRESSED_TOTAL_BYTES,
        });
        return null;
      }
      const text = paragraphsFromOoxml(xml, "a");
      const idx = slideIndexFromName(slidePath);
      sections.push(`Slide ${idx}:\n${text}`);
    }
    return sections.join("\n\n");
  } catch (err) {
    log.warn("PPTX text extraction failed", {
      path: absPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function slideIndexFromName(name: string): number {
  const m = name.match(/slide(\d+)\.xml$/i);
  return m ? Number(m[1]) : 0;
}

// ────────────────────────────────────────────────────────────────────
// OOXML paragraph extractor (shared by DOCX + PPTX)
// ────────────────────────────────────────────────────────────────────

/**
 * Extract paragraph-segmented text from OOXML.
 *
 * `nsPrefix` is the schema short prefix:
 *   - "w" for WordprocessingML (DOCX)
 *   - "a" for DrawingML text (PPTX slides)
 *
 * For DOCX: paragraphs split on `<w:p>`, runs concatenated within. For
 * PPTX: paragraphs split on `<a:p>` (one bullet/line each).
 *
 * Pragmatic regex parser — good enough for "feed text to an LLM" but
 * does not preserve runs of bold/italics, table layout, or numbered
 * list semantics. Decode the 5 common XML entities so users see real
 * apostrophes/quotes in the prompt.
 */
function paragraphsFromOoxml(xml: string, nsPrefix: "w" | "a"): string {
  const paragraphRe = new RegExp(`<${nsPrefix}:p\\b[^>]*>([\\s\\S]*?)</${nsPrefix}:p>`, "g");
  const runRe = new RegExp(`<${nsPrefix}:t\\b[^>]*>([\\s\\S]*?)</${nsPrefix}:t>`, "g");

  const paragraphs: string[] = [];
  let pMatch: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: standard regex iteration
  while ((pMatch = paragraphRe.exec(xml)) !== null) {
    const inner = pMatch[1] ?? "";
    const runs: string[] = [];
    let rMatch: RegExpExecArray | null;
    runRe.lastIndex = 0;
    // biome-ignore lint/suspicious/noAssignInExpressions: standard regex iteration
    while ((rMatch = runRe.exec(inner)) !== null) {
      runs.push(decodeXmlEntities(rMatch[1] ?? ""));
    }
    if (runs.length > 0) paragraphs.push(runs.join(""));
  }
  // Some OOXML payloads put text outside <p> nodes (e.g. headings in slide
  // layouts). Fall through to a flat <t> sweep if no paragraphs landed.
  if (paragraphs.length === 0) {
    let rMatch: RegExpExecArray | null;
    runRe.lastIndex = 0;
    // biome-ignore lint/suspicious/noAssignInExpressions: standard regex iteration
    while ((rMatch = runRe.exec(xml)) !== null) {
      paragraphs.push(decodeXmlEntities(rMatch[1] ?? ""));
    }
  }
  return paragraphs.join("\n");
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

// ────────────────────────────────────────────────────────────────────
// Dispatcher
// ────────────────────────────────────────────────────────────────────

export interface BinaryDocExtractResult {
  /** The kind we attempted; null when the file isn't a supported binary doc. */
  kind: BinaryDocKind;
  /** Extracted plain text, or null on failure. */
  text: string | null;
}

/**
 * Attempt text extraction for a binary doc on disk. Caller passes the
 * filesystem-absolute path (e.g. `<importsRoot>/<id>/brief.pdf`).
 * Returns `{kind, text}`:
 *   - `kind === null` → not a supported binary doc; caller should treat
 *     the file as plain text or refuse it
 *   - `kind !== null && text === null` → parser failed; caller should
 *     surface the failure to the agent
 *   - both set → ship the text
 */
export async function extractBinaryDocText(absPath: string): Promise<BinaryDocExtractResult> {
  const kind = classifyBinaryDocByPath(absPath);
  if (!kind) return { kind: null, text: null };
  if (kind === "pdf") return { kind, text: await extractPdfText(absPath) };
  if (kind === "docx") return { kind, text: await extractDocxText(absPath) };
  if (kind === "pptx") return { kind, text: await extractPptxText(absPath) };
  return { kind, text: null };
}
