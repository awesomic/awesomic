/**
 * Crawl worker — picks up `project_url_imports` rows in `queued` state,
 * runs the Playwright crawler, persists artefacts as `project_files`,
 * rewrites DESIGN.md, and emits a project-scoped SSE event.
 *
 * Separate from the agent-run queue (queue-manager.ts) on purpose: a
 * crawl owns its own Chromium process for ~30 s and would otherwise
 * starve real generation jobs of the global concurrency cap. This worker
 * has its own modest concurrency (default 2) and runs alongside the
 * agent dequeue loop in main.ts.
 *
 * Polling pattern: `FOR UPDATE SKIP LOCKED` claims one queued row per
 * tick — the same idiom we use for stuck-job recovery in queue-manager.
 */

import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { writeProjectDesignMdFromCrawl } from "@/api/routes/design-md-write.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import { publishProjectEvent } from "@/events/project-event-bus.ts";
import { buildDesignMdFromCrawlLLM } from "@/lib/url-import/llm-design-md.ts";
import { type CrawlResult, crawlUrl } from "@/lib/url-import/url-crawler.ts";
import { recordBootstrapSkippedRows } from "@/project-files/drive-mirror-files-store.ts";
import { openBackgroundFilesWrite } from "@/project-files/drive-write-through.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { buildFileKey, getStorageDriver } from "@/storage/index.ts";
import { buildDesignMdFromCrawl } from "./crawl-design-md-builder.ts";

const log = createLogger("crawl-worker");

const POLL_INTERVAL_MS = 2_000;
const DEFAULT_CONCURRENCY = 2;

interface ClaimedImport {
  id: string;
  project_id: string;
  team_id: string;
  source_url: string;
  source_domain: string;
  design_md_file_id: string | null;
  created_by: string | null;
}

export interface CrawlWorkerHandle {
  shutdown(): Promise<void>;
}

export function startCrawlWorker(args: {
  pool: PgPool;
  redis: Redis;
  concurrency?: number;
  /** Inject a stub crawler in tests so we don't launch Chromium. */
  crawl?: typeof crawlUrl;
  /** Override the 2 s production poll interval. Tests pass 50 ms. */
  pollIntervalMs?: number;
  /**
   * Anthropic API key for LLM-based DESIGN.md generation. When omitted,
   * the worker falls back to the template builder (`buildDesignMdFromCrawl`).
   * Tests typically leave this unset to avoid real network calls. A function is
   * read per job, so a key saved in Settings after boot applies to the next crawl.
   */
  anthropicApiKey?: string | (() => string | undefined);
  /** Test seam: override the LLM-builder used by `rewriteDesignMd`. */
  buildLlmDesignMd?: typeof buildDesignMdFromCrawlLLM;
  /**
   * Test-only seam: replace the post-persist DESIGN.md rewriter so a test
   * can simulate a crash *after* assets land on disk + DB. Production
   * always uses `writeProjectDesignMdFromCrawl`. Keep this signature
   * narrow on purpose — adding fields invites callers to mock more of
   * the worker than they should.
   */
  _writeDesignMd?: typeof writeProjectDesignMdFromCrawl;
  /** Inject storage in focused worker tests. Production uses the configured driver. */
  storage?: StorageDriver;
}): CrawlWorkerHandle {
  const concurrency = args.concurrency ?? DEFAULT_CONCURRENCY;
  const crawler = args.crawl ?? crawlUrl;
  const llmBuilder = args.buildLlmDesignMd ?? buildDesignMdFromCrawlLLM;
  const llmApiKey = (): string | undefined =>
    typeof args.anthropicApiKey === "function" ? args.anthropicApiKey() : args.anthropicApiKey;
  const writeDesignMd = args._writeDesignMd ?? writeProjectDesignMdFromCrawl;
  const driver = args.storage ?? getStorageDriver();
  const pollIntervalMs = args.pollIntervalMs ?? POLL_INTERVAL_MS;

  let stopped = false;
  let claiming = false;
  const ticks = new Set<Promise<void>>();
  const inflight = new Set<Promise<void>>();

  async function tick(): Promise<void> {
    if (stopped || claiming) return;
    if (inflight.size >= concurrency) return;
    // A claim that waits on a saturated pool outlives the poll interval; letting
    // ticks overlap queues more pool waiters than the pool can ever serve.
    claiming = true;
    try {
      const row = await claimNext(args.pool);
      if (!row) return;
      if (stopped) {
        await releaseClaim(args.pool, row.id);
        return;
      }
      const job = handle(args.pool, args.redis, driver, crawler, llmBuilder, llmApiKey(), writeDesignMd, row).finally(
        () => inflight.delete(job),
      );
      inflight.add(job);
    } finally {
      claiming = false;
    }
  }

  function scheduleTick(): void {
    const scheduled = tick()
      .catch((err) => log.error("crawl-worker tick failed", { error: String(err) }))
      .finally(() => ticks.delete(scheduled));
    ticks.add(scheduled);
  }

  const timer = setInterval(scheduleTick, pollIntervalMs);
  scheduleTick();

  return {
    async shutdown(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      await Promise.allSettled([...ticks]);
      await Promise.allSettled([...inflight]);
    },
  };
}

