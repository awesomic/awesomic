/**
 * Re-embedding backfill (Feature 16, Req 1.7).
 *
 * Gates a model swap: when `config.embedModel` or `config.embedDim` changes,
 * existing rows are stranded with the old vectors. The query path filters
 * `WHERE embed_model = $config AND embed_dim = $config` so cross-model
 * cosine comparisons never happen — but that means retrieval returns 0
 * results until every row is re-embedded.
 *
 * This script walks `template_embeddings`, calls `embedText()` on each
 * row's parent `templates.descriptor`, and atomically updates the row with
 * the new vector + model + dim. Idempotent — safe to re-run.
 *
 * Invocation: `bun run rag:reembed --to=<model> [--dim=<n>]`
 */

import type { PgPool } from "../db/pool.ts";
import { type EmbedResolvedConfig, embedText } from "../lib/embeddings.ts";
import { createLogger } from "../shared/logger.ts";

const log = createLogger("reembed-templates");

/** Embedding fn signature — matches `embedText` from lib/embeddings.ts. Injectable for tests. */
export type EmbedFn = (text: string, config: EmbedResolvedConfig) => Promise<number[]>;

export interface ReembedStats {
  scanned: number;
  reembedded: number;
  skipped: number;
  failed: number;
}

export interface ReembedOptions {
  /** Target model + dim. Caller resolves these from CLI args. */
  target: EmbedResolvedConfig;
  /** Batch size to fetch from DB. Defaults to 50. */
  batchSize?: number;
  /** Embedding fn — defaults to `embedText` from lib/embeddings. Tests inject a stub. */
  embed?: EmbedFn;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

interface RowToReembed {
  template_id: string;
  descriptor: string;
  current_model: string;
  current_dim: number;
}

/**
 * Re-embed every row in `template_embeddings` whose (model, dim) doesn't
 * already match the target. Atomic per row.
 */
export async function reembedTemplates(pool: PgPool, opts: ReembedOptions): Promise<ReembedStats> {
  const stats: ReembedStats = { scanned: 0, reembedded: 0, skipped: 0, failed: 0 };
  const logger = opts.log ?? log;
  const batch = opts.batchSize ?? 50;
  const embed = opts.embed ?? embedText;

  let offset = 0;
  // Loop until we've drained the table.
  while (true) {
    const { rows } = await pool.query<RowToReembed>(
      `SELECT e.template_id, t.descriptor, e.embed_model AS current_model, e.embed_dim AS current_dim
         FROM template_embeddings e
         JOIN templates t ON t.id = e.template_id
        ORDER BY e.template_id
        OFFSET $1 LIMIT $2`,
      [offset, batch],
    );
    if (rows.length === 0) break;
    offset += rows.length;

    for (const row of rows) {
      stats.scanned++;
      if (row.current_model === opts.target.model && row.current_dim === opts.target.dimensions) {
        stats.skipped++;
        continue;
      }
      try {
        const vec = await embed(row.descriptor, opts.target);
        const vecLit = `[${vec.join(",")}]`;
        await pool.query(
          `UPDATE template_embeddings
              SET embedding = $2::vector, embed_model = $3, embed_dim = $4, embedded_at = NOW()
            WHERE template_id = $1`,
          [row.template_id, vecLit, opts.target.model, opts.target.dimensions],
        );
        stats.reembedded++;
      } catch (err) {
        stats.failed++;
        logger.warn(`reembed failed for template_id=${row.template_id}`, { error: (err as Error).message });
      }
    }
  }

  logger.info("reembed pass complete", stats as unknown as Record<string, unknown>);
  return stats;
}
