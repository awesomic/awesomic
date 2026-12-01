// "Submit a project" against a real database, a real session folder and the
// real file-share handler: a private page is copied for its owner without ever
// being made public, a stranger's page is refused, and a showcase URL
// resubmits only the caller's own trend. Only the headless browser is stood in.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";

mock.module("@/tools/page-screenshot.ts", () => ({ capturePageScreenshot: async () => false }));

const { createAgentSessionStore } = await import("@/agent/session.ts");
const { createAgentCwdHandler } = await import("../agent-cwd.ts");
const { submitTrendsLink } = await import("../gallery-submit.ts");

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("submitTrendsLink (real Postgres)", () => {
  let pool: PgPool;
  let agentCwd: ReturnType<typeof createAgentCwdHandler>;
  let publishRoot = "";
  const folders: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
    agentCwd = createAgentCwdHandler(pool, createAgentSessionStore(pool), () => {});
    publishRoot = await mkdtemp(join(tmpdir(), "gallery-submit-publish-"));
    folders.push(publishRoot);
  });

  afterAll(async () => {
    await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
  });

  async function seedUser(teamId: string): Promise<AuthContext> {
    const id = randomUUID();
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
      id,
      `gs-${id}@test.local`,
      teamId,
    ]);
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [id, teamId]);
    return {
      userId: id,
      email: `gs-${id}@test.local`,
      name: "u",
      userRole: "user",
      sessionToken: "",
      teamId,
      teamName: null,
      teamRole: "member",
    };
  }

  async function seedChat() {
    const teamId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'gs', $2)`, [teamId, `gs-${teamId}`]);
    const owner = await seedUser(teamId);
    const teammate = await seedUser(teamId);
    const projectId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const cwd = await mkdtemp(join(tmpdir(), "gallery-submit-cwd-"));
    folders.push(cwd);
    await writeFile(join(cwd, "index.html"), '<link rel="stylesheet" href="site.css"><h1>Coffee</h1>');
    await writeFile(join(cwd, "site.css"), "h1 { color: brown; }");
    await writeFile(join(cwd, "notes.md"), "private notes");
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, created_by, visibility, default_access)
       VALUES ($1, $2, 'Coffee', $3, $4, 'team', 'edit')`,
      [projectId, teamId, `gs-${projectId}`, owner.userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Coffee', $2, $3, $4)`,
      [taskId, teamId, owner.userId, projectId],
    );
    await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', $3)`, [
      sessionId,
      taskId,
      cwd,
    ]);
    const url = `https://studio.example.test/share/agent/${sessionId}/preview?file=index.html`;
    return { owner, teammate, sessionId, url };
  }

  const submission = (url: string) => ({
    url,
    title: "Coffee landing",
    category: "landing-page",
    tags: [],
    metadata: { description: "A coffee site." },
    models: [],
  });

  async function sharesOf(sessionId: string) {
    const result = await pool.query<{ path: string; visibility: string }>(
      `SELECT path, visibility FROM agent_session_file_shares WHERE session_id = $1 ORDER BY path`,
      [sessionId],
    );
    return result.rows;
  }

  test("the owner's private page is frozen as the owner with only what it loads, and stays private", async () => {
    const chat = await seedChat();
    expect(await sharesOf(chat.sessionId)).toEqual([]);

    const item = await submitTrendsLink(
      { pool, agentCwd, galleryPublishRoot: publishRoot },
      chat.owner,
      submission(chat.url),
    );

    const files = await pool.query<{ relative_path: string }>(
      `SELECT f.relative_path FROM gallery_publish_files f
         JOIN gallery_publishes p ON p.id = f.gallery_publish_id
        WHERE p.gallery_item_id = $1 AND p.status = 'ready'
        ORDER BY f.relative_path`,
      [item.id],
    );
    expect(files.rows.map((row) => row.relative_path)).toEqual(["index.html", "site.css"]);
    // No share row was written: nothing became public on the way.
    expect(await sharesOf(chat.sessionId)).toEqual([]);
  });

  test("someone who does not own the chat cannot submit its page, and nothing is created", async () => {
    const chat = await seedChat();
    await expect(
      submitTrendsLink({ pool, agentCwd, galleryPublishRoot: publishRoot }, chat.teammate, submission(chat.url)),
    ).rejects.toMatchObject({ statusCode: 403 });
    const items = await pool.query(`SELECT 1 FROM gallery_items WHERE submitted_url = $1`, [chat.url]);
    expect(items.rows).toHaveLength(0);
  });

  test("a showcase URL resubmits the caller's own trend and refuses someone else's", async () => {
    const chat = await seedChat();
    const first = await submitTrendsLink(
      { pool, agentCwd, galleryPublishRoot: publishRoot },
      chat.owner,
      submission(chat.url),
    );
    const showcaseUrl = `https://studio.example.test/showcase/${first.id}`;

    await expect(
      submitTrendsLink({ pool, agentCwd, galleryPublishRoot: publishRoot }, chat.teammate, submission(showcaseUrl)),
    ).rejects.toMatchObject({ statusCode: 400, fields: { url: "not_owner" } });

    const again = await submitTrendsLink(
      { pool, agentCwd, galleryPublishRoot: publishRoot },
      chat.owner,
      submission(showcaseUrl),
    );
    expect(again.submitted_url).toBe(chat.url);
  });
});
