/**
 * What the unread dot is allowed to call "read", against the real query.
 *
 * The dot used to watch `activity_at` — when the chat was last touched — and lit
 * over chats with nothing to open. Narrowing it to the transcript line fixed
 * that and introduced the opposite failure: a chat holding only a question the
 * user must answer, or only the error their turn died of, reported nothing to
 * read. And a chat whose replies are not in our database at all — a human task
 * carried by the marketplace — reported "nothing since it was created", which
 * marks it read forever.
 *
 * These run the route's own SQL rather than asserting its text, because the
 * answer depends on how Postgres treats NULL inside `GREATEST`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTaskStore } from "@/api/task-db.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { createSidebarNavigationRoutes } from "../sidebar-navigation.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("the instant the unread dot compares (database)", () => {
  let pool: PgPool;
  const teamIds: string[] = [];
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const chats: Record<string, string> = {};
  const connectionId = randomUUID();
  let marketplaceTaskSeq = Date.now();
  const CREATED_AT = "2026-03-01T00:00:00.000Z";
  const ROW_AT = "2026-03-02T00:00:00.000Z";
  /** After the briefing line, so a frozen `content_at` is visible as a wrong answer. */
  const TALENT_REPLY_AT = "2026-03-03T00:00:00.000Z";

  /** One chat with one session and one `agent_messages` row of the given type. */
  async function seedChat(label: string, messageType: string | null, content: unknown = { text: "hello" }) {
    const taskId = randomUUID();
    const sessionId = randomUUID();
    chats[label] = taskId;
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, now())`,
      [taskId, label, teamId, userId, projectId, CREATED_AT],
    );
    if (messageType === null) return taskId;
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path, created_at, updated_at)
         VALUES ($1, $2, 'claude', 'idle', $3, $4::timestamptz, $4::timestamptz)`,
      [sessionId, taskId, `/artifacts/tasks/${taskId}`, CREATED_AT],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 1, 'assistant', $3, $4::jsonb, $5::timestamptz)`,
      [randomUUID(), sessionId, messageType, JSON.stringify(content), ROW_AT],
    );
    return taskId;
  }

  /**
   * A talent chat as `briefing-service.ts` creates it: `source = 'human'`, a
   * non-archived `human_briefing` session holding the briefing the user had
   * with Studio, and a marketplace link whose `source_updated_at` is the only
   * local trace a talent reply leaves (`integration.ts` writes it and bumps
   * `tasks.updated_at`; it writes no message row).
   */
  async function seedTalentChat(label: string, sourceUpdatedAt: string = TALENT_REPLY_AT): Promise<string> {
    const taskId = randomUUID();
    const sessionId = randomUUID();
    chats[label] = taskId;
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id, source, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'human', $6::timestamptz, now())`,
      [taskId, label, teamId, userId, projectId, CREATED_AT],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, purpose, cwd_path, created_at, updated_at)
         VALUES ($1, $2, 'claude', 'idle', 'human_briefing', $3, $4::timestamptz, $4::timestamptz)`,
      [sessionId, taskId, `/artifacts/tasks/${taskId}`, CREATED_AT],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 1, 'assistant', 'message', $3::jsonb, $4::timestamptz)`,
      [randomUUID(), sessionId, JSON.stringify({ text: "Here is the brief." }), ROW_AT],
    );
    await pool.query(
      `INSERT INTO marketplace_tasks (
         task_id, marketplace_task_id, connection_id, hash, status_id, status_title, type_title, source_updated_at
       ) VALUES ($1, $2, $3, $4, 1, 'In progress', 'Design', $5::timestamptz)`,
      [taskId, marketplaceTaskSeq++, connectionId, `hash-${taskId}`, sourceUpdatedAt],
    );
    return taskId;
  }

  /** `content_at` as the route publishes it, per chat title. */
  async function contentAtByTitle(): Promise<Record<string, string | null>> {
    const ctx = { userId, role: "user", teamId, teamRole: "member" } as unknown as AuthContext;
    const routes = createSidebarNavigationRoutes(pool);
    const response = await routes.list(
      new Request(`http://x/sidebar-navigation?expanded_project_ids=${projectId}`),
      ctx,
    );
    const body = (await response.json()) as {
      projects: { id: string; chats: { title: string | null; content_at: string | null }[] }[];
    };
    const project = body.projects.find((candidate) => candidate.id === projectId);
    const result: Record<string, string | null> = {};
    for (const chat of project?.chats ?? []) if (chat.title) result[chat.title] = chat.content_at;
    return result;
  }

  /**
   * The same instant from the task-list projection, which is what Recents and
   * the Inbox read. Two queries answer one question, so they are asserted side
   * by side: a chat that reads unread in the rail and read in Recents is the
   * failure this whole file exists to prevent.
   */
  async function listContentAtByTitle(): Promise<Record<string, string | null>> {
    const rows = await createTaskStore(pool).list({ teamId, readerId: userId, projectId, limit: 50 });
    const result: Record<string, string | null> = {};
    for (const row of rows) {
      if (!row.title) continue;
      result[row.title] = row.content_at === null ? null : new Date(row.content_at).toISOString();
    }
    return result;
  }

  beforeAll(async () => {
    pool = await getTestPool();
    teamIds.push(teamId);
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'unread-dot', $2)`, [
      teamId,
      `unread-dot-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Unread Dot', $3)`,
      [userId, `unread-dot-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by)
         VALUES ($1, $2, 'Unread Dot', $3, 'standard', 'active', $4)`,
      [projectId, teamId, `unread-dot-${projectId}`, userId],
    );
    await seedChat("transcript line", "message");
    await seedChat("pending question", "agent_question", { type: "agent_question", question: "Which one?" });
    await seedChat("failed turn", "error", { type: "error", message: "the turn died" });
    await seedChat("tool work only", "tool_result", { text: "ran a command" });
    await seedChat("no local messages", null);
    await pool.query(
      `INSERT INTO marketplace_connections (id, team_id, marketplace_company_id, connected_by)
         VALUES ($1, $2, $3, $4)`,
      [connectionId, teamId, marketplaceTaskSeq++, userId],
    );
    await seedTalentChat("talent reply");
    // The marketplace stamps `source_updated_at` with its own clock. One that
    // runs ahead of Studio's would publish an instant no receipt can reach:
    // receipts are capped at Studio's activity and at Studio's now().
    const aheadTaskId = await seedTalentChat("talent clock ahead");
    // The write `integration.ts` makes on a webhook or refresh: the link and the
    // chat row in one statement, so both read the same Studio now().
    await pool.query(
      `WITH updated_link AS (
         UPDATE marketplace_tasks SET source_updated_at = now() + interval '1 hour', synced_at = now()
          WHERE task_id = $1 RETURNING task_id
       )
       UPDATE tasks SET updated_at = now() WHERE id IN (SELECT task_id FROM updated_link)`,
      [aheadTaskId],
    );
  });

  afterAll(async () => {
    if (!pool || teamIds.length === 0) return;
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    // Before the users row: `connected_by` is ON DELETE RESTRICT.
    await pool.query(`DELETE FROM marketplace_connections WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
  });

  test("a question only the user can answer counts as something to read", async () => {
    // The chat cannot move until they answer it. Reporting nothing to read here
    // is the worst case the dot has: the user is the blocker and is not told.
    const contentAt = await contentAtByTitle();
    expect(contentAt["pending question"]).toBe(ROW_AT);
  });

  test("a turn that ended in an error counts too", async () => {
    const contentAt = await contentAtByTitle();
    expect(contentAt["failed turn"]).toBe(ROW_AT);
  });

  test("a transcript line still counts, and tool machinery still does not", async () => {
    const contentAt = await contentAtByTitle();
    expect(contentAt["transcript line"]).toBe(ROW_AT);
    expect(contentAt["tool work only"]).toBeNull();
    const listContentAt = await listContentAtByTitle();
    expect(listContentAt["transcript line"]).toBe(ROW_AT);
    expect(listContentAt["tool work only"]).toBeNull();
  });

  test("a talent reply counts, even though the briefing session holds older lines", async () => {
    // The briefing session is never archived, so this chat always has a local
    // readable row and never reaches the NULL fallback. Without the marketplace
    // clock its instant freezes at the last briefing line, and every talent
    // reply after it reads as already seen.
    const contentAt = await contentAtByTitle();
    expect(contentAt["talent reply"]).toBe(TALENT_REPLY_AT);
    // Recents and the Inbox read the task-list projection, not this route, and
    // the dot has to agree in both.
    const listContentAt = await listContentAtByTitle();
    expect(listContentAt["talent reply"]).toBe(TALENT_REPLY_AT);
  });

  test("a marketplace clock ahead of Studio cannot pin the chat unread", async () => {
    // The receipt the user writes on opening is this chat's `activity_at`, and
    // the server refuses any receipt newer than Studio's own activity. If the
    // instant could carry the marketplace's future timestamp, opening the chat
    // would acknowledge less than it and the dot would stay lit after reading.
    const ctx = { userId, role: "user", teamId, teamRole: "member" } as unknown as AuthContext;
    const response = await createSidebarNavigationRoutes(pool).list(
      new Request(`http://x/sidebar-navigation?expanded_project_ids=${projectId}`),
      ctx,
    );
    const body = (await response.json()) as {
      projects: { id: string; chats: { title: string | null; content_at: string | null; activity_at: string }[] }[];
    };
    const chat = body.projects
      .find((candidate) => candidate.id === projectId)
      ?.chats.find((candidate) => candidate.title === "talent clock ahead");
    expect(chat?.content_at).not.toBeNull();
    expect(Date.parse(chat?.content_at ?? "")).toBeLessThanOrEqual(Date.parse(chat?.activity_at ?? ""));

    const rows = await createTaskStore(pool).list({ teamId, readerId: userId, projectId, limit: 50 });
    const row = rows.find((candidate) => candidate.title === "talent clock ahead");
    expect(row?.content_at).not.toBeNull();
    expect(new Date(row?.content_at ?? 0).getTime()).toBeLessThanOrEqual(
      new Date(row?.last_activity_at ?? 0).getTime(),
    );
  });

  test("a chat with no local message row publishes null, not its creation instant", async () => {
    // Null is what makes every reader fall back to `activity_at`. Publishing
    // `created_at` instead would say "nothing new since this chat began" about a
    // chat we cannot see into, and a human task's replies would never light it.
    const contentAt = await contentAtByTitle();
    expect(contentAt["no local messages"]).toBeNull();
  });
});
