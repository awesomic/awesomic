/**
 * Repo template ingest (Feature 16, Reqs 1.2, 1.3, 1.5, 1.7, 1.8).
 *
 * Walks the repo-root `templates/<slug>/` directory. Each subdir is one
 * template carrying:
 *   - meta.json — { slug, name, description, kind, tags[] }
 *   - descriptor.md — embedded text (Req 1.5)
 *   - template.html — artifact body (NOT embedded)
 *
 * Idempotent: unchanged content_hash skips the embedding API call (Req 1.3).
 * Reconciles deletes: slugs no longer on disk are removed; cascade clears
 * template_embeddings rows.
 *
 * Advisory lock at job start serializes concurrent runs across workers
 * (matches AGENTS §2.5 / §2.6 ingest-trends pattern). Failure path: log
 * warning + early return; existing rows keep serving.
 *
 * Triggered by `bun run rag:ingest`.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod/v4";

import type { PgPool } from "../db/pool.ts";
import { type EmbedResolvedConfig, embedText } from "../lib/embeddings.ts";
import { sanitizeTemplateContent } from "../lib/sanitize-template-content.ts";
import { createLogger } from "../shared/logger.ts";

const log = createLogger("ingest-repo-templates");

const ADVISORY_LOCK_KEY = "ingest-repo-templates";

/** Valibot in this codebase = Zod v4. meta.json contract. */
const metaSchema = z.object({
  slug: z
    .string()
    .min(1)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  kind: z.enum(["landing", "dashboard", "pricing", "portfolio", "other"]),
  tags: z.array(z.string()).default([]),
  description: z.string().optional(),
});

export type RepoTemplateMeta = z.infer<typeof metaSchema>;

export interface IngestStats {
  scanned: number;
  unchanged: number;
  upserted: number;
  embedded: number;
  failed: number;
  removed: number;
}

export type EmbedFn = (text: string, config: EmbedResolvedConfig) => Promise<number[]>;

export interface IngestOptions {
  /** Repo-root templates directory; defaults to `<repoRoot>/templates`. */
  templatesDir: string;
  /** Embedding config (Req 1.6). */
  embedConfig: EmbedResolvedConfig;
  /** Embedding fn — defaults to `embedText` from lib/embeddings. Tests inject a stub. */
  embed?: EmbedFn;
  /** Optional logger override (CLI scripts may inject a chattier one). */
  log?: IngestLogger;
}

interface IngestLogger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * Run a single ingest pass. Returns stats. Failures within a single
 * template's pipeline are logged + counted; the pass continues for
 * other templates.
 */
export async function ingestRepoTemplates(pool: PgPool, opts: IngestOptions): Promise<IngestStats> {
  const stats: IngestStats = { scanned: 0, unchanged: 0, upserted: 0, embedded: 0, failed: 0, removed: 0 };
  const logger = opts.log ?? log;
  const embed = opts.embed ?? embedText;

  // Acquire transaction-scoped advisory lock so two workers don't both
  // ingest at once. Released automatically when the txn ends.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ADVISORY_LOCK_KEY]);

    const dirEntries = await safeReaddir(opts.templatesDir);
    if (dirEntries === null) {
      logger.warn(`templates directory not found at ${opts.templatesDir} — skipping ingest`);
      await client.query("COMMIT");
      return stats;
    }

    // Track every directory found on disk (regardless of parse success) and
    // every successful ingest separately. The reconcile-delete predicate
    // MUST use the directory set, not the success set — otherwise a
    // template with a temporarily broken meta.json gets its DB row +
    // embeddings nuked even though the directory still exists. Bug caught
    // by PR-A2 review (claude reviewer #301): adversarial sequence is
    // (1) author commits bad meta.json on slug X, (2) cron runs, X throws
    // into catch and is missing from seenSlugs, (3) reconcile-delete fires
    // and removes X's row. Cure: scannedDirSlugs is the set of slugs
    // physically present on disk; that's the correct presence predicate.
    const scannedDirSlugs = new Set<string>();
    const seenSlugs = new Set<string>();

    for (const entry of dirEntries) {
      const slugPath = path.join(opts.templatesDir, entry);
      const isDir = await isDirectory(slugPath);
      if (!isDir) continue;
      stats.scanned++;
      scannedDirSlugs.add(entry);

      try {
        const ingested = await ingestOneTemplate(client, slugPath, opts.embedConfig, embed, logger);
        if (ingested.action === "unchanged") stats.unchanged++;
        else if (ingested.action === "upserted") {
          stats.upserted++;
          if (ingested.embedded) stats.embedded++;
        }
        seenSlugs.add(ingested.slug);
      } catch (err) {
        stats.failed++;
        logger.warn(`ingest failed for ${entry}`, { error: (err as Error).message });
      }
    }

    // Reconcile deletes: any source='repo' row whose slug isn't a
    // directory on disk anymore gets removed. CASCADE clears the
    // embedding row. Uses scannedDirSlugs (physical presence) NOT
    // seenSlugs (successful ingests) — see comment above.
    if (scannedDirSlugs.size > 0) {
      const { rowCount } = await client.query(
        `DELETE FROM templates
          WHERE source = 'repo' AND source_id <> ALL($1::text[])`,
        [Array.from(scannedDirSlugs)],
      );
      stats.removed = rowCount ?? 0;
    } else {
      // If nothing was scanned successfully, do NOT delete everything —
      // a transient ENOENT or permission error must not wipe the corpus.
      logger.warn("no templates seen on this pass — skipping reconcile-delete to avoid corpus wipe");
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    logger.warn("ingest pass aborted", { error: (err as Error).message });
    throw err;
  } finally {
    client.release();
  }

  logger.info("ingest pass complete", stats as unknown as Record<string, unknown>);
  return stats;
}

