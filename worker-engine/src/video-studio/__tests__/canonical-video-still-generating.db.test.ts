import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  createDbCanonicalVideoGenerateExecutor,
  VIDEO_GENERATION_OUTCOME_UNKNOWN_CODE,
  VIDEO_GENERATION_STILL_RUNNING_CODE,
} from "@/tools/mcp-video-studio.ts";
import { completeCanonicalGeneration } from "../canonical-generation-completion.ts";

const available = await isDbReachable();

/**
 * A sandboxed agent's video call is answered before Cloudflare's 100 s cut
 * while the video keeps generating; calling again with the job id that answer
 * names collects that same job instead of paying for a second one.
 */
describe.skipIf(!available)("a video that outlives one call is collected, not bought twice", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const projectId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  const bytesByKey = new Map<string, Uint8Array>();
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
      bytesByKey.delete(key);
    },
    copy: async () => {},
  };
  const model = "google/veo-3.1-lite";
  const brokerExecutor = (session = sessionId) =>
    createDbCanonicalVideoGenerateExecutor({ pool, taskId, sessionId: session, answerWithinMs: 50 });

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'video-still-generating', $2)`, [teamId, teamId]);
    await pool.query(`INSERT INTO projects (id, team_id, name, slug) VALUES ($1, $2, 'video-still-generating', $3)`, [
      projectId,
      teamId,
      projectId,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'synthetic', 'video', $3)`,
      [userId, `${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'video', $2, $3, $4)`,
      [taskId, teamId, userId, projectId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, cwd_path, status)
       VALUES ($1, $3, '/tmp/video-still-generating', 'running'), ($2, $3, '/tmp/video-still-generating', 'archived')`,
      [sessionId, otherSessionId, taskId],
    );
  });
  afterAll(async () => {
    await pool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool?.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });

  async function jobs() {
    const result = await pool.query<{ id: string; session_id: string; shot_id: string }>(
      `SELECT id, session_id, input->>'shotId' AS shot_id FROM video_generation_jobs WHERE project_id = $1`,
      [projectId],
    );
    return result.rows;
  }

  /** A rejected call's WorkerError fields. */
  async function rejection(call: Promise<unknown>) {
    return (await call.then(
      () => {
        throw new Error("expected the call to answer with an error");
      },
      (caught: unknown) => caught,
    )) as { code?: string; statusCode?: number; message: string };
  }

  /** The still-generating answer, and the job id it tells the agent to call again with. */
  async function stillGenerating(call: Promise<unknown>) {
    const error = await rejection(call);
    expect(error.code).toBe(VIDEO_GENERATION_STILL_RUNNING_CODE);
    expect(error.statusCode).toBe(409);
    const jobId = /call this tool again with shot_id "([0-9a-f-]{36})"/.exec(error.message)?.[1];
    if (!jobId) throw new Error(`answer names no job: ${error.message}`);
    return { jobId, message: error.message };
  }

  async function finish(jobId: string, shotId: string, text: string) {
    // The video worker's claim, then its completion.
    await pool.query(`UPDATE video_generation_jobs SET status = 'running', attempts = 1 WHERE id = $1`, [jobId]);
    await completeCanonicalGeneration(
      { pool, storage },
      { id: jobId, project_id: projectId, team_id: teamId, attempts: 1 },
      { shotId, extension: "mp4", mimeType: "video/mp4", bytes: new TextEncoder().encode(text), model, costUsd: 0.1 },
    );
  }

  test("calling again with the named job id collects the same video; a new take is still a new job", async () => {
    const shotId = randomUUID();
    const first = await stillGenerating(
      brokerExecutor().generateShot({ prompt: "a slow sunrise", model, shotId, aspectRatio: "16:9", duration: 6 }),
    );
    // The wire code the agent reads, pinned as text.
    expect(VIDEO_GENERATION_STILL_RUNNING_CODE).toBe("VIDEO_GENERATION_STILL_RUNNING");
    expect(first.message).toContain("does not start or charge another generation");
    expect((await jobs()).filter((row) => row.shot_id === shotId).map((row) => row.id)).toEqual([first.jobId]);

    // Coming back as told waits on that job: still one job.
    const again = await stillGenerating(
      brokerExecutor().generateShot({ prompt: "a slow sunrise", model, shotId: first.jobId }),
    );
    expect(again.jobId).toBe(first.jobId);
    expect((await jobs()).filter((row) => row.shot_id === shotId)).toHaveLength(1);

    // The video lands; the next collect returns it with the shot's own id, length and shape.
    await finish(first.jobId, shotId, "the one paid video");
    const collected = await brokerExecutor().generateShot({ prompt: "a slow sunrise", model, shotId: first.jobId });
    expect(collected).toMatchObject({ job_id: first.jobId, shot_id: shotId });
    const hint = (collected as { composition_hint: { example: { composition: { items: Record<string, unknown> } } } })
      .composition_hint.example.composition.items[`video-${shotId}`];
    expect(hint).toMatchObject({ width: 1920, height: 1080, durationInFrames: 180 });
    expect((await jobs()).filter((row) => row.shot_id === shotId)).toHaveLength(1);

    // Asking for another take of the shot, with the same words, makes a new video.
    const retake = await stillGenerating(
      brokerExecutor().generateShot({ prompt: "a slow sunrise", model, shotId, aspectRatio: "16:9", duration: 6 }),
    );
    expect(retake.jobId).not.toBe(first.jobId);
    expect((await jobs()).filter((row) => row.shot_id === shotId)).toHaveLength(2);
  });

  test("a job whose provider answer was lost says so, every time, and is never bought again", async () => {
    const first = await stillGenerating(brokerExecutor().generateShot({ prompt: "an unknown outcome", model }));
    await pool.query(`UPDATE video_generation_jobs SET status = 'ambiguous', error = 'submit lost' WHERE id = $1`, [
      first.jobId,
    ]);
    const before = (await jobs()).length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const answer = await rejection(
        brokerExecutor().generateShot({ prompt: "an unknown outcome", model, shotId: first.jobId }),
      );
      expect(answer.code).toBe(VIDEO_GENERATION_OUTCOME_UNKNOWN_CODE);
      expect(answer.code).toBe("VIDEO_GENERATION_OUTCOME_UNKNOWN");
      expect(answer.message).toContain(`(job ${first.jobId})`);
    }
    expect((await jobs()).length).toBe(before);
  });

  test("a collected video that failed names the shot, and retrying that shot queues one new job", async () => {
    const first = await stillGenerating(brokerExecutor().generateShot({ prompt: "a failing shot", model }));
    const shotId = (await jobs()).find((row) => row.id === first.jobId)?.shot_id;
    if (!shotId) throw new Error("job missing");
    await pool.query(`UPDATE video_generation_jobs SET status = 'failed', error = 'provider refused' WHERE id = $1`, [
      first.jobId,
    ]);
    const failed = await rejection(
      brokerExecutor().generateShot({ prompt: "a failing shot", model, shotId: first.jobId }),
    );
    expect(failed.code).toBe("VIDEO_GENERATION_FAILED");
    expect(failed.message).toBe(`provider refused. To retry this shot, call this tool again with shot_id "${shotId}".`);
    const before = (await jobs()).length;
    const retry = await stillGenerating(brokerExecutor().generateShot({ prompt: "a failing shot", model, shotId }));
    expect(retry.jobId).not.toBe(first.jobId);
    expect((await jobs()).length).toBe(before + 1);
  });

  test("another chat naming this chat's job id gets its own new shot, never this video", async () => {
    const mine = await stillGenerating(brokerExecutor().generateShot({ prompt: "my private shot", model }));
    const theirs = await stillGenerating(
      brokerExecutor(otherSessionId).generateShot({ prompt: "their shot", model, shotId: mine.jobId }),
    );
    expect(theirs.jobId).not.toBe(mine.jobId);
    const theirRow = (await jobs()).find((row) => row.id === theirs.jobId);
    expect(theirRow).toMatchObject({ session_id: otherSessionId, shot_id: mine.jobId });
  });
});
