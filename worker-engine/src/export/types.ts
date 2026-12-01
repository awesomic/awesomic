/**
 * Multi-format export contracts (Feature 07).
 *
 * Renderers are pure dispatchers from `(runId, options) → bytes`. Auth,
 * idempotency, cache, hash, SSE coalescing and download streaming are handled
 * once in `routes/export.ts` and the helpers under this directory; each
 * renderer owns only its format-specific bytes-producing logic.
 *
 * Format ids are snake_case end-to-end (DB CHECK, URL path, TS union) to avoid
 * a boundary mapper. The user-facing labels live in the UI menu, not here.
 */

import type { ExportRow } from "./cache.ts";

/**
 * Active export formats. Must be a SUBSET of the DB CHECK in migration 061.
 *
 * PPTX is offered in two flavours, with deliberately different fidelity
 * trade-offs:
 *   - `pptx_screens`: one PNG screenshot per slide, embedded as a full-bleed
 *     Picture. Read-only — the deck looks 1:1 with the website but text is
 *     not editable. The right default for "send this to my CMO".
 *   - `pptx_editable`: native PPT text boxes / pictures / shapes. Editable in
 *     PowerPoint / Keynote / Google Slides, at the cost of some visual
 *     fidelity for decorative gradients and exotic effects.
 */
export const EXPORT_FORMATS = [
  "zip",
  "pdf",
  "pptx_screens",
  "pptx_editable",
  "standalone_html",
  "claude_code_handoff",
  "canva",
] as const;

export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === "string" && (EXPORT_FORMATS as readonly string[]).includes(value);
}

/** Format-specific options carried in the request body. Optional, format dispatches own validation. */
export interface ExportOptions {
  /** PDF: paper size (default A4). */
  size?: "a4" | "letter";
  /** PDF: orientation (default portrait). */
  orientation?: "portrait" | "landscape";
  /** zip / standalone_html / handoff: when set, override the default project name in the filename. */
  filename?: string;
}

/** Light run context handed to renderers that need it (handoff bundles, README). */
export interface ExportRunContext {
  brief: string | null;
  role: string;
  parentRunId: string | null;
  revisionFeedback: string | null;
}

/** Resolved input for a renderer — produced by the route, consumed by the renderer. */
export interface ExportRenderInput {
  runId: string;
  /** Resolved artifact root on disk (F05-aware: prefers index_committed.html). */
  artifactRoot: string;
  /** Project / task name, sanitized for use as a download filename stem. */
  projectName: string;
  options: ExportOptions;
  signal: AbortSignal;
  /** Pre-fetched run context — most renderers ignore; handoff uses for CLAUDE.md. */
  runContext: ExportRunContext;
  /**
   * Authoritative phase list for this run — completed UI/revision steps only.
   * Skipped variants are excluded so a 3-variant run only exports the picked
   * one. Renderers pass this through to `scanArtifactsForExport`.
   */
  selectedPhases: string[];
  /** 0..1 progress + free-form stage label, broadcast over SSE by the route. */
  onProgress?: (pct: number, stage: string) => void;
}

export interface ExportRenderResult {
  /** Absolute path of the produced file under artifacts/{runId}/exports/. */
  filePath: string;
  /** MIME type for the download response. */
  contentType: string;
  /** Suggested download filename (the route applies it via Content-Disposition). */
  filename: string;
  sizeBytes: number;
  /** Free-form metadata persisted on the exports row (e.g. { cli_command, deep_link } for handoff). */
  metadata?: Record<string, unknown>;
}

export interface ExportRenderer {
  format: ExportFormat;
  render(input: ExportRenderInput): Promise<ExportRenderResult>;
}

/** Response shape returned by POST /export/{run_id}/{format}. Mirrored in ui/src/api/exports.ts. */
export interface ExportResponse {
  export_id: string;
  status: ExportRow["status"];
  format: ExportFormat;
  download_url: string | null;
  size_bytes: number | null;
  expires_at: string | null;
  error: string | null;
  cached: boolean;
  metadata: Record<string, unknown>;
}
