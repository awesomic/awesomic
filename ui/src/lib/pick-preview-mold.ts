/**
 * Route a file to its preview mold. Kind + mime-type aware. The UI's three
 * molds (Raster / Document / Reference) are listed in FINAL-PLAN §4.2.3;
 * this helper is the single mapping source so FileRow, FileInspector, and
 * the canvas tile agree. Pure function — no DOM, no store.
 */

export type PreviewMold = "raster" | "document" | "reference";

export interface FileForMold {
  kind: "file" | "link" | "video" | "design_md" | "generated_artifact";
  mimeType: string | null;
}

const RASTER_MIME_PREFIX = "image/";
const DOCUMENT_MIMES: readonly string[] = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
];

export function pickPreviewMold(file: FileForMold): PreviewMold {
  // `generated_artifact` is intentionally not switched on: no producer
  // writes that kind in this PR, so the case is unreachable today (Codex
  // /review round-5 — 2026-04-22, AGENTS.md § Git, review, and completion 🚫). Sprint 3 ships the
  // producer + the case in the same PR. If a row ever lands before then
  // it falls through to the MIME path (text/html → document) — safe.
  switch (file.kind) {
    case "link":
      return "reference";
    case "design_md":
      return "document";
    case "video":
      return "raster";
    default: {
      const mime = (file.mimeType ?? "").toLowerCase();
      if (mime.startsWith(RASTER_MIME_PREFIX)) return "raster";
      if (DOCUMENT_MIMES.includes(mime)) return "document";
      return "document";
    }
  }
}
