import { beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { WorkerError } from "@/shared/index.ts";
import { createGalleryDetectHandler } from "./gallery-detect.ts";

const DB_AVAILABLE = await isDbReachable();
const STUDIO = "https://studio.awesomic.com";
const EMPTY = JSON.stringify({ models: [], category_hint: null });

const actor = (userId: string, teamId: string | null = null, userRole = "user") =>
  ({ userId, teamId, userRole }) as unknown as AuthContext;

function detectRequest(url: unknown): Request {
  return new Request("http://local.test/trends/detect", { method: "POST", body: JSON.stringify({ url }) });
}

async function insertTeam(client: PgClient): Promise<string> {
  const slug = `b2-${crypto.randomUUID()}`;
  const result = await client.query<{ id: string }>(
    `INSERT INTO teams (name, slug) VALUES ($1, $1) RETURNING id::text`,
    [slug],
  );
  return result.rows[0]?.id ?? "";
}

async function insertUser(client: PgClient, teamId: string | null): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO users (email, name, team_id) VALUES ('b2-' || gen_random_uuid() || '@example.test', 'Maker', $1)
     RETURNING id::text`,
    [teamId],
  );
  return result.rows[0]?.id ?? "";
}

interface ChatFixture {
  owner: string;
  teamId: string | null;
  provider: string;
  executionContext?: Record<string, unknown>;
  usage?: { type: string; model: string }[];
}

/** One task with one session; returns both ids. */
async function insertChat(client: PgClient, chat: ChatFixture): Promise<{ taskId: string; sessionId: string }> {
  const task = await client.query<{ id: string }>(
    `INSERT INTO tasks (created_by, team_id) VALUES ($1, $2) RETURNING id::text`,
    [chat.owner, chat.teamId],
  );
  const taskId = task.rows[0]?.id ?? "";
  const sessionId = crypto.randomUUID();
  await client.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, $3, '/tmp/b2')`, [
    sessionId,
    taskId,
    chat.provider,
  ]);
  await client.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES (gen_random_uuid(), $1, 1, 'user', 'message', $2::jsonb),
            (gen_random_uuid(), $1, 2, 'assistant', 'message', '{"executionContext":{"model":"codex"}}'::jsonb)`,
    [sessionId, JSON.stringify({ text: "make a page", executionContext: chat.executionContext })],
  );
  for (const usage of chat.usage ?? []) {
    await client.query(`INSERT INTO usage_records (session_id, type, model) VALUES ($1, $2, $3)`, [
      sessionId,
      usage.type,
      usage.model,
    ]);
  }
  return { taskId, sessionId };
}

/** A gallery item whose submitted link is `submittedUrl`; returns its showcase link. */
async function showcaseOf(client: PgClient, submittedUrl: string | null): Promise<string> {
  const item = await client.query<{ id: string }>(
    `INSERT INTO gallery_items (title, category, submitted_url) VALUES ('Shown', 'landing-page', $1) RETURNING id::text`,
    [submittedUrl],
  );
  return `${STUDIO}/showcase/${item.rows[0]?.id}`;
}

describe.skipIf(!DB_AVAILABLE)("POST /trends/detect (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("every chat link spelling resolves the same task's models for the author", async () => {
    await withTx(pool, async (client) => {
      const detect = createGalleryDetectHandler(client as unknown as PgPool);
      const teamId = await insertTeam(client);
      const owner = await insertUser(client, teamId);
      const { taskId, sessionId } = await insertChat(client, {
        owner,
        teamId,
        provider: "claude",
        executionContext: { provider: "claude", model: "claude-opus-5-5", imageModel: "google/gemini-3.1-flash-image" },
        usage: [
          { type: "token", model: "claude-opus-4-8" },
          { type: "image_gen", model: "google/gemini-3.1-flash-image" },
        ],
      });
      const expected = {
        models: ["claude-code", "claude-opus-4-8[1m]", "claude-opus-5-5", "google/gemini-3.1-flash-image"],
        category_hint: null,
      };
      const showcase = await showcaseOf(client, `${STUDIO}/share/agent/${sessionId}/preview`);
      for (const link of [
        `${STUDIO}/tasks/${taskId}`,
        `${STUDIO}/tasks/${taskId}?preview=1`,
        `${STUDIO}/share/agent/${sessionId}/preview?file=index.html`,
        showcase,
      ]) {
        const response = await detect(detectRequest(link), actor(owner, teamId));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(expected);
      }
    });
  });

  test("a teammate and an admin get the models; an outsider gets the same empty answer as a missing task", async () => {
    await withTx(pool, async (client) => {
      const detect = createGalleryDetectHandler(client as unknown as PgPool);
      const teamId = await insertTeam(client);
      const owner = await insertUser(client, teamId);
      const teammate = await insertUser(client, teamId);
      const outsider = await insertUser(client, await insertTeam(client));
      const { taskId, sessionId } = await insertChat(client, {
        owner,
        teamId,
        provider: "codex",
        usage: [{ type: "video_gen", model: "google/veo-3.1-lite" }],
      });
      const text = async (link: unknown, ctx: AuthContext) => (await detect(detectRequest(link), ctx)).text();
      const withModels = JSON.stringify({ models: ["codex", "google/veo-3.1-lite"], category_hint: "videos" });

      const ownShowcase = await showcaseOf(client, `${STUDIO}/tasks/${taskId}`);
      expect(await text(`${STUDIO}/tasks/${taskId}`, actor(teammate, teamId))).toBe(withModels);
      expect(await text(ownShowcase, actor(teammate, teamId))).toBe(withModels);
      // One hop only: a showcase pointing at another showcase stops there, even for the team.
      expect(await text(await showcaseOf(client, ownShowcase), actor(teammate, teamId))).toBe(EMPTY);
      expect(await text(`${STUDIO}/tasks/${taskId}`, actor(crypto.randomUUID(), null, "admin"))).toBe(withModels);
      for (const link of [
        `${STUDIO}/tasks/${taskId}`,
        `${STUDIO}/share/agent/${sessionId}/preview`,
        ownShowcase,
        `${STUDIO}/tasks/${crypto.randomUUID()}`,
        `${STUDIO}/share/agent/${crypto.randomUUID()}/preview`,
        `${STUDIO}/tasks/not-a-uuid`,
        `${STUDIO}/t/1'; DROP TABLE tasks; --`,
        `${STUDIO}/showcase/${crypto.randomUUID()}`,
        await showcaseOf(client, null),
        await showcaseOf(client, ownShowcase),
        `${STUDIO}/tasks/${taskId}/files`,
        `/tasks/${taskId}`,
        "not a url at all ::",
        "",
      ]) {
        expect(await text(link, actor(outsider, null))).toBe(EMPTY);
      }
    });
  });

  test("a Cursor turn with no usage rows is still detected from the admitted execution context", async () => {
    await withTx(pool, async (client) => {
      const detect = createGalleryDetectHandler(client as unknown as PgPool);
      const owner = await insertUser(client, null);
      const cursor = await insertChat(client, {
        owner,
        teamId: null,
        provider: "cursor",
        executionContext: { provider: "cursor", model: "cursor/composer-2.5" },
      });
      const response = await detect(detectRequest(`${STUDIO}/tasks/${cursor.taskId}`), actor(owner));
      expect(await response.json()).toEqual({ models: ["cursor", "cursor/composer-2.5"], category_hint: null });

      const imageOnly = await insertChat(client, {
        owner,
        teamId: null,
        provider: "cursor",
        executionContext: { provider: "cursor", model: "cursor/auto", imageModel: "google/gemini-3.1-flash-image" },
      });
      const poster = await detect(detectRequest(`${STUDIO}/tasks/${imageOnly.taskId}`), actor(owner));
      expect(await poster.json()).toEqual({
        models: ["cursor", "google/gemini-3.1-flash-image"],
        category_hint: "posters",
      });
    });
  });

  test("a body without a string url is a 400, not an empty answer", async () => {
    const detect = createGalleryDetectHandler(pool);
    for (const body of [{ url: 7 }, {}, null]) {
      const request = new Request("http://local.test/trends/detect", { method: "POST", body: JSON.stringify(body) });
      const status = await detect(request, actor(crypto.randomUUID())).then(
        (response) => response.status,
        (err) => (err instanceof WorkerError ? err.statusCode : 500),
      );
      expect(status).toBe(400);
    }
  });
});
