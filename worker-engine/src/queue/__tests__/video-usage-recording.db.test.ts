import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { recordVideoJobUsage } from "../video-usage-recording.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedChat(client: PgClient) {
  const teamId = randomUUID();
  const projectId = randomUUID();
  const creatorId = randomUUID();
  const collaboratorId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'video-actor', $2)`, [teamId, teamId]);
  await client.query(`INSERT INTO projects (id, team_id, name, slug) VALUES ($1, $2, 'video-actor', $3)`, [
    projectId,
    teamId,
    projectId,
  ]);
  await client.query(`INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)`, [
    creatorId,
    `${creatorId}@video-actor.test`,
    collaboratorId,
    `${collaboratorId}@video-actor.test`,
  ]);
  await client.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'chat', $2, $3, $4)`, [
    taskId,
    teamId,
    creatorId,
    projectId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/video-actor')`, [
    sessionId,
    taskId,
  ]);
  let seq = 0;
  const userMessage = (authorId: string, at: string) =>
    client.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, 'user', 'message', $4::jsonb, $5)`,
      [randomUUID(), sessionId, ++seq, JSON.stringify({ type: "message", author: { id: authorId } }), at],
    );
  const job = async (at: string, withSession: boolean) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO video_generation_jobs (id, project_id, job_type, status, task_id, session_id, created_at)
       VALUES ($1, $2, 'video', 'running', $3, $4, $5)`,
      [id, projectId, taskId, withSession ? sessionId : null, at],
    );
    return id;
  };
  const billedUser = async (jobId: string) => {
    const usage = { jobId, projectId, taskId, jobType: "video", model: "google/veo-3.1-lite", costUsd: 0.5 };
    expect(await recordVideoJobUsage(client as unknown as PgPool, usage)).toEqual({ recorded: true });
    const row = await client.query<{ user_id: string }>(
      `SELECT user_id FROM usage_records WHERE raw_usage_json->>'video_generation_job_id' = $1`,
      [jobId],
    );
    return row.rows[0]?.user_id;
  };
  return { creatorId, collaboratorId, userMessage, job, billedUser };
}

describe.skipIf(!DB_AVAILABLE)("recordVideoJobUsage billing actor (db)", () => {
  test("bills the author of the turn that queued the job, not the chat creator", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      await chat.userMessage(chat.creatorId, "2026-01-01T09:00:00Z");
      await chat.userMessage(chat.collaboratorId, "2026-01-01T10:00:00Z");
      const jobId = await chat.job("2026-01-01T10:01:00Z", true);
      await chat.userMessage(chat.creatorId, "2026-01-01T11:00:00Z");

      expect(await chat.billedUser(jobId)).toBe(chat.collaboratorId);
    });
  });

  test("a job with no originating chat turn still bills the chat creator", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      await chat.userMessage(chat.collaboratorId, "2026-01-01T10:00:00Z");
      const jobId = await chat.job("2026-01-01T10:01:00Z", false);

      expect(await chat.billedUser(jobId)).toBe(chat.creatorId);
    });
  });
});
