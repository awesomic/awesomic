/**
 * Tests for the binary-doc text extractor.
 *
 * Runs against REAL PDF / DOCX / PPTX fixtures generated under
 * `test-fixtures/imports/` (see scripts/setup-test-template-db.ts and
 * the parent test fixtures dir). Locks:
 *   - PDF text extraction returns the typed text
 *   - DOCX text extraction handles `<w:p>` paragraphs + XML entities
 *   - PPTX text extraction handles multi-slide ordering
 *   - Dispatcher returns `{kind, text}` correctly
 *   - Failure on missing/garbage file → null, no throw
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import {
  classifyBinaryDocByPath,
  extractBinaryDocText,
  extractDocxText,
  extractPdfText,
  extractPptxText,
  inflateToStringCapped,
} from "../binary-doc-extract.ts";

const PDF_FIXTURE = "test-fixtures/imports/brand-guideline.pdf";
const DOCX_FIXTURE = "test-fixtures/imports/marketing-brief.docx";
const PPTX_FIXTURE = "test-fixtures/imports/pitch.pptx";

describe("classifyBinaryDocByPath", () => {
  test("recognises pdf/docx/pptx by extension", () => {
    expect(classifyBinaryDocByPath("foo.pdf")).toBe("pdf");
    expect(classifyBinaryDocByPath("docs/foo.PDF")).toBe("pdf");
    expect(classifyBinaryDocByPath("brief.docx")).toBe("docx");
    expect(classifyBinaryDocByPath("deck.pptx")).toBe("pptx");
  });

  test("returns null for non-binary-doc extensions", () => {
    expect(classifyBinaryDocByPath("README.md")).toBeNull();
    expect(classifyBinaryDocByPath("App.tsx")).toBeNull();
    expect(classifyBinaryDocByPath("photo.png")).toBeNull();
    expect(classifyBinaryDocByPath("data.xlsx")).toBeNull(); // xlsx not yet supported
    expect(classifyBinaryDocByPath("legacy.doc")).toBeNull(); // .doc not supported
  });
});

describe("extractPdfText", () => {
  test("pulls text from a real PDF", async () => {
    const text = await extractPdfText(PDF_FIXTURE);
    expect(text).not.toBeNull();
    expect(text).toContain("Brand Guideline");
    expect(text).toContain("warm earth tones");
  });

  test("returns null for non-PDF garbage", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pdf-bad-"));
    const garbage = join(tmp, "fake.pdf");
    await writeFile(garbage, "this is not a pdf");
    const text = await extractPdfText(garbage);
    expect(text).toBeNull();
  });

  test("returns null for missing file (no throw)", async () => {
    const text = await extractPdfText("/tmp/does-not-exist-9999.pdf");
    expect(text).toBeNull();
  });
});

describe("extractDocxText", () => {
  test("pulls text from a real DOCX, decoding XML entities", async () => {
    const text = await extractDocxText(DOCX_FIXTURE);
    expect(text).not.toBeNull();
    expect(text).toContain("Acme Marketing Brief");
    expect(text).toContain("B2B SaaS buyers");
    // XML entity decoding: `&amp;` in the XML → `&` in output
    expect(text).toContain("confident & concrete");
  });

  test("paragraph segmentation joins runs in same <w:p>, splits on <w:p>", async () => {
    const text = (await extractDocxText(DOCX_FIXTURE)) ?? "";
    const lines = text.split("\n");
    // 3 paragraphs in fixture → 3 lines
    expect(lines.length).toBe(3);
    expect(lines[0]).toBe("Acme Marketing Brief");
    expect(lines[1]).toBe("Audience: B2B SaaS buyers.");
  });

  test("returns null for non-DOCX garbage", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "docx-bad-"));
    const garbage = join(tmp, "fake.docx");
    await writeFile(garbage, "not a real docx");
    const text = await extractDocxText(garbage);
    expect(text).toBeNull();
  });

  test("refuses zip-bomb-shaped DOCX (uncompressed entry > cap)", async () => {
    // Build a tiny DOCX whose `word/document.xml` inflates to ~12 MB
    // (above the 10 MB per-entry cap). DEFLATE on a long run of one
    // character gives a >100x ratio, so the .docx file on disk is ~50 KB
    // but the extractor would otherwise allocate 12 MB. This is the
    // exact zip-bomb shape Codex review #6 (2026-05-06) flagged.
    const zip = new JSZip();
    const huge = `<w:document><w:body>${"A".repeat(12 * 1024 * 1024)}</w:body></w:document>`;
    zip.file("word/document.xml", huge);
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

    const tmp = await mkdtemp(join(tmpdir(), "docx-bomb-"));
    const bombPath = join(tmp, "bomb.docx");
    await writeFile(bombPath, buf);

    const text = await extractDocxText(bombPath);
    expect(text).toBeNull();
  });

  test("refuses forged DOCX where central directory lies about uncompressed size (Codex review #9 + #10)", async () => {
    // The pre-check that reads `_data.uncompressedSize` is attacker-controlled:
    // a malicious ZIP can claim the entry is 1 byte while inflating to GBs.
    // The streaming inflater is the authoritative guard — once accumulated
    // BYTES (not UTF-16 code units) exceed the cap mid-stream, it pauses
    // the worker chain and bails without holding the full payload.
    //
    // Calls `inflateToStringCapped` (the production helper) directly so a
    // regression to `entry.async("string")` would fail this test — not just
    // the integration boundary (Codex review #10 informational #4).
    const zip = new JSZip();
    const huge = `<w:document><w:body>${"A".repeat(12 * 1024 * 1024)}</w:body></w:document>`;
    zip.file("word/document.xml", huge);
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

    const zipForged = await JSZip.loadAsync(buf);
    const entry = zipForged.file("word/document.xml");
    expect(entry).not.toBeNull();
    const dataField = (entry as unknown as { _data: { uncompressedSize: number } })._data;
    const realSize = dataField.uncompressedSize;
    expect(realSize).toBeGreaterThan(10 * 1024 * 1024); // sanity: real bomb
    dataField.uncompressedSize = 1; // forge: claim it's tiny

    // Even though the pre-check passes (declared size 1), the streaming
    // guard inside `inflateToStringCapped` must catch the overflow and
    // return null without holding the full payload.
    if (!entry) throw new Error("missing entry");
    const result = await inflateToStringCapped(entry, 10 * 1024 * 1024, "forged.docx");
    expect(result).toBeNull();
  });

  test("inflateToStringCapped counts UTF-8 bytes, not UTF-16 code units (Codex review #10)", async () => {
    // A multi-byte UTF-8 payload: a string.length cap would let `string.length=10MB`
    // pass even when actual bytes are 30MB+. Use 🚀 (U+1F680) — 2 UTF-16
    // code units, 4 UTF-8 bytes. 3 M emojis → 6 M code units, 12 M bytes.
    // With a 10 MB byte cap, this MUST be refused.
    const zip = new JSZip();
    const emojiPayload = "🚀".repeat(3 * 1024 * 1024);
    zip.file("word/document.xml", emojiPayload);
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const zipLoaded = await JSZip.loadAsync(buf);
    const entry = zipLoaded.file("word/document.xml");
    expect(entry).not.toBeNull();
    if (!entry) throw new Error("missing entry");
    // Forge the declared size so we exercise the streaming byte counter,
    // not the cheap pre-check.
    const dataField = (entry as unknown as { _data: { uncompressedSize: number } })._data;
    dataField.uncompressedSize = 1;
    const result = await inflateToStringCapped(entry, 10 * 1024 * 1024, "emoji.docx");
    expect(result).toBeNull();
  });
});

describe("extractPptxText", () => {
  test("pulls text from a real PPTX with slide ordering", async () => {
    const text = await extractPptxText(PPTX_FIXTURE);
    expect(text).not.toBeNull();
    expect(text).toContain("Pitch Deck");
    expect(text).toContain("Slide 1:");
    expect(text).toContain("Slide 2:");
    // Slide 2 content must come AFTER Slide 1 marker
    expect((text ?? "").indexOf("Slide 2:")).toBeGreaterThan((text ?? "").indexOf("Slide 1:"));
    expect(text).toContain("5-min onboarding");
  });

  test("returns null for non-PPTX garbage", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pptx-bad-"));
    const garbage = join(tmp, "fake.pptx");
    await writeFile(garbage, "not a pptx");
    const text = await extractPptxText(garbage);
    expect(text).toBeNull();
  });
});

describe("extractBinaryDocText (dispatcher)", () => {
  test("PDF → kind:pdf + text", async () => {
    const r = await extractBinaryDocText(PDF_FIXTURE);
    expect(r.kind).toBe("pdf");
    expect(r.text).toContain("Brand Guideline");
  });

  test("DOCX → kind:docx + text", async () => {
    const r = await extractBinaryDocText(DOCX_FIXTURE);
    expect(r.kind).toBe("docx");
    expect(r.text).toContain("Marketing Brief");
  });

  test("PPTX → kind:pptx + text", async () => {
    const r = await extractBinaryDocText(PPTX_FIXTURE);
    expect(r.kind).toBe("pptx");
    expect(r.text).toContain("Pitch Deck");
  });

  test("non-binary-doc file → kind:null + text:null", async () => {
    const r = await extractBinaryDocText("/some/path.md");
    expect(r.kind).toBeNull();
    expect(r.text).toBeNull();
  });
});