async function claimNext(pool: PgPool): Promise<ClaimedImport | null> {
  // Claim one queued import. Joining projects gives us team_id which we
  // need to build a tenant-scoped storage key without a second round-trip.
  // Retry transient pool-timeout blips — under burst (concurrency=32 + agent
  // turns) this claim hit "Connection terminated due to connection timeout"
  // and spammed "crawl-worker tick failed" (prod 2026-05-27).
  const r = await withDbRetry(() =>
    pool.query<ClaimedImport>(
      `WITH next AS (
       SELECT i.id
         FROM project_url_imports i
        WHERE i.status = 'queued'
        ORDER BY i.created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE project_url_imports i
        SET status = 'running', updated_at = NOW(), crawl_job_id = COALESCE(i.crawl_job_id, gen_random_uuid())
       FROM next, projects p
      WHERE i.id = next.id AND p.id = i.project_id
     RETURNING i.id, i.project_id, p.team_id, i.source_url, i.source_domain,
               i.design_md_file_id, i.created_by`,
    ),
  );
  return r.rows[0] ?? null;
}

async function releaseClaim(pool: PgPool, importId: string): Promise<void> {
  await pool.query(
    `UPDATE project_url_imports
        SET status = 'queued', updated_at = NOW()
      WHERE id = $1 AND status = 'running'`,
    [importId],
  );
}

