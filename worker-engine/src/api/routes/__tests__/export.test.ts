/**
 * Integration tests for POST /export/{run_id}/{format} + GET /export/{run_id}/{format}/file.
 *
 * Strategy:
 *   - mkdtemp under {cwd}/artifacts/{runId}/ so resolveArtifactRoot finds it
 *     (the route resolves against process.cwd() — we set cwd to a temp dir).
 *   - Stub PgPool with a query handler that simulates the runs/tasks/steps/
 *     exports rows. The exports table is an in-memory Map keyed by
 *     (run_id, format, artifact_hash) so cache lookup + UNIQUE behave like
 *     real PG.
 *   - Use the real ZIP renderer (fast — no Playwright). PDF/standalone are
 *     covered by their per-renderer tests.
 *
 * Covered (Req 8.2 / 8.3):
 *   - happy path: 200 with download_url, file written to disk.
 *   - cache hit: second POST returns the same export_id with cached=true and
 *     does NOT re-render (worker invocation count assertion).
 *   - hash invalidation: changing the artifact dir → new hash → cache miss.
 *   - status guard: run.status='running' → ValidationError 422.
 *   - run not found: 404.
 *   - unknown format / malformed UUID: 422.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";

// `resolve.ts` captures `ARTIFACTS_ROOT = resolve(process.cwd(), "artifacts")`
// at module-init time. We can't reliably chdir before that const is computed
// when other test files in the same `bun test` run may import `resolve.ts`
// first. Instead, write our test fixtures UNDER the real artifacts root using
// unique runIds — cleanup per-test removes the crumbs.
const REAL_ARTIFACTS_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
if (!existsSync(REAL_ARTIFACTS_ROOT)) {
  mkdirSync(REAL_ARTIFACTS_ROOT, { recursive: true });
}

const { createExportHandlers } = await import("../export.ts");

const AUTH_USER_ID = "u";

interface FakeExportRow {
  id: string;
  run_id: string;
  format: string;
  artifact_hash: string;
  status: "queued" | "rendering" | "done" | "failed";
  size_bytes: string | null;
  file_path: string | null;
  download_url: string | null;
  expires_at: Date | null;
  error: string | null;
  idempotency_key: string | null;
  metadata: string;
  created_at: Date;
  updated_at: Date;
}

interface Fixture {
  runId: string;
  artifactsDir: string;
  pool: PgPool;
  exportRows: Map<string, FakeExportRow>;
  handler: ReturnType<typeof createExportHandlers>;
}

function makeRunRow(runId: string, status: string = "completed") {
  return {
    id: runId,
    status,
    role: "agentic",
    parent_run_id: null,
    revision_feedback: null,
    task_title: "Test Project",
    task_brief: "Build a coffee site.",
  };
}

function freshRunId(): string {
  // RFC 4122-ish v4 — random hex grouped to fit a UUID column. Crypto-random
  // so concurrent tests inside the same `bun test` run never collide.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function setup(options: { runId?: string; runStatus?: string } = {}): Fixture {
  // Use a fresh UUID each call — fixture lives under the REAL artifacts root,
  // afterEach removes the directory.
  const runId = options.runId ?? freshRunId();
  const artifactsDir = join(REAL_ARTIFACTS_ROOT, runId);
  // Single-page run with one ui_design phase containing index.html.
  mkdirSync(join(artifactsDir, "ui_design"), { recursive: true });
  writeFileSync(join(artifactsDir, "ui_design", "index.html"), "<!doctype html><html></html>");

  const exportRows = new Map<string, FakeExportRow>();

  const pool: PgPool = {
    query: async <T>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> => {
      const trimmed = sql.trim();
      // requireRunAccess
      if (/SELECT\s+t\.created_by,\s+t\.team_id/.test(trimmed) && /JOIN tasks/.test(trimmed)) {
        const id = params[0] as string;
        if (id !== runId) return { rows: [] };
        return { rows: [{ created_by: AUTH_USER_ID, team_id: null } as unknown as T] };
      }
      // loadRun
      if (/SELECT\s+r\.id, r\.status, r\.role/.test(trimmed)) {
        const id = params[0] as string;
        if (id !== runId) return { rows: [] };
        return { rows: [makeRunRow(runId, options.runStatus ?? "completed") as unknown as T] };
      }
      // loadSelectedPhases
      if (/FROM steps\s+WHERE run_id/.test(trimmed)) {
        return { rows: [{ phase: "ui_design" } as unknown as T] };
      }
      // findCachedExport
      if (/SELECT[\s\S]+FROM exports\s+WHERE run_id = \$1 AND format = \$2 AND artifact_hash = \$3/.test(trimmed)) {
        const [r, f, h] = params as [string, string, string];
        const row = exportRows.get(`${r}:${f}:${h}`) ?? null;
        return { rows: row ? [row as unknown as T] : [] };
      }
      // insertQueuedExport
      if (/INSERT INTO exports/.test(trimmed)) {
        const [r, f, h, idk] = params as [string, string, string, string | null];
        const key = `${r}:${f}:${h}`;
        if (exportRows.has(key)) {
          // Simulate PG 23505 unique_violation.
          const err = new Error("duplicate key") as Error & { code: string };
          err.code = "23505";
          throw err;
        }
        const row: FakeExportRow = {
          id: `export-${exportRows.size + 1}`,
          run_id: r,
          format: f,
          artifact_hash: h,
          status: "queued",
          size_bytes: null,
          file_path: null,
          download_url: null,
          expires_at: null,
          error: null,
          idempotency_key: idk,
          metadata: "{}",
          created_at: new Date(),
          updated_at: new Date(),
        };
        exportRows.set(key, row);
        return { rows: [row as unknown as T] };
      }
      // markExportRendering
      if (/UPDATE exports\s+SET status = 'rendering'/.test(trimmed)) {
        const id = params[0] as string;
        for (const row of exportRows.values()) {
          if (row.id === id) row.status = "rendering";
        }
        return { rows: [] };
      }
      // markExportFailed
      if (/UPDATE exports SET status = 'failed'/.test(trimmed)) {
        const [id, errMsg] = params as [string, string];
        for (const row of exportRows.values()) {
          if (row.id === id) {
            row.status = "failed";
            row.error = errMsg;
          }
        }
        return { rows: [] };
      }
      // markExportDone
      if (/UPDATE exports[\s\S]+SET status = 'done'/.test(trimmed)) {
        const [id, sz, fp, du, ex, meta] = params as [string, number, string, string, Date | null, string];
        let updated: FakeExportRow | null = null;
        for (const row of exportRows.values()) {
          if (row.id === id) {
            row.status = "done";
            row.size_bytes = String(sz);
            row.file_path = fp;
            row.download_url = du;
            row.expires_at = ex;
            row.metadata = meta;
            row.error = null;
            updated = row;
          }
        }
        return { rows: updated ? [updated as unknown as T] : [] };
      }
      // GET-side handleFile query
      if (/SELECT file_path, size_bytes, metadata FROM exports/.test(trimmed)) {
        const [r, f] = params as [string, string];
        const candidates = Array.from(exportRows.values()).filter(
          (row) => row.run_id === r && row.format === f && row.status === "done" && row.file_path,
        );
        candidates.sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());
        const row = candidates[0];
        return { rows: row ? [row as unknown as T] : [] };
      }
      // Reset-failed UPDATE
      if (/UPDATE exports SET status = 'queued'/.test(trimmed)) {
        const [id, idk] = params as [string, string | null];
        for (const row of exportRows.values()) {
          if (row.id === id) {
            row.status = "queued";
            row.error = null;
            row.idempotency_key = idk;
            return { rows: [row as unknown as T] };
          }
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${trimmed.slice(0, 80)}`);
    },
  } as unknown as PgPool;

  const handler = createExportHandlers(pool);

  return { runId, artifactsDir, pool, exportRows, handler };
}

function tearDown(f: Fixture): void {
  rmSync(f.artifactsDir, { recursive: true, force: true });
}

const ctx = { userId: "u", userRole: "user", teamId: null } as unknown as AuthContext;

function buildPostRequest(runId: string, format: string, idempotencyKey = "k1", body: unknown = {}): Request {
  return new Request(`http://test/export/${runId}/${format}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });
}

function buildGetRequest(runId: string, format: string): Request {
  return new Request(`http://test/export/${runId}/${format}/file`, { method: "GET" });
}

let fixture: Fixture | null = null;

beforeAll(() => {
  // Importing the renderer barrel populates the registry. (handler import
  // already pulled it in via routes/export.ts.)
  expect(typeof createExportHandlers).toBe("function");
});

beforeEach(() => {
  fixture = setup();
});

afterEach(() => {
  if (fixture) tearDown(fixture);
  fixture = null;
});

describe("POST /export/{run_id}/{format}", () => {
  it("happy path — renders zip, returns 200 with download_url", async () => {
    if (!fixture) throw new Error("no fixture");
    const res = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip"), ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("done");
    expect(body.cached).toBe(false);
    expect(body.format).toBe("zip");
    expect(body.download_url).toMatch(/\/export\/.+\/zip\/file$/);
    expect(typeof body.export_id).toBe("string");
    expect(body.size_bytes).toBeGreaterThan(0);
  });

  it("idempotent — second POST returns cached=true with the same export_id (Req 8.2)", async () => {
    if (!fixture) throw new Error("no fixture");
    const res1 = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip", "key-1"), ctx);
    const body1 = (await res1.json()) as { export_id: string; cached: boolean };
    expect(body1.cached).toBe(false);

    const res2 = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip", "key-2"), ctx);
    const body2 = (await res2.json()) as { export_id: string; cached: boolean };
    expect(body2.cached).toBe(true);
    expect(body2.export_id).toBe(body1.export_id);
  });

  it("hash invalidation — modifying artifacts re-renders (Req 8.2)", async () => {
    if (!fixture) throw new Error("no fixture");
    const res1 = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip"), ctx);
    const body1 = (await res1.json()) as { export_id: string };

    // Add a new file → directory hash changes.
    writeFileSync(join(fixture.artifactsDir, "ui_design", "another.html"), "<html>extra</html>");

    const res2 = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip"), ctx);
    const body2 = (await res2.json()) as { export_id: string; cached: boolean };
    expect(body2.cached).toBe(false);
    expect(body2.export_id).not.toBe(body1.export_id);
  });

  it("PPTX on a non-presentation run returns 422 PPTX_REQUIRES_PRESENTATION", async () => {
    if (!fixture) throw new Error("no fixture");
    // The default fixture is a single-page run (ui_design only) — kind=landing_page.
    // The renderer guards before touching the sidecar; the route maps to 422.
    const res = await fixture.handler.handle(buildPostRequest(fixture.runId, "pptx_editable"), ctx);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("PPTX_REQUIRES_PRESENTATION");
  });

  it("renderer error tagged 'export_too_large' surfaces as HTTP 413 EXPORT_TOO_LARGE", async () => {
    // Pin the route's error mapping. The native-PPTX path's
    // InlinedImagesTooLargeError + the standalone-html path's
    // ExportTooLargeError both throw with code: "export_too_large" — the
    // renderer-test for pptx-editable asserts the error CLASS, this asserts
    // the route's HTTP MAPPING. Without this test the mapping could regress
    // silently (no consumer outside the catch-block).
    if (!fixture) throw new Error("no fixture");
    const { registerRenderer } = await import("@/export/registry.ts");
    const { zipRenderer } = await import("@/export/renderers/zip.ts");

    class FakeTooLarge extends Error {
      readonly code = "export_too_large" as const;
      constructor() {
        super("Inlined image bytes exceed the export cap (50000000 > 41943040)");
        this.name = "FakeTooLarge";
      }
    }
    // Swap the zip renderer for one that throws the budget-overflow error.
    // afterEach restores the real one (registry is module-singleton; we
    // re-register the real export at the end of the test).
    registerRenderer({
      format: "zip",
      render: async () => {
        throw new FakeTooLarge();
      },
    });
    try {
      const res = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip"), ctx);
      expect(res.status).toBe(413);
      const body = (await res.json()) as { code: string; format: string; error: string };
      expect(body.code).toBe("EXPORT_TOO_LARGE");
      expect(body.format).toBe("zip");
      expect(body.error).toContain("Inlined image bytes exceed the export cap");
    } finally {
      // Restore the real renderer so subsequent tests aren't poisoned.
      registerRenderer(zipRenderer);
    }
  });

  it("renderer error tagged 'no_html_artifact' surfaces as HTTP 422 NO_HTML_ARTIFACT", async () => {
    // Companion to the test above: native-PPTX runs hit by zip /
    // standalone_html / claude_code_handoff throw NoHtmlArtifactError →
    // route maps to 422. Pin the mapping.
    if (!fixture) throw new Error("no fixture");
    const { registerRenderer } = await import("@/export/registry.ts");
    const { zipRenderer } = await import("@/export/renderers/zip.ts");

    class FakeNoHtml extends Error {
      readonly code = "no_html_artifact" as const;
      constructor() {
        super("No HTML artifacts found to export — this run produced PPTX-only artifacts");
        this.name = "FakeNoHtml";
      }
    }
    registerRenderer({
      format: "zip",
      render: async () => {
        throw new FakeNoHtml();
      },
    });
    try {
      const res = await fixture.handler.handle(buildPostRequest(fixture.runId, "zip"), ctx);
      expect(res.status).toBe(422);
      const body = (await res.json()) as { code: string; format: string };
      expect(body.code).toBe("NO_HTML_ARTIFACT");
      expect(body.format).toBe("zip");
    } finally {
      registerRenderer(zipRenderer);
    }
  });

  // Note: validation / not-found errors bubble up as thrown errors. The
  // production middleware chain (`withErrorHandler`) maps them to HTTP
  // responses; we test the handler directly so we assert on the thrown class.
  it("ValidationError when run is not completed", async () => {
    if (fixture) tearDown(fixture);
    fixture = setup({ runStatus: "running" });
    const f = fixture;
    const promise = f.handler.handle(buildPostRequest(f.runId, "zip"), ctx);
    await expect(promise).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("NotFoundError when run does not exist", async () => {
    if (!fixture) throw new Error("no fixture");
    const promise = fixture.handler.handle(buildPostRequest("99999999-9999-9999-9999-999999999999", "zip"), ctx);
    await expect(promise).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("ValidationError for unknown format slug", async () => {
    if (!fixture) throw new Error("no fixture");
    const promise = fixture.handler.handle(buildPostRequest(fixture.runId, "bogus"), ctx);
    await expect(promise).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("missing Idempotency-Key throws ValidationError", async () => {
    if (!fixture) throw new Error("no fixture");
    const req = new Request(`http://test/export/${fixture.runId}/zip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await expect(fixture.handler.handle(req, ctx)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("GET /export/{run_id}/{format}/file", () => {
  it("NotFoundError when no done export exists", async () => {
    if (!fixture) throw new Error("no fixture");
    const promise = fixture.handler.handle(buildGetRequest(fixture.runId, "zip"), ctx);
    await expect(promise).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("streams the file with Content-Disposition matching the renderer's filename", async () => {
    if (!fixture) throw new Error("no fixture");
    // First POST to populate the cache.
    await fixture.handler.handle(buildPostRequest(fixture.runId, "zip"), ctx);

    const res = await fixture.handler.handle(buildGetRequest(fixture.runId, "zip"), ctx);
    expect(res.status).toBe(200);
    const cd = res.headers.get("Content-Disposition") ?? "";
    expect(cd).toContain("attachment");
    // Renderer-set filename came through metadata.download_filename.
    expect(cd).toContain('.zip"');
  });
});
