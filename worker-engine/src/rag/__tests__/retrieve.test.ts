/**
 * Sibling tests for retrieveTemplates — Feature 16, Reqs 1.4, 4.1, R-7.
 *
 * Hits the real test DB. Skips when DB unreachable.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";
import { retrieveTemplates } from "../retrieve.ts";

const DB_AVAILABLE = await isDbReachable();
const MODEL = "openai/text-embedding-3-large";
const DIM = 1536;

function vec(seed: number): number[] {
  // Build a unit-ish vector keyed by `seed` so different calls produce
  // distinguishably-different vectors with predictable cosine.
  // Pattern: [seed/N, seed/N + 1/N, ...] truncated mod 1 — no need to
  // be unit-norm because cosine handles magnitude.
  const out = new Array<number>(DIM);
  for (let i = 0; i < DIM; i++) out[i] = ((seed + i) / DIM) % 1;
  return out;
}

async function insertTemplate(
  pool: PgPool,
  data: {
    slug: string;
    source?: "repo" | "promoted";
    kind: "landing" | "dashboard" | "pricing" | "portfolio" | "other";
    name?: string;
    tags?: string[];
    descriptor?: string;
    embedSeed: number;
  },
): Promise<string> {
  const insert = await pool.query<{ id: string }>(
    `INSERT INTO templates (source, source_id, kind, name, tags, html, descriptor, content_hash)
     VALUES ($1, $2, $3, $4, $5, '<html/>', $6, $7) RETURNING id`,
    [
      data.source ?? "repo",
      data.slug,
      data.kind,
      data.name ?? data.slug,
      data.tags ?? [],
      data.descriptor ?? `desc-${data.slug}`,
      `hash-${data.slug}-${data.embedSeed}`,
    ],
  );
  const id = insert.rows[0]?.id ?? "";
  const v = `[${vec(data.embedSeed).join(",")}]`;
  await pool.query(
    `INSERT INTO template_embeddings (template_id, embedding, embed_model, embed_dim)
     VALUES ($1, $2::vector, $3, $4)`,
    [id, v, MODEL, DIM],
  );
  return id;
}

describe.skipIf(!DB_AVAILABLE)("retrieveTemplates — Reqs 1.4, 4.1", () => {
  let pool: PgPool;
  const created: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    await teardownPool();
  });

  afterEach(async () => {
    if (created.length > 0) {
      await pool.query(`DELETE FROM templates WHERE id = ANY($1::uuid[])`, [created]);
      created.length = 0;
    }
  });

  test("Req 4.1 — returns matches above threshold ordered by similarity", async () => {
    // Templates with embedSeed = 0 will be the closest to query vec(0).
    created.push(await insertTemplate(pool, { slug: "ret-1-near", kind: "landing", embedSeed: 0 }));
    created.push(await insertTemplate(pool, { slug: "ret-1-far", kind: "landing", embedSeed: 800 }));

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
    });

    expect(out.length).toBeGreaterThanOrEqual(2);
    // The first match should be the one we seeded as "near".
    expect(out[0]?.sourceId).toBe("ret-1-near");
    // Similarity descends.
    for (let i = 1; i < out.length; i++) {
      expect(out[i - 1]!.similarity).toBeGreaterThanOrEqual(out[i]!.similarity);
    }
  });

  test("Req 4.1 — minSimilarity filter applied BEFORE LIMIT (small corpus stays empty if all below)", async () => {
    created.push(await insertTemplate(pool, { slug: "ret-2-far1", kind: "landing", embedSeed: 800 }));
    created.push(await insertTemplate(pool, { slug: "ret-2-far2", kind: "landing", embedSeed: 1000 }));

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.999, // arbitrarily high — nothing should clear it
      k: 5,
    });
    expect(out).toEqual([]);
  });

  test("Req 4.1 — k cap clamps results", async () => {
    for (let i = 0; i < 4; i++) {
      created.push(await insertTemplate(pool, { slug: `ret-3-${i}`, kind: "landing", embedSeed: i }));
    }
    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 2,
    });
    expect(out.length).toBeLessThanOrEqual(2);
  });

  test("Req 4.1 — k > 5 clamps to 5; k < 1 clamps to 1", async () => {
    for (let i = 0; i < 7; i++) {
      created.push(await insertTemplate(pool, { slug: `ret-3b-${i}`, kind: "landing", embedSeed: i }));
    }
    const above = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 99,
    });
    expect(above.length).toBeLessThanOrEqual(5);

    const below = await retrieveTemplates(pool, vec(0), { embedModel: MODEL, embedDim: DIM, minSimilarity: 0.0, k: 0 });
    expect(below.length).toBeLessThanOrEqual(1);
  });

  test("Req 4.1 — kinds: undefined returns all kinds", async () => {
    created.push(await insertTemplate(pool, { slug: "ret-4-l", kind: "landing", embedSeed: 0 }));
    created.push(await insertTemplate(pool, { slug: "ret-4-d", kind: "dashboard", embedSeed: 1 }));

    const out = await retrieveTemplates(pool, vec(0), { embedModel: MODEL, embedDim: DIM, minSimilarity: 0.0, k: 5 });
    const slugs = out.map((m) => m.sourceId).filter((s) => s.startsWith("ret-4-"));
    expect(slugs.sort()).toContain("ret-4-l");
    expect(slugs.sort()).toContain("ret-4-d");
  });

  test("Req 4.1 — kinds: [] normalized to NULL (same as undefined)", async () => {
    created.push(await insertTemplate(pool, { slug: "ret-5-l", kind: "landing", embedSeed: 0 }));
    created.push(await insertTemplate(pool, { slug: "ret-5-d", kind: "dashboard", embedSeed: 1 }));

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
      kinds: [],
    });
    const slugs = out.map((m) => m.sourceId).filter((s) => s.startsWith("ret-5-"));
    expect(slugs.length).toBeGreaterThanOrEqual(2);
  });

  test("Req 4.1 — kinds: ['dashboard'] excludes other kinds", async () => {
    created.push(await insertTemplate(pool, { slug: "ret-6-l", kind: "landing", embedSeed: 0 }));
    created.push(await insertTemplate(pool, { slug: "ret-6-d", kind: "dashboard", embedSeed: 1 }));

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
      kinds: ["dashboard"],
    });
    const ourMatches = out.filter((m) => m.sourceId.startsWith("ret-6-"));
    expect(ourMatches.every((m) => m.kind === "dashboard")).toBe(true);
  });

  test("Req 4.1 — sources filter excludes 'promoted' when sources=['repo']", async () => {
    created.push(await insertTemplate(pool, { slug: "ret-7-r", source: "repo", kind: "landing", embedSeed: 0 }));
    created.push(await insertTemplate(pool, { slug: "ret-7-p", source: "promoted", kind: "landing", embedSeed: 1 }));

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
      sources: ["repo"],
    });
    const ourMatches = out.filter((m) => m.sourceId.startsWith("ret-7-"));
    expect(ourMatches.every((m) => m.source === "repo")).toBe(true);
  });

  test("Req 1.7 — cross-model rows excluded by embed_model filter", async () => {
    const id1 = await insertTemplate(pool, { slug: "ret-8-active", kind: "landing", embedSeed: 0 });
    const id2 = await insertTemplate(pool, { slug: "ret-8-legacy", kind: "landing", embedSeed: 0 });
    created.push(id1, id2);

    // Mark id2 as a legacy-model row.
    await pool.query(`UPDATE template_embeddings SET embed_model = 'legacy/old-model' WHERE template_id = $1`, [id2]);

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
    });
    const ourMatches = out.filter((m) => m.sourceId.startsWith("ret-8-"));
    expect(ourMatches.map((m) => m.sourceId)).toEqual(["ret-8-active"]);
  });

  test("Req 4.1 — excludedTemplateIds filter honoured", async () => {
    const idA = await insertTemplate(pool, { slug: "ret-9-a", kind: "landing", embedSeed: 0 });
    const idB = await insertTemplate(pool, { slug: "ret-9-b", kind: "landing", embedSeed: 1 });
    created.push(idA, idB);

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
      excludedTemplateIds: [idA],
    });
    const ourMatches = out.filter((m) => m.sourceId.startsWith("ret-9-"));
    expect(ourMatches.map((m) => m.sourceId)).not.toContain("ret-9-a");
    expect(ourMatches.map((m) => m.sourceId)).toContain("ret-9-b");
  });

  test("RagMatch unwraps slots from JSONB safely (string OR object)", async () => {
    const id = await insertTemplate(pool, { slug: "ret-10-slots", kind: "landing", embedSeed: 0 });
    created.push(id);
    await pool.query(`UPDATE templates SET slots = '{"headline": "x"}'::jsonb WHERE id = $1`, [id]);

    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0.0,
      k: 5,
    });
    const m = out.find((r) => r.sourceId === "ret-10-slots");
    expect(m).toBeDefined();
    expect(m?.slots).toEqual({ headline: "x" });
  });
});