async function handle(
  pool: PgPool,
  redis: Redis,
  driver: StorageDriver,
  crawler: typeof crawlUrl,
  llmBuilder: typeof buildDesignMdFromCrawlLLM,
  llmApiKey: string | undefined,
  writeDesignMd: typeof writeProjectDesignMdFromCrawl,
  row: ClaimedImport,
): Promise<void> {
  log.info("crawl start", { import_id: row.id, project_id: row.project_id, url: row.source_url });
  // assetCount is hoisted so the catch path can record real progress when
  // the crash happens AFTER persistArtefacts. Without this, a screenshot /
  // DESIGN.md crash leaves the row at `status='failed', asset_count=0`
  // even though project_files holds the persisted bytes — F09 dashboard
  // then under-reports and the next agent run thinks the crawl produced
  // nothing. See task #2 (a stripe.com crawl).
  let assetCount = 0;
  try {
    const result = await crawler(row.source_url);
    assetCount = await persistArtefacts(pool, driver, row, result);
    await rewriteDesignMd(pool, row, result, llmBuilder, llmApiKey, writeDesignMd);
    await pool.query(
      `UPDATE project_url_imports
         SET status = 'done', asset_count = $2, completed_at = NOW(), updated_at = NOW(), error = NULL
       WHERE id = $1`,
      [row.id, assetCount],
    );
    await publishProjectEvent(redis, row.project_id, {
      type: "project_url_crawled",
      payload: {
        project_id: row.project_id,
        import_id: row.id,
        source_domain: row.source_domain,
        asset_count: assetCount,
        status: "done",
      },
    });
    log.info("crawl done", { import_id: row.id, asset_count: assetCount });
  } catch (err) {
    const internalMessage = err instanceof Error ? err.message : String(err);
    // Full Chromium / Playwright stack traces leak internal hostnames,
    // file paths, and DNS details — keep them in the worker log only.
    // The user-facing copy comes from `classifyCrawlError` so the banner
    // and the persisted `error` column never quote raw browser output.
    log.error("crawl failed", { import_id: row.id, error: internalMessage, asset_count: assetCount });
    const userMessage = classifyCrawlError(internalMessage);
    // 'partial' = some assets persisted before the crash; the row is not
    // a clean success but the consistency dashboard MUST see the real
    // file count or it will lie about what's on disk. 'failed' is reserved
    // for a clean zero-asset crash (network error, SSRF reject, etc.).
    const finalStatus = assetCount > 0 ? "partial" : "failed";
    await pool.query(
      `UPDATE project_url_imports
         SET status = $2, error = $3, asset_count = $4, completed_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [row.id, finalStatus, userMessage, assetCount],
    );
    await publishProjectEvent(redis, row.project_id, {
      type: "project_url_crawl_failed",
      payload: {
        project_id: row.project_id,
        import_id: row.id,
        source_domain: row.source_domain,
        error: userMessage,
        asset_count: assetCount,
        status: finalStatus,
      },
    });
  }
}

/**
 * Map an internal crawl error message to a generic, user-facing string.
 * Keeps Chromium stack traces / DNS resolution details / internal IPs
 * out of `project_url_imports.error` and out of the SSE channel — the
 * banner can quote whatever lands here verbatim.
 */
function classifyCrawlError(message: string): string {
  const m = message.toLowerCase();
  if (m.includes("timeout") || m.includes("timed out")) return "Source page timed out before it finished loading.";
  if (m.includes("net::err_name_not_resolved") || m.includes("dns")) return "Could not resolve the source domain.";
  if (m.includes("net::err_connection") || m.includes("econnrefused")) return "Could not connect to the source page.";
  if (m.includes("net::err_cert") || m.includes("ssl")) return "Source page has an invalid TLS certificate.";
  if (m.includes("ssrf") || m.includes("not permitted") || m.includes("private ip") || m.includes("loopback")) {
    return "Source URL is not permitted.";
  }
  if (m.includes("http_404")) return "Source page returned 404.";
  if (m.includes("http_4") || m.includes("http_5")) return "Source page returned an error response.";
  return "Could not import from the source page.";
}

async function persistArtefacts(
  pool: PgPool,
  driver: StorageDriver,
  row: ClaimedImport,
  result: CrawlResult,
): Promise<number> {
  const specs: PersistSpec[] = [
    {
      name: `${result.domain}-clone.html`,
      mime: "text/html",
      bytes: new TextEncoder().encode(result.cloneHtml),
      kind: "reference",
      assetClass: "website",
      authority: "reference_only",
      reusePolicy: "reference_only",
      sourceKind: "clone_html",
    },
    {
      name: `${result.domain}-design-tokens.json`,
      mime: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(result.designTokens, null, 2)),
      kind: "reference",
      assetClass: "website",
      authority: "reference_only",
      reusePolicy: "reference_only",
      sourceKind: "design_tokens",
    },
    {
      name: `${result.domain}-section-manifest.json`,
      mime: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(result.sectionManifest, null, 2)),
      kind: "reference",
      assetClass: "website",
      authority: "reference_only",
      reusePolicy: "reference_only",
      sourceKind: "section_manifest",
    },
    ...result.sectionScreenshots.map(
      (shot): PersistSpec => ({
        name: shot.filename,
        mime: "image/jpeg",
        bytes: shot.bytes,
        kind: "reference",
        assetClass: "screenshot",
        authority: "reference_only",
        reusePolicy: "reference_only",
        sourceKind: "section_screenshot",
        extraMetadata: { section_index: shot.index },
      }),
    ),
    // Logos / favicons: kind='file' + strict_reuse so the consistency pipeline
    // stages them into <phaseDir>/reference/assets/ on every run.
    ...result.logoAssets.map(
      (logo): PersistSpec => ({
        name: logo.filename,
        mime: logo.contentType,
        bytes: logo.bytes,
        kind: "file",
        assetClass: "logo",
        authority: "canonical",
        reusePolicy: "strict_reuse",
        sourceKind: "logo",
        extraMetadata: { detection_source: logo.source, asset_url: logo.url },
        semanticsMetadata: { detection_source: logo.source },
      }),
    ),
  ];

  let count = 0;
  for (const spec of specs) {
    count += await persistImportFile(pool, driver, row, result, spec);
  }
  return count;
}

interface PersistSpec {
  name: string;
  mime: string;
  bytes: Uint8Array;
  kind: "reference" | "file";
  assetClass: "logo" | "screenshot" | "website" | "graphic" | "other";
  authority: "canonical" | "reference_only";
  reusePolicy: "strict_reuse" | "reference_only";
  sourceKind: string;
  /** Extra fields merged into project_files.metadata. */
  extraMetadata?: Record<string, unknown>;
  /** Extra fields merged into project_file_semantics.metadata. */
  semanticsMetadata?: Record<string, unknown>;
}

async function persistImportFile(
  pool: PgPool,
  driver: StorageDriver,
  row: ClaimedImport,
  result: CrawlResult,
  spec: PersistSpec,
): Promise<number> {
  const fileId = randomUUID();
  const versionNumber = 1;
  const key = buildFileKey({
    teamId: row.team_id,
    projectId: row.project_id,
    fileId,
    versionNumber,
    originalName: spec.name,
  });
  // Response.body is non-null whenever the body init is non-null — TS keeps
  // it nullable because Response can be constructed bodyless. Assert here so
  // the caller doesn't carry a redundant null branch.
  const stream = new Response(Buffer.from(spec.bytes)).body!;
  const { etag } = await driver.put(key, stream, {
    contentType: spec.mime,
    sizeBytes: spec.bytes.byteLength,
  });

  const metadata = {
    source_url: result.finalUrl,
    source_domain: result.domain,
    import_id: row.id,
    source_kind: spec.sourceKind,
    ...spec.extraMetadata,
  };

  // A finished import never wakes a sleeping VM nor fails on an unreachable Drive: it is then owed.
  await using filesWrite = await openBackgroundFilesWrite(row.project_id);

  const drive = filesWrite.drive;
  let owed = filesWrite.owed;
  let name = spec.name;
  if (drive) {
    // Never replace: a re-import or an agent's Drive-only file at this name keeps its bytes.
    const filesNames = await pool.query<{ name: string }>(
      `SELECT name FROM project_files WHERE project_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL`,
      [row.project_id],
    );
    name = await drive
      .writeStoredUnderFreeName(
        { fileId, storageKey: key, sizeBytes: spec.bytes.byteLength },
        { folder: null, name: spec.name, taken: filesNames.rows.map((file) => file.name) },
      )
      .catch((error) => {
        log.warn("import could not reach the Drive; it stays owed", { name: spec.name, error: String(error) });
        owed = true;
        return spec.name;
      });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO project_files (
         id, project_id, kind, name, mime_type, size_bytes, storage_path,
         metadata, upload_status, uploaded_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'active', $9)`,
      [
        fileId,
        row.project_id,
        spec.kind,
        name,
        spec.mime,
        spec.bytes.byteLength,
        key,
        JSON.stringify(metadata),
        row.created_by,
      ],
    );
    const versionId = randomUUID();
    await client.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [versionId, fileId, versionNumber, key, spec.bytes.byteLength, etag, row.created_by],
    );
    await client.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    if (owed) await recordBootstrapSkippedRows(client, row.project_id, [{ fileId, versionId }]);
    await client.query(
      `INSERT INTO project_file_semantics (file_id, asset_class, authority, reuse_policy, classified_by, metadata)
       VALUES ($1, $2, $3, $4, 'heuristic', $5::jsonb)`,
      [
        fileId,
        spec.assetClass,
        spec.authority,
        spec.reusePolicy,
        JSON.stringify({ source_kind: spec.sourceKind, ...spec.semanticsMetadata }),
      ],
    );
    await client.query("COMMIT");
    return 1;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    let durableRowExists: boolean;
    try {
      durableRowExists =
        (await pool.query("SELECT 1 FROM project_files WHERE id = $1 AND storage_path = $2", [fileId, key]))
          .rowCount === 1;
    } catch (reconcileError) {
      throw new AggregateError([err, reconcileError], "crawl upload commit outcome could not be reconciled");
    }
    if (durableRowExists) return 1;
    try {
      await driver.delete(key);
      if (await driver.head(key)) throw new Error("crawl upload compensation readback failed");
    } catch (cleanupError) {
      throw new AggregateError([err, cleanupError], "crawl upload persistence and compensation failed");
    }
    log.warn("persist import file failed", { name: spec.name, kind: spec.kind, error: String(err) });
    return 0;
  } finally {
    client.release();
  }
}