interface IngestOneResult {
  slug: string;
  action: "unchanged" | "upserted";
  embedded: boolean;
}

async function ingestOneTemplate(
  client: { query: PgPool["query"] },
  slugDir: string,
  embedConfig: EmbedResolvedConfig,
  embed: EmbedFn,
  logger: IngestLogger,
): Promise<IngestOneResult> {
  const metaRaw = await readFile(path.join(slugDir, "meta.json"), "utf8");
  const metaJson: unknown = JSON.parse(metaRaw);
  const parsed = metaSchema.safeParse(metaJson);
  if (!parsed.success) {
    throw new Error(`meta.json invalid: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  }
  const meta = parsed.data;

  const descriptorRaw = await readFile(path.join(slugDir, "descriptor.md"), "utf8");
  const html = await readFile(path.join(slugDir, "template.html"), "utf8");

  const sanitized = sanitizeTemplateContent(descriptorRaw);
  if (sanitized.matchesStripped > 0) {
    logger.warn(`descriptor for ${meta.slug} had ${sanitized.matchesStripped} injection markers stripped`);
  }
  const descriptor = sanitized.text;
  const contentHash = sha256(`${html}\n----\n${descriptor}`);

  // Fast path: existing row with same content_hash AND same embed_model/dim
  // → skip the embedding API call entirely (Req 1.3 idempotency).
  const existing = await client.query<{
    id: string;
    content_hash: string;
    embed_model: string | null;
    embed_dim: number | null;
  }>(
    `SELECT t.id, t.content_hash, e.embed_model, e.embed_dim
       FROM templates t
       LEFT JOIN template_embeddings e ON e.template_id = t.id
      WHERE t.source = 'repo' AND t.source_id = $1`,
    [meta.slug],
  );
  const prior = existing.rows[0];
  if (
    prior &&
    prior.content_hash === contentHash &&
    prior.embed_model === embedConfig.model &&
    prior.embed_dim === embedConfig.dimensions
  ) {
    return { slug: meta.slug, action: "unchanged", embedded: false };
  }

  // Upsert template row first (so the FK target exists for embedding).
  const upsert = await client.query<{ id: string }>(
    `INSERT INTO templates (source, source_id, kind, name, description, tags, html, descriptor, content_hash)
     VALUES ('repo', $1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (source, source_id) DO UPDATE SET
       kind = EXCLUDED.kind,
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       tags = EXCLUDED.tags,
       html = EXCLUDED.html,
       descriptor = EXCLUDED.descriptor,
       content_hash = EXCLUDED.content_hash
     RETURNING id`,
    [meta.slug, meta.kind, meta.name, meta.description ?? null, meta.tags, html, descriptor, contentHash],
  );
  const templateId = upsert.rows[0]!.id;

  // Embed + upsert embedding.
  const vector = await embed(descriptor, embedConfig);
  const vectorLiteral = `[${vector.join(",")}]`;
  await client.query(
    `INSERT INTO template_embeddings (template_id, embedding, embed_model, embed_dim, embedded_at)
     VALUES ($1, $2::vector, $3, $4, NOW())
     ON CONFLICT (template_id) DO UPDATE SET
       embedding = EXCLUDED.embedding,
       embed_model = EXCLUDED.embed_model,
       embed_dim = EXCLUDED.embed_dim,
       embedded_at = EXCLUDED.embedded_at`,
    [templateId, vectorLiteral, embedConfig.model, embedConfig.dimensions],
  );

  return { slug: meta.slug, action: "upserted", embedded: true };
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

async function safeReaddir(dir: string): Promise<string[] | null> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}
