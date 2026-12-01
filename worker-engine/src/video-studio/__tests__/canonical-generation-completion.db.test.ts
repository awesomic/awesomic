import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { startVideoGenerationWorker } from "@/queue/video-generation-worker.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import type { PollVideoResponse } from "@/tools/imagegen/openrouter-video-client.ts";
import { completeCanonicalGeneration } from "../canonical-generation-completion.ts";
import { loadAcceptedGeneratedMedia, readAcceptedGeneratedMedia } from "../canonical-generation-result.ts";

const available = await isDbReachable();

describe.skipIf(!available)("keep my accepted take across cancelled and reclaimed jobs", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const projectId = randomUUID();
  const bytesByKey = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  const storage: StorageDriver = {
    kind: "local",
    put: async (key, stream) => {
      bytesByKey.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
      return { etag: "synthetic" };
    },
    getStream: async (key) => {
      const bytes = bytesByKey.get(key);
      if (!bytes) throw new Error("Missing synthetic storage bytes");
      const stream = new Response(Buffer.from(bytes)).body;
      if (!stream) throw new Error("Missing synthetic stream");
      return stream;
    },
    head: async () => null,
    delete: async (key) => {
      deleted.push(key);
      bytesByKey.delete(key);
    },
    copy: async () => {},
  };
  const output = (text: string) => ({
    shotId: "same-shot",
    extension: "mp4",
    mimeType: "video/mp4",
    bytes: new TextEncoder().encode(text),
    model: "synthetic",
    costUsd: 0.1,
  });
  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'canonical-completion-test', $2)`, [
      teamId,
      teamId,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug) VALUES ($1, $2, 'canonical-completion-test', $3)`,
      [projectId, teamId, projectId],
    );
  });
  afterAll(async () => {
    await pool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });
  async function newJob(attempts = 1) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO video_generation_jobs (id, project_id, job_type, status, attempts, input)
      VALUES ($1, $2, 'video', 'running', $3, '{}')`,
      [id, projectId, attempts],
    );
    return { id, project_id: projectId, team_id: teamId, attempts };
  }
  async function readTake(id: string) {
    const result = await pool.query(
      `SELECT pf.id, pf.current_version_id, pfv.storage_path, pf.metadata->>'source_path' AS path
      FROM project_files pf JOIN project_file_versions pfv ON pfv.id = pf.current_version_id WHERE pf.id = $1`,
      [id],
    );
    const row = result.rows[0];
    return { ...row, text: new TextDecoder().decode(bytesByKey.get(row.storage_path)) };
  }
  test("only the requesting session can read the exact accepted file version and bytes", async () => {
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const siblingId = randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'synthetic', 'delivery', $3)`,
      [userId, `${userId}@test.local`, teamId],
    );
    try {
      await pool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'delivery', $2, $3, $4)`,
        [taskId, teamId, userId, projectId],
      );
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, cwd_path, status) VALUES ($1, $3, '/tmp/video-delivery', 'running'), ($2, $3, '/tmp/video-delivery', 'archived')`,
        [sessionId, siblingId, taskId],
      );
      const job = await newJob();
      await pool.query(`UPDATE video_generation_jobs SET task_id = $2, session_id = $3 WHERE id = $1`, [
        job.id,
        taskId,
        sessionId,
      ]);
      await completeCanonicalGeneration({ pool, storage }, job, output("accepted scoped bytes"));
      const { receipt } = await loadAcceptedGeneratedMedia(pool, { taskId, sessionId, jobId: job.id });
      const identity = { job_id: receipt.job_id, file_id: receipt.file_id, version_id: receipt.version_id };
      const transferred = await readAcceptedGeneratedMedia(pool, { taskId, sessionId, identity }, storage);
      expect(transferred.bytes.toString()).toBe("accepted scoped bytes");
      await expect(
        readAcceptedGeneratedMedia(pool, { taskId, sessionId: siblingId, identity }, storage),
      ).rejects.toMatchObject({ code: "VIDEO_RESULT_UNAVAILABLE" });
      for (const wrong of [
        { ...identity, file_id: randomUUID() },
        { ...identity, version_id: randomUUID() },
        { ...identity, job_id: randomUUID() },
      ]) {
        await expect(
          readAcceptedGeneratedMedia(pool, { taskId, sessionId, identity: wrong }, storage),
        ).rejects.toMatchObject({ code: "VIDEO_RESULT_UNAVAILABLE" });
      }
      await pool.query(`UPDATE tasks SET project_id = NULL WHERE id = $1`, [taskId]);
      await expect(readAcceptedGeneratedMedia(pool, { taskId, sessionId, identity }, storage)).rejects.toMatchObject({
        code: "VIDEO_PROJECT_REQUIRED",
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
  });
  test("distinct jobs sharing a shot retain independent current versions and bytes", async () => {
    const first = await newJob();
    const second = await newJob();
    const old = await completeCanonicalGeneration({ pool, storage }, first, output("accepted first take"));
    if (!old) throw new Error("First take was rejected");
    const original = await readTake(old.fileId);
    const next = await completeCanonicalGeneration({ pool, storage }, second, output("accepted second take"));
    if (!next) throw new Error("Second take was rejected");
    expect(next.fileId).not.toBe(old.fileId);
    expect(next.path).toBe(`video/assets/shots/same-shot/take-${second.id}.mp4`);
    expect(await readTake(old.fileId)).toEqual(original);
    expect((await readTake(next.fileId)).text).toBe("accepted second take");
  });
  test("a second client reclaim rejects the waiting old claim before upload, then preserves the winner", async () => {
    const job = await newJob();
    const reclaimer = await pool.connect();
    let stale: ReturnType<typeof completeCanonicalGeneration> | undefined;
    const before = bytesByKey.size;
    try {
      await reclaimer.query("BEGIN");
      await reclaimer.query(`UPDATE video_generation_jobs SET attempts = 2 WHERE id = $1`, [job.id]);
      stale = completeCanonicalGeneration({ pool, storage }, job, output("stale overwrite"));
      await reclaimer.query("COMMIT");
      expect(await stale).toBeNull();
    } finally {
      await reclaimer.query("ROLLBACK");
      reclaimer.release();
    }
    expect(bytesByKey.size).toBe(before);
    const accepted = await completeCanonicalGeneration({ pool, storage }, { ...job, attempts: 2 }, output("winner"));
    if (!accepted) throw new Error("Winner was rejected");
    const winner = await readTake(accepted.fileId);
    expect(await completeCanonicalGeneration({ pool, storage }, job, output("late old completion"))).toBeNull();
    expect(await readTake(accepted.fileId)).toEqual(winner);
    expect(winner.text).toBe("winner");
  });
  for (const late of ["completed", "failed", "expired", "ambiguous"] as const) {
    test(`real worker claim cannot replace or announce over a reclaimed winner with late ${late}`, async () => {
      const job = await newJob();
      await pool.query(
        `UPDATE video_generation_jobs SET input = '{"prompt":"A slow product close-up"}' WHERE id = $1`,
        [job.id],
      );
      const polled = Promise.withResolvers<void>();
      const providerResult = Promise.withResolvers<PollVideoResponse>();
      const events: string[] = [];
      const statements: string[] = [];
      let claimed = false;
      // Run the real claim SQL against only this synthetic fixture. Queue
      // maintenance and unrelated fixture jobs must never be consumed here.
      const scopedPool = {
        query: async (sql: string, params: unknown[] = []) => {
          statements.push(sql);
          if (sql.includes("video_storage_cleanup_jobs")) return { rows: [], rowCount: 0 };
          if (sql.includes("WITH next AS")) {
            if (claimed) return { rows: [], rowCount: 0 };
            claimed = true;
            return pool.query(
              sql
                .replace("WHERE j.status = 'queued'", "WHERE (j.status = 'queued'")
                .replace("ORDER BY j.created_at", ") AND j.id = $2 ORDER BY j.created_at"),
              [...params, job.id],
            );
          }
          return pool.query(sql, params);
        },
        connect: async () => {
          const client = await pool.connect();
          return {
            query: (sql: string, params?: unknown[]) => {
              statements.push(sql);
              return client.query(sql, params);
            },
            release: () => client.release(),
          };
        },
      } as PgPool;
      const worker = startVideoGenerationWorker({
        pool: scopedPool,
        redis: {
          publish: async (_channel: string, event: string) => {
            events.push(event);
            return 1;
          },
        } as never,
        openrouterApiKey: "synthetic",
        imageGenModel: "synthetic",
        videoGenModel: "google/veo-3.1-lite",
        pollIntervalMs: 100,
        driver: storage,
        videoClient: {
          submitVideoJob: async () => ({
            id: "synthetic-provider-job",
            polling_url: "videos/synthetic-provider-job",
            status: "in_progress",
          }),
          pollVideoJob: async () => {
            polled.resolve();
            return providerResult.promise;
          },
          downloadVideoContent: async () => new TextEncoder().encode("late stale take").buffer,
        },
      });
      try {
        // The first poll waits one interval tick plus five serial DB round-trips, so no
        // fixed budget here survives a loaded host; the runner's --timeout is the hang guard.
        await polled.promise;
        const claim = (
          await pool.query(
            `UPDATE video_generation_jobs SET attempts = attempts + 1, status = 'running' WHERE id = $1 RETURNING attempts`,
            [job.id],
          )
        ).rows[0];
        expect(claim.attempts).toBe(3); // real claim incremented 1 -> 2, reclaim -> 3
        const accepted = await completeCanonicalGeneration(
          { pool, storage },
          { ...job, attempts: claim.attempts },
          output("reclaimed accepted bytes"),
        );
        if (!accepted) throw new Error("Reclaimed take was rejected");
        const winner = await readTake(accepted.fileId);
        if (late === "completed")
          providerResult.resolve({
            id: "synthetic-provider-job",
            polling_url: "videos/synthetic-provider-job",
            status: "completed",
            usage: { cost: 0.5 },
          });
        else
          providerResult.reject(
            new Error(
              late === "ambiguous"
                ? "network disconnected"
                : `OpenRouter video generation ${late}: synthetic terminal result`,
            ),
          );
        await worker.shutdown();
        expect(await readTake(accepted.fileId)).toEqual(winner);
        expect(winner.text).toBe("reclaimed accepted bytes");
        const row = (
          await pool.query(`SELECT status, result_file_id, attempts FROM video_generation_jobs WHERE id = $1`, [job.id])
        ).rows[0];
        expect(row).toEqual({ status: "completed", result_file_id: accepted.fileId, attempts: 3 });
        expect(events).toEqual([]);
        expect(statements.some((sql) => sql.includes("INSERT INTO usage_records"))).toBe(false);
      } finally {
        providerResult.resolve({
          id: "synthetic-provider-job",
          polling_url: "videos/synthetic-provider-job",
          status: "completed",
        });
        await worker.shutdown();
      }
    });
  }

  test("cancellation between download and completion leaves no Files rows or upload", async () => {
    const job = await newJob();
    const before = bytesByKey.size;
    await pool.query(`UPDATE video_generation_jobs SET status = 'cancelled' WHERE id = $1`, [job.id]);
    expect(await completeCanonicalGeneration({ pool, storage }, job, output("cancelled bytes"))).toBeNull();
    expect(bytesByKey.size).toBe(before);
    expect(
      (await pool.query(`SELECT result_file_id FROM video_generation_jobs WHERE id = $1`, [job.id])).rows[0]
        .result_file_id,
    ).toBeNull();
  });
  test("lost COMMIT acknowledgement retains the actually committed result", async () => {
    const job = await newJob();
    const uncertainPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql: string, params?: unknown[]) => {
            const result = await client.query(sql, params);
            if (sql === "COMMIT") throw new Error("lost commit acknowledgement");
            return result;
          },
          release: () => client.release(),
        };
      },
    } as PgPool;
    await expect(
      completeCanonicalGeneration({ pool: uncertainPool, storage }, job, output("committed winner")),
    ).rejects.toThrow("lost commit");
    const row = (await pool.query(`SELECT status, result_file_id FROM video_generation_jobs WHERE id = $1`, [job.id]))
      .rows[0];
    expect(row.status).toBe("completed");
    expect((await readTake(row.result_file_id)).text).toBe("committed winner");
    expect(deleted).toEqual([]);
  });
  test("storage failure rolls back publication and completion", async () => {
    const job = await newJob();
    await expect(
      completeCanonicalGeneration(
        {
          pool,
          storage: {
            ...storage,
            put: async () => {
              throw new Error("storage unavailable");
            },
          },
        },
        job,
        output("unpublished"),
      ),
    ).rejects.toThrow("storage unavailable");
    const row = (await pool.query(`SELECT status, result_file_id FROM video_generation_jobs WHERE id = $1`, [job.id]))
      .rows[0];
    expect(row).toEqual({ status: "running", result_file_id: null });
    const files = await pool.query(
      `SELECT id FROM project_files WHERE project_id = $1 AND metadata->>'generation_job_id' = $2`,
      [projectId, job.id],
    );
    expect(files.rowCount).toBe(0);
  });
});