async function rewriteDesignMd(
  pool: PgPool,
  row: ClaimedImport,
  result: CrawlResult,
  llmBuilder: typeof buildDesignMdFromCrawlLLM,
  llmApiKey: string | undefined,
  writeDesignMd: typeof writeProjectDesignMdFromCrawl,
): Promise<void> {
  // Replace the draft DESIGN.md the API handler wrote with one generated
  // from the live crawl. Prefer the LLM builder — it reads the section
  // screenshots + favicon + logo + computed tokens semantically and won't
  // confuse framework-default palettes (Gutenberg / Wix presets) with the
  // brand palette. Falls back to the template builder if the API key is
  // absent or the LLM call throws — DESIGN.md must always exist for the
  // downstream agents.
  const enriched = await runDesignMdBuilder(row, result, llmBuilder, llmApiKey);
  await writeDesignMd(pool, row.project_id, enriched, row.created_by);
}

async function runDesignMdBuilder(
  row: ClaimedImport,
  result: CrawlResult,
  llmBuilder: typeof buildDesignMdFromCrawlLLM,
  llmApiKey: string | undefined,
): Promise<string> {
  if (!llmApiKey) {
    log.info("DESIGN.md generated by template (no Anthropic API key)", { import_id: row.id });
    return buildDesignMdFromCrawl(new URL(row.source_url), result);
  }
  try {
    const md = await llmBuilder(result, { apiKey: llmApiKey });
    log.info("DESIGN.md generated by LLM", { import_id: row.id, length: md.length });
    return md;
  } catch (err) {
    log.warn("LLM DESIGN.md generation failed; falling back to template", {
      import_id: row.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return buildDesignMdFromCrawl(new URL(row.source_url), result);
  }
}
