/**
 * Fig-parse worker integration test — runs the full job handler with a stub
 * `extract` seam so we exercise the real DB lifecycle (claimNext's
 * `FOR UPDATE SKIP LOCKED` predicate, the running→done/failed metadata
 * transitions, and the SSE publish) without decoding a real `.fig` or
 * touching object storage. Mirrors crawl-worker.test.ts per §17.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";

import { FIGMA_MIME } from "@/api/routes/files-helpers.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../__tests__/setup.ts";
import type { FigExtractSummary, FigSourceFile } from "./fig-extract-service.ts";
import { FIGMA_PARSE_STATUS } from "./fig-parse-types.ts";
import {
  FENCE_REFUSAL_LOG_INTERVAL_MS,
  INITIAL_FENCE_REFUSAL_LOG_STATE,
  MAX_POLL_INTERVAL_MS,
  nextPollDelayMs,
  POLL_INTERVAL_MS,
  planTickFailureLog,
  startFigParseWorker,
} from "./fig-parse-worker.ts";

const DB_AVAILABLE = await isDbReachable();
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6383";

// The trigger raises with the fence name as its whole message (see
// workspace-rollout/__tests__/workspace-files-mutation-fence-error.test.ts).
const FENCE_MESSAGE = "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED";

// Pure logic — no DB, no timers, runs unconditionally (unlike the
// describe.skipIf(!DB_AVAILABLE) suite below).
describe("nextPollDelayMs", () => {
  test("doubles the delay on repeated failure, capped at MAX_POLL_INTERVAL_MS", () => {
    let delay = POLL_INTERVAL_MS;
    const seen: number[] = [];
    for (let i = 0; i < 8; i++) {
      delay = nextPollDelayMs(delay, "failure", POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS);
      seen.push(delay);
    }
    expect(seen).toEqual([4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000]);
  });

  test("resets to the base interval after a successful claim", () => {
    expect(nextPollDelayMs(MAX_POLL_INTERVAL_MS, "claimed", POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS)).toBe(
      POLL_INTERVAL_MS,
    );
  });

  test("resets to the base interval after an empty queue", () => {
    expect(nextPollDelayMs(MAX_POLL_INTERVAL_MS, "empty", POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS)).toBe(
      POLL_INTERVAL_MS,
    );
  });

  test("leaves the delay untouched on a skipped tick", () => {
    expect(nextPollDelayMs(16_000, "skipped", POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS)).toBe(16_000);
  });
});

describe("planTickFailureLog", () => {
  test("logs a fence refusal at warn, not error", () => {
    const plan = planTickFailureLog(new Error(FENCE_MESSAGE), INITIAL_FENCE_REFUSAL_LOG_STATE, 0);
    expect(plan.level).toBe("warn");
    expect(plan.shouldEmit).toBe(true);
    expect(plan.message).toBe("fig-parse-worker claim blocked by workspace rollout fence");
  });

  test("throttles repeated fence refusals to at most once per interval", () => {
    let state = INITIAL_FENCE_REFUSAL_LOG_STATE;
    const emittedAtMs: number[] = [];
    // 100 ticks one second apart in simulated time — well inside two
    // throttle windows — must never log at `error`, and log at `warn` at
    // most twice (the initial refusal, plus the interval boundary).
    for (let tickIndex = 0; tickIndex < 100; tickIndex++) {
      const nowMs = tickIndex * 1_000;
      const plan = planTickFailureLog(new Error(FENCE_MESSAGE), state, nowMs);
      state = plan.nextFenceState;
      expect(plan.level).toBe("warn");
      if (plan.shouldEmit) emittedAtMs.push(nowMs);
    }
    expect(emittedAtMs).toEqual([0, FENCE_REFUSAL_LOG_INTERVAL_MS]);
    expect(state.consecutiveRefusals).toBe(100);
  });

  test("logs again once the throttle interval elapses, and not a moment before", () => {
    const first = planTickFailureLog(new Error(FENCE_MESSAGE), INITIAL_FENCE_REFUSAL_LOG_STATE, 0);
    const stillThrottled = planTickFailureLog(
      new Error(FENCE_MESSAGE),
      first.nextFenceState,
      FENCE_REFUSAL_LOG_INTERVAL_MS - 1,
    );
    const dueAgain = planTickFailureLog(new Error(FENCE_MESSAGE), first.nextFenceState, FENCE_REFUSAL_LOG_INTERVAL_MS);
    expect(stillThrottled.shouldEmit).toBe(false);
    expect(dueAgain.shouldEmit).toBe(true);
    expect(dueAgain.context.consecutive_refusals).toBe(2);
  });

  test("log context carries the consecutive-refusal count and the streak start time", () => {
    const first = planTickFailureLog(new Error(FENCE_MESSAGE), INITIAL_FENCE_REFUSAL_LOG_STATE, 1_000);
    const second = planTickFailureLog(new Error(FENCE_MESSAGE), first.nextFenceState, 61_000);
    expect(second.context.consecutive_refusals).toBe(2);
    expect(second.context.refusing_since).toBe(new Date(1_000).toISOString());
  });

  test("a non-fence error logs at error level every time, never throttled", () => {
    let state = INITIAL_FENCE_REFUSAL_LOG_STATE;
    for (let i = 0; i < 5; i++) {
      const plan = planTickFailureLog(new Error("decode blew up"), state, i * 10);
      state = plan.nextFenceState;
      expect(plan.level).toBe("error");
      expect(plan.shouldEmit).toBe(true);
      expect(plan.message).toBe("fig-parse-worker tick failed");
      expect(plan.context).toEqual({ error: "Error: decode blew up" });
    }
  });

  test("a fence streak that breaks on a non-fence error resets, rather than inflating the next streak", () => {
    const fenced = planTickFailureLog(new Error(FENCE_MESSAGE), INITIAL_FENCE_REFUSAL_LOG_STATE, 0);
    const other = planTickFailureLog(new Error("connection terminated"), fenced.nextFenceState, 10);
    expect(other.nextFenceState).toEqual(INITIAL_FENCE_REFUSAL_LOG_STATE);
  });
});

async function waitFor<T>(check: () => Promise<T | null>, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe.skipIf(!DB_AVAILABLE)("fig-parse-worker", () => {
  let pool: PgPool;
  let redis: Redis;
  let teamId: string;
  let projectId: string;
  let userId: string;

  async function insertFigFile(status: string, mime = FIGMA_MIME, sizeBytes = 10): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, kind, name, mime_type, size_bytes, storage_path,
         metadata, upload_status, uploaded_by
       ) VALUES ($1, $2, 'file', $3, $4, $5, $6, $7::jsonb, 'active', $8)`,
      [
        id,
        projectId,
        `${id}.fig`,
        mime,
        sizeBytes,
        `figs/${id}.fig`,
        JSON.stringify({ figma_parse_status: status }),
        userId,
      ],
    );
    return id;
  }

  const LARGE_BYTES = 256 * 1024 * 1024 + 1;

  function countingExtract(peak: { max: number; current: number }, delayMs = 200) {
    return async (_pool: PgPool, _driver: unknown, source: FigSourceFile): Promise<FigExtractSummary> => {
      peak.current += 1;
      peak.max = Math.max(peak.max, peak.current);
      await new Promise((r) => setTimeout(r, delayMs));
      peak.current -= 1;
      return {
        indexFileId: `idx-${source.id}`,
        structureFileId: `str-${source.id}`,
        assetFileIds: [],
        nodeCount: 1,
        assetCount: 0,
      };
    };
  }

  async function waitAllDone(ids: string[]): Promise<void> {
    for (const id of ids) await waitFor(readStatus(id));
  }

  function readStatus(fileId: string) {
    return async () => {
      const r = await pool.query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM project_files WHERE id = $1`,
        [fileId],
      );
      const meta = r.rows[0]?.metadata;
      if (!meta) return null;
      const s = meta.figma_parse_status;
      return s === FIGMA_PARSE_STATUS.DONE || s === FIGMA_PARSE_STATUS.FAILED ? meta : null;
    };
  }

  beforeAll(async () => {
    pool = await getTestPool();
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
    try {
      await redis.connect();
    } catch {
      // publishProjectEvent swallows a down redis, so the worker still runs.
    }

    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('fig-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('fig', 'fig-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    const p = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'fig', 'fig-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    projectId = p.rows[0]?.id as string;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    if (redis.status === "ready") redis.disconnect();
    await teardownPool();
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
  });

  test("claims a queued .fig, runs extract, and records the summary as done", async () => {
    const figId = await insertFigFile(FIGMA_PARSE_STATUS.QUEUED);
    // Decoys the claim predicate must skip: an already-done .fig and a
    // queued non-.fig. Neither may be handed to extract.
    await insertFigFile(FIGMA_PARSE_STATUS.DONE);
    await insertFigFile(FIGMA_PARSE_STATUS.QUEUED, "image/png");

    const claimed: FigSourceFile[] = [];
    const extract = async (_pool: PgPool, _driver: unknown, source: FigSourceFile): Promise<FigExtractSummary> => {
      claimed.push(source);
      return {
        indexFileId: "idx-1",
        structureFileId: "str-1",
        assetFileIds: ["a-1", "a-2"],
        nodeCount: 7,
        assetCount: 2,
      };
    };

    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 1,
      pollIntervalMs: 50,
      extract: extract as never,
    });

    try {
      const meta = await waitFor(readStatus(figId));
      expect(meta.figma_parse_status).toBe(FIGMA_PARSE_STATUS.DONE);
      expect(meta.figma_asset_count).toBe(2);
      expect(meta.figma_node_count).toBe(7);
      expect(meta.figma_index_file_id).toBe("idx-1");
      expect(meta.figma_parse_error).toBeNull();
    } finally {
      await handle.shutdown();
    }

    // Exactly the one queued .fig was claimed, with its source fields mapped.
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.id).toBe(figId);
    expect(claimed[0]?.projectId).toBe(projectId);
    expect(claimed[0]?.teamId).toBe(teamId);
  });

  test("marks the row failed and records the error when extract throws", async () => {
    const figId = await insertFigFile(FIGMA_PARSE_STATUS.QUEUED);

    const extract = async (): Promise<FigExtractSummary> => {
      throw new Error("decode blew up");
    };

    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 1,
      pollIntervalMs: 50,
      extract: extract as never,
    });

    try {
      const meta = await waitFor(readStatus(figId));
      expect(meta.figma_parse_status).toBe(FIGMA_PARSE_STATUS.FAILED);
      expect(meta.figma_parse_error).toBe("decode blew up");
    } finally {
      await handle.shutdown();
    }
  });

  test("runs two small .figs concurrently when concurrency allows", async () => {
    const ids = [await insertFigFile(FIGMA_PARSE_STATUS.QUEUED), await insertFigFile(FIGMA_PARSE_STATUS.QUEUED)];
    const peak = { max: 0, current: 0 };

    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 2,
      pollIntervalMs: 25,
      extract: countingExtract(peak) as never,
    });

    try {
      await waitAllDone(ids);
      expect(peak.max).toBe(2);
    } finally {
      await handle.shutdown();
    }
  });

  test("runs a large .fig alone even with concurrency headroom", async () => {
    const ids = [
      await insertFigFile(FIGMA_PARSE_STATUS.QUEUED, FIGMA_MIME, LARGE_BYTES),
      await insertFigFile(FIGMA_PARSE_STATUS.QUEUED, FIGMA_MIME, LARGE_BYTES),
    ];
    const peak = { max: 0, current: 0 };

    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 2,
      pollIntervalMs: 25,
      extract: countingExtract(peak) as never,
    });

    try {
      await waitAllDone(ids);
      expect(peak.max).toBe(1);
    } finally {
      await handle.shutdown();
    }
  });
});
