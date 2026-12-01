/**
 * Sibling tests for reembedTemplates — Feature 16, Req 1.7.
 *
 * Required by AGENTS.md (any new src/jobs/ file ships with happy
 * path + edge case in same commit). Coverage:
 *   1. Happy path — old-model row gets re-embedded with target model
 *   2. Skip — already-target rows increment stats.skipped, no API call
 *   3. Failure isolation — single embed throw increments stats.failed,
 *      others continue
 *
 * Uses the `embed?` injection pattern from ingest-repo-templates.ts so
 * tests don't hit the network.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";
import type { EmbedFn } from "../reembed-templates.ts";
import { reembedTemplates } from "../reembed-templates.ts";

const DB_AVAILABLE = await isDbReachable();
const DIM = 1536;
const OLD_MODEL = "openai/text-embedding-3-small";
const NEW_MODEL = "openai/text-embedding-3-large";

function fakeVector(seed: number): number[] {
  return Array.from({ length: DIM }, (_, i) => ((seed + i) / DIM) % 1);
}

interface EmbedSpy {
  fn: EmbedFn;
  callCount: number;
  inputs: string[];
}
function makeEmbedSpy(seed: number, throwOn?: string): EmbedSpy {
  const spy: EmbedSpy = { fn: async () => fakeVector(seed), callCount: 0, inputs: [] };
  spy.fn = async (text: string) => {
    spy.callCount++;
    spy.inputs.push(text);
    if (throwOn !== undefined && text.includes(throwOn)) {
      throw new Error(`forced failure on input matching '${throwOn}'`);
    }
    return fakeVector(seed);
  };
  return spy;
}

const SILENT_LOG = { info: () => undefined, warn: () => undefined };

async function seedTemplate(
  pool: PgPool,
  slug: string,
  descriptor: string,
  embedModel: string,
  embedDim: number,
): Promise<string> {
  const insert = await pool.query<{ id: string }>(
    `INSERT INTO templates (source, source_id, kind, name, html, descriptor, content_hash)
     VALUES ('repo', $1, 'landing', $1, '<html/>', $2, $3) RETURNING id`,
    [slug, descriptor, `hash-${slug}`],
  );
  const id = insert.rows[0]!.id;
  const vec = `[${fakeVector(0).join(",")}]`;
  await pool.query(
    `INSERT INTO template_embeddings (template_id, embedding, embed_model, embed_dim)
     VALUES ($1, $2::vector, $3, $4)`,
    [id, vec, embedModel, embedDim],
  );
  return id;
}

describe.skipIf(!DB_AVAILABLE)("reembedTemplates — Req 1.7", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    await teardownPool();
  });

  afterEach(async () => {
    await pool.query(`DELETE FROM templates WHERE source = 'repo' AND source_id LIKE 'reembed-test-%'`);
  });

  test("Req 1.7 — happy path: old-model row re-embedded with target model", async () => {
    await seedTemplate(pool, "reembed-test-1", "Test descriptor 1.", OLD_MODEL, DIM);

    const spy = makeEmbedSpy(42);
    const stats = await reembedTemplates(pool, {
      target: { model: NEW_MODEL, dimensions: DIM, apiKey: "k" },
      embed: spy.fn,
      log: SILENT_LOG,
    });

    expect(stats.reembedded).toBeGreaterThanOrEqual(1);
    expect(spy.callCount).toBeGreaterThanOrEqual(1);

    const { rows } = await pool.query<{ embed_model: string }>(
      `SELECT e.embed_model FROM template_embeddings e
         JOIN templates t ON t.id = e.template_id
        WHERE t.source_id = 'reembed-test-1'`,
    );
    expect(rows[0]?.embed_model).toBe(NEW_MODEL);
  });

  test("Req 1.7 — skip: row already on target model is counted as skipped, no embed call", async () => {
    await seedTemplate(pool, "reembed-test-2-skip", "Already current.", NEW_MODEL, DIM);

    // Track only calls for our test's templates by checking inputs.
    const spy = makeEmbedSpy(7);
    const beforeCalls = spy.callCount;
    const stats = await reembedTemplates(pool, {
      target: { model: NEW_MODEL, dimensions: DIM, apiKey: "k" },
      embed: spy.fn,
      log: SILENT_LOG,
    });

    expect(stats.skipped).toBeGreaterThanOrEqual(1);
    // Embed was NOT called for our skip-row. (Other test rows may or may
    // not exist; we assert via inputs that our descriptor wasn't passed.)
    expect(spy.inputs).not.toContain("Already current.");
    // Sanity: spy.callCount didn't grow because of our row specifically.
    // (Can't assert ===0 because the test DB may have other rows.)
    expect(spy.callCount - beforeCalls).toBeLessThan(stats.scanned);
  });

  test("Req 1.7 — failure isolation: single embed throw → stats.failed=1, others continue", async () => {
    await seedTemplate(pool, "reembed-test-3-good", "Good descriptor.", OLD_MODEL, DIM);
    await seedTemplate(pool, "reembed-test-3-bad", "Bad descriptor (will throw).", OLD_MODEL, DIM);
    await seedTemplate(pool, "reembed-test-3-good2", "Another good descriptor.", OLD_MODEL, DIM);

    const spy = makeEmbedSpy(11, "Bad descriptor");
    const stats = await reembedTemplates(pool, {
      target: { model: NEW_MODEL, dimensions: DIM, apiKey: "k" },
      embed: spy.fn,
      log: SILENT_LOG,
    });

    expect(stats.failed).toBeGreaterThanOrEqual(1);
    expect(stats.reembedded).toBeGreaterThanOrEqual(2);

    // The two good rows ended up on NEW_MODEL.
    const { rows } = await pool.query<{ source_id: string; embed_model: string }>(
      `SELECT t.source_id, e.embed_model FROM template_embeddings e
         JOIN templates t ON t.id = e.template_id
        WHERE t.source_id LIKE 'reembed-test-3-%' ORDER BY t.source_id`,
    );
    const byId = Object.fromEntries(rows.map((r) => [r.source_id, r.embed_model]));
    expect(byId["reembed-test-3-good"]).toBe(NEW_MODEL);
    expect(byId["reembed-test-3-good2"]).toBe(NEW_MODEL);
    expect(byId["reembed-test-3-bad"]).toBe(OLD_MODEL); // still on old model after failure
  });

  test("idempotent — second run on already-target rows is all skips", async () => {
    await seedTemplate(pool, "reembed-test-4-idem", "Idempotent test.", NEW_MODEL, DIM);

    const spy1 = makeEmbedSpy(3);
    const stats1 = await reembedTemplates(pool, {
      target: { model: NEW_MODEL, dimensions: DIM, apiKey: "k" },
      embed: spy1.fn,
      log: SILENT_LOG,
    });

    const spy2 = makeEmbedSpy(3);
    const stats2 = await reembedTemplates(pool, {
      target: { model: NEW_MODEL, dimensions: DIM, apiKey: "k" },
      embed: spy2.fn,
      log: SILENT_LOG,
    });

    // Second pass touched 0 rows for re-embedding because they're all on target.
    expect(stats2.reembedded).toBe(0);
    expect(stats2.scanned).toBeGreaterThanOrEqual(1);
  });
});
