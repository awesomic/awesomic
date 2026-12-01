/**
 * Vector retrieval over template_embeddings (Feature 16, Reqs 1.4, 4.1).
 *
 * Pure DB function — caller passes the already-embedded query vector.
 * `embedText()` lives in lib/embeddings.ts and is invoked by callers
 * separately so this module is testable without an OpenRouter key.
 *
 * Query notes (§2.7.3):
 *   - <=> is pgvector's cosine-distance operator; similarity = 1 - distance
 *   - Threshold predicate sits BEFORE LIMIT so a small corpus never returns
 *     junk just to fill k (Req 4.1 / Req 5.2)
 *   - WHERE embed_model = $ AND embed_dim = $ filters out cross-model rows
 *     during a swap window (Req 1.7) — never compare across embedding spaces
 *   - JS arg normalization: kinds / excludedTemplateIds of [] or null/undef
 *     normalize to SQL NULL via the `array_length($, 1)` guards. An empty
 *     array filter `kind = ANY('{}')` is always false → 0 results, which
 *     is the wrong default. Callers MAY pass `kinds: []` and expect it to
 *     mean "no filter" — we honour that convention here.
 */

import type { PgPool } from "../db/pool.ts";

export interface RetrieveOptions {
  k?: number;
  /** 0..1; defaults to caller's config.ragMinSimilarity */
  minSimilarity?: number;
  /** Filter by source. undefined / [] = both. */
  sources?: ("repo" | "promoted")[];
  /** Filter by kind. undefined / [] = all kinds. */
  kinds?: string[];
  /** Excluded template ids (e.g. for future per-team hide functionality). undefined / [] = no exclusion. */
  excludedTemplateIds?: string[];
  /** Required: pin the embedding model + dimension (Req 1.7). */
  embedModel: string;
  embedDim: number;
}

export interface RagMatch {
  source: "repo" | "promoted";
  sourceId: string;
  templateId: string;
  title: string;
  kind: string;
  tags: string[];
  similarity: number;
  /** descriptor.md content (the embedded text) */
  descriptor: string;
  /** template.html artifact body */
  html: string;
  slots: Record<string, unknown>;
}

interface DbRow {
  source: "repo" | "promoted";
  source_id: string;
  template_id: string;
  name: string;
  kind: string;
  tags: string[];
  descriptor: string;
  html: string;
  slots: unknown;
  similarity: number;
}

/**
 * Cosine search across template_embeddings.
 *
 * Returns matches ordered by similarity DESC, filtered by:
 *   - similarity >= minSimilarity (BEFORE LIMIT)
 *   - embed_model + embed_dim (cross-model rows excluded — Req 1.7)
 *   - sources (optional)
 *   - kinds (optional)
 *   - NOT excludedTemplateIds (optional)
 */
export async function retrieveTemplates(pool: PgPool, embedding: number[], opts: RetrieveOptions): Promise<RagMatch[]> {
  const k = clampK(opts.k ?? 3);
  const minSim = opts.minSimilarity ?? 0.78;

  // Normalize JS args → SQL NULL for "no filter" (see header comment).
  const sources = nonEmptyOrNull(opts.sources);
  const kinds = nonEmptyOrNull(opts.kinds);
  const excluded = nonEmptyOrNull(opts.excludedTemplateIds);

  // pgvector accepts a `[1.0, 2.0, ...]` literal cast to ::vector.
  const vec = `[${embedding.join(",")}]`;

  const sql = `
    SELECT t.source,
           t.source_id,
           t.id          AS template_id,
           t.name,
           t.kind,
           t.tags,
           t.descriptor,
           t.html,
           t.slots,
           1 - (e.embedding <=> $1::vector) AS similarity
      FROM template_embeddings e
      JOIN templates t ON t.id = e.template_id
     WHERE e.embed_model = $2
       AND e.embed_dim   = $3
       AND 1 - (e.embedding <=> $1::vector) >= $4
       AND ($5::text[] IS NULL OR t.source = ANY($5))
       AND ($6::text[] IS NULL OR t.kind   = ANY($6))
       AND ($7::uuid[] IS NULL OR t.id <> ALL($7))
     ORDER BY e.embedding <=> $1::vector
     LIMIT $8`;

  const { rows } = await pool.query<DbRow>(sql, [
    vec,
    opts.embedModel,
    opts.embedDim,
    minSim,
    sources,
    kinds,
    excluded,
    k,
  ]);

  return rows.map(rowToMatch);
}

function rowToMatch(r: DbRow): RagMatch {
  return {
    source: r.source,
    sourceId: r.source_id,
    templateId: r.template_id,
    title: r.name,
    kind: r.kind,
    tags: r.tags,
    similarity: Number(r.similarity),
    descriptor: r.descriptor,
    html: r.html,
    // AGENTS §4 #12: Bun.sql / pg both can return JSONB as object OR string —
    // guard for safety.
    slots:
      typeof r.slots === "string"
        ? (JSON.parse(r.slots) as Record<string, unknown>)
        : (r.slots as Record<string, unknown>),
  };
}

function clampK(k: number): number {
  if (!Number.isFinite(k) || k < 1) return 1;
  if (k > 5) return 5;
  return Math.floor(k);
}

function nonEmptyOrNull<T>(v: T[] | undefined | null): T[] | null {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v) && v.length === 0) return null;
  return v;
}
