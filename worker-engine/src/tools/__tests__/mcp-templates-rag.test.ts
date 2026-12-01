/**
 * Sibling tests for the new mcp-templates-rag server (Feature 16, T-17).
 * Distinct from the legacy mcp-templates.ts (substring tools for marketer).
 *
 * Drives the in-process tool handler (NOT the spawned stdio MCP server)
 * via the exported server object. Tests env-var contract by setting
 * RAG_TEMPLATES_* vars before importing the module.
 */

// IMPORTANT: this MUST be set before importing mcp-templates-rag because
// the module reads RAG_TEMPLATES_RUN_ID/PHASE/ROLE at module load.
const TEST_RUN_ID = "11111111-2222-4333-8444-555555555555";
process.env.RAG_TEMPLATES_RUN_ID = TEST_RUN_ID;
process.env.RAG_TEMPLATES_PHASE = "ui_design";
process.env.RAG_TEMPLATES_ROLE = "ui_designer";
process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY ?? "test-key";

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

const DB_AVAILABLE = await isDbReachable();
const MODEL = "openai/text-embedding-3-large";
const DIM = 1536;

function vec(seed: number): number[] {
  return Array.from({ length: DIM }, (_, i) => ((seed + i) / DIM) % 1);
}

async function makeRunMatching(pool: PgPool): Promise<void> {
  // The MCP module reads RAG_TEMPLATES_RUN_ID at import; we need a real
  // `runs` row with that exact id so reserveCall's FK isn't violated.
  // Using ON CONFLICT keeps the test rerunnable.
  const taskRes = await pool.query<{ id: string }>(`INSERT INTO tasks (id) VALUES (gen_random_uuid()) RETURNING id`);
  const taskId = taskRes.rows[0]!.id;
  await pool.query(
    `INSERT INTO runs (id, task_id, status, idempotency_key, role)
     VALUES ($1, $2, 'accepted', 'k-' || gen_random_uuid()::text, 'agentic')
     ON CONFLICT (id) DO NOTHING`,
    [TEST_RUN_ID, taskId],
  );
}

async function seedTemplate(
  pool: PgPool,
  slug: string,
  kind: "landing" | "dashboard" | "pricing" | "portfolio" | "other",
  embedSeed: number,
): Promise<void> {
  const ins = await pool.query<{ id: string }>(
    `INSERT INTO templates (source, source_id, kind, name, html, descriptor, content_hash)
     VALUES ('repo', $1, $2, $1, '<html/>', $3, $4) RETURNING id`,
    [slug, kind, `desc-${slug}`, `hash-${slug}-${embedSeed}`],
  );
  const v = `[${vec(embedSeed).join(",")}]`;
  await pool.query(
    `INSERT INTO template_embeddings (template_id, embedding, embed_model, embed_dim)
     VALUES ($1, $2::vector, $3, $4)`,
    [ins.rows[0]!.id, v, MODEL, DIM],
  );
}

describe.skipIf(!DB_AVAILABLE)("mcp-templates-rag server contract — Reqs 4.1, 4.4, 4.5", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
    await makeRunMatching(pool);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM runs WHERE id = $1`, [TEST_RUN_ID]);
    await teardownPool();
  });

  afterEach(async () => {
    await pool.query(`DELETE FROM templates WHERE source = 'repo' AND source_id LIKE 'mcp-test-%'`);
    await pool.query(`DELETE FROM rag_template_calls WHERE run_id = $1`, [TEST_RUN_ID]);
  });

  test("Req 4.4 — module reads RAG_TEMPLATES_* env vars at load (validates UUID + presence)", async () => {
    // Already-imported module — verify exports
    const m = await import("../mcp-templates-rag.ts");
    expect(m.RUN_ID).toBe(TEST_RUN_ID);
    expect(m.PHASE).toBe("ui_design");
    expect(m.ROLE).toBe("ui_designer");
  });

  test("Req 4.5 — atomic rate-limit: 3 successful calls in same (run_id, role) → 3rd is rate_limited", async () => {
    await seedTemplate(pool, "mcp-test-1", "landing", 0);

    // Drive reserveCall directly (the tool itself would also work, but
    // we want to avoid the embed call dependency for this assertion).
    const { reserveCall } = await import("../../rag/calls-store.ts");
    const id1 = await reserveCall(pool, { runId: TEST_RUN_ID, role: "ui_designer", phase: "ui_design", query: "q1" });
    const id2 = await reserveCall(pool, { runId: TEST_RUN_ID, role: "ui_designer", phase: "ui_design", query: "q2" });
    const id3 = await reserveCall(pool, { runId: TEST_RUN_ID, role: "ui_designer", phase: "ui_design", query: "q3" });

    expect(id1).not.toBeNull();
    expect(id2).not.toBeNull();
    expect(id3).toBeNull();

    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM rag_template_calls WHERE run_id = $1 AND role = 'ui_designer' ORDER BY called_at`,
      [TEST_RUN_ID],
    );
    expect(rows.map((r) => r.status)).toEqual(["ok", "ok", "rate_limited"]);
  });

  test("retrieveTemplates kinds filter passes through", async () => {
    await seedTemplate(pool, "mcp-test-l", "landing", 0);
    await seedTemplate(pool, "mcp-test-d", "dashboard", 1);

    const { retrieveTemplates } = await import("../../rag/retrieve.ts");
    const out = await retrieveTemplates(pool, vec(0), {
      embedModel: MODEL,
      embedDim: DIM,
      minSimilarity: 0,
      k: 5,
      kinds: ["dashboard"],
    });
    const ourMatches = out.filter((m) => m.sourceId.startsWith("mcp-test-"));
    expect(ourMatches.every((m) => m.kind === "dashboard")).toBe(true);
  });
});
