/**
 * GET /artifacts/:runId/export/pdf
 *
 * Thin route handler. All the business logic — Chromium lifecycle, concurrency
 * semaphore, manifest fetch, PDF caching, page-by-page render — lives in
 * `@/presentations/pdf-export-service.ts` so this file is just HTTP parsing
 * and response shaping.
 */

import type { PgPool } from "@/db/pool.ts";
import { exportPresentationPdf } from "@/presentations/pdf-export-service.ts";
import { isValidUUID } from "@/shared/index.ts";

export function createPresentationPdfHandler(pool?: PgPool) {
  return async function handlePresentationPdf(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const match = url.pathname.match(/\/artifacts\/([^/]+)\/export\/pdf$/);
    if (!match) {
      return json(404, { error: "Not Found", code: "NOT_FOUND" });
    }
    const runId = match[1]!;
    if (!isValidUUID(runId)) {
      return json(404, { error: "Not Found", code: "NOT_FOUND" });
    }

    const result = await exportPresentationPdf(runId, pool);
    if (!result.ok) {
      if (result.reason === "render_failed") {
        return json(500, { error: "PDF export failed", code: "EXPORT_FAILED" });
      }
      return json(404, { error: "Not Found", code: "NOT_FOUND" });
    }

    return new Response(new Uint8Array(result.pdf), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="presentation-${runId}.pdf"`,
        "Cache-Control": "no-cache",
        "X-Awesomic-Pdf-Cache": result.cacheHit ? "hit" : "miss",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
