import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool, withTx } from "../../__tests__/setup.ts";
import { readOpenBriefPlans } from "../../agent/brief-planner/planning-progress.ts";
import { projectAgentTaskToHomeCard } from "../../marketplace/home-projection.ts";
import { authorizeTaskAccess } from "../../projects/collaboration.ts";
import {
  createTaskStore,
  publicTaskPreviewUrl,
  TASK_SEARCH_STATEMENT_TIMEOUT_MS,
  taskSearchPattern,
} from "../task-db.ts";

const DB_AVAILABLE = await isDbReachable();

describe("publicTaskPreviewUrl", () => {
  test("prefixes stored worker-relative preview paths with the /api gateway", () => {
    expect(publicTaskPreviewUrl("/artifacts/task-previews/task-1.jpg")).toBe("/api/artifacts/task-previews/task-1.jpg");
  });

  test("versions preview URLs by capture time so refreshed JPEGs bypass browser caches", () => {
    const capturedAt = new Date("2026-04-21T00:09:00Z");

    expect(publicTaskPreviewUrl("/artifacts/task-previews/task-1.jpg", capturedAt)).toBe(
      "/api/artifacts/task-previews/task-1.jpg?v=1776730140000",
    );
    expect(publicTaskPreviewUrl("/api/artifacts/task-previews/task-1.jpg?size=card", capturedAt)).toBe(
      "/api/artifacts/task-previews/task-1.jpg?size=card&v=1776730140000",
    );
  });

  test("keeps the URL unchanged when capture time is missing or invalid", () => {
    expect(publicTaskPreviewUrl("/artifacts/task-previews/task-1.jpg", null)).toBe(
      "/api/artifacts/task-previews/task-1.jpg",
    );
    expect(publicTaskPreviewUrl("/artifacts/task-previews/task-1.jpg", "not-a-date")).toBe(
      "/api/artifacts/task-previews/task-1.jpg",
    );
  });

  test("passes through null and non-artifact values unchanged", () => {
    expect(publicTaskPreviewUrl(null)).toBeNull();
    expect(publicTaskPreviewUrl("/api/artifacts/task-previews/task-1.jpg")).toBe(
      "/api/artifacts/task-previews/task-1.jpg",
    );
  });
});

describe("task-db", () => {
  test("list retries an interrupted PostgreSQL read before returning the task feed", async () => {
    let calls = 0;
    const pool = {
      query: async () => {
        calls++;
        if (calls === 1) throw new Error("Connection terminated unexpectedly");
        return { rows: [], rowCount: 0 };
      },
    };

    await expect(createTaskStore(pool as never).list()).resolves.toEqual([]);
    expect(calls).toBe(2);
  });

  test("list surfaces latest_run revision_feedback for true revisions", async () => {
    const pool = {
      query: async () => ({
        rows: [
          {
            id: "task-1",
            title: "Task",
            role: "agentic",
            status: "completed",
            created_at: new Date("2026-04-21T00:00:00Z"),
            updated_at: new Date("2026-04-21T00:10:00Z"),
            team_id: null,
            created_by: null,
            creator_name: null,
            brief: "Build a landing page",
            agent_session_id: "agent-session-1",
            agent_session_status: "idle",
            agent_session_provider: "codex",
            agent_session_updated_at: new Date("2026-04-21T00:11:00Z"),
            agent_session_last_message_at: new Date("2026-04-21T00:10:30Z"),
            lr_id: "run-revision",
            lr_status: "failed",
            lr_started_at: new Date("2026-04-21T00:05:00Z"),
            lr_ended_at: new Date("2026-04-21T00:06:00Z"),
            lr_parent_run_id: "run-root",
            lr_revision_feedback: "Swap the hero direction",
            ar_id: "run-root",
            artifact_phase: "ui_design",
            has_variations: false,
            has_multi_page: false,
            cr_id: "run-root",
            thumbnail_url: "/artifacts/task-previews/task-1.jpg",
            preview_captured_at: new Date("2026-04-21T00:09:00Z"),
            preview_status: "ready",
            preview_source: "screenshot",
            preview_content_kinds: ["html", "image"],
            preview_source_content_hash: "abc123",
            last_good_thumbnail_url: "/artifacts/task-previews/task-1.jpg",
            last_activity_at: new Date("2026-04-21T00:11:00Z"),
          },
        ],
        rowCount: 1,
      }),
    };

    const store = createTaskStore(pool as never);
    const tasks = await store.list();

    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.latest_run).toMatchObject({
      id: "run-revision",
      parent_run_id: "run-root",
      revision_feedback: "Swap the hero direction",
    });
    expect(tasks[0]?.agent_session).toMatchObject({
      id: "agent-session-1",
      status: "idle",
      provider: "codex",
    });
    expect(tasks[0]?.last_activity_at).toEqual(new Date("2026-04-21T00:11:00Z"));
    expect(tasks[0]).toMatchObject({
      thumbnail_url: "/api/artifacts/task-previews/task-1.jpg?v=1776730140000",
      preview_status: "ready",
      preview_source: "screenshot",
      preview_content_kinds: ["html", "image"],
      preview_source_content_hash: "abc123",
      last_good_thumbnail_url: "/api/artifacts/task-previews/task-1.jpg?v=1776730140000",
    });
  });

  test("list LEFT JOINs preview state and keeps its API-layer fields snake_case", async () => {
    let capturedQuery = "";
    const pool = {
      query: async (query: string) => {
        capturedQuery = query;
        return { rows: [], rowCount: 0 };
      },
    };

    await createTaskStore(pool as never).list();

    expect(capturedQuery).toContain("LEFT JOIN task_preview_screenshots tps ON tps.task_id = t.id");
    expect(capturedQuery).toContain("COALESCE(tps.thumbnail_url, tps.last_good_thumbnail_url) AS thumbnail_url");
    expect(capturedQuery).toContain("tps.captured_at AS preview_captured_at");
    expect(capturedQuery).toContain("tps.status AS preview_status");
    expect(capturedQuery).toContain("tps.source AS preview_source");
    expect(capturedQuery).toContain("preview_content_kinds");
    expect(capturedQuery).toContain("preview_source_content_hash");
    expect(capturedQuery).toContain("tps.last_good_thumbnail_url");
  });

  test("list orders by the stored chat activity and decorates only the page", async () => {
    let capturedQuery = "";
    const pool = {
      query: async (query: string) => {
        capturedQuery = query;
        return { rows: [], rowCount: 0 };
      },
    };

    const store = createTaskStore(pool as never);
    await store.list();

    const bounded = capturedQuery.slice(0, capturedQuery.indexOf("JOIN tasks t ON t.id = bt.id"));
    expect(bounded).toContain("WITH bounded_tasks AS MATERIALIZED");
    expect(bounded).toContain("SELECT t.id, t.last_activity_at");
    expect(bounded).toContain("ORDER BY t.last_activity_at DESC, t.id DESC");
    expect(bounded).toContain("EXISTS (SELECT 1 FROM agent_sessions");
    // The ordering key is never re-derived from the transcript tables.
    expect(bounded).not.toContain("FROM agent_messages");
    expect(bounded).not.toContain("FROM runs");
    expect(capturedQuery).toContain("agent_session_status");
    expect(capturedQuery).toContain("agent_messages am");
    expect(capturedQuery).toContain("ORDER BY bt.last_activity_at DESC, bt.id DESC");
  });

  test("list bounds authorized activity rows before expensive task decorations", async () => {
    let capturedQuery = "";
    const pool = {
      query: async (query: string) => {
        capturedQuery = query;
        return { rows: [], rowCount: 0 };
      },
    };

    await createTaskStore(pool as never).list({
      teamId: "55555555-5555-4555-8555-555555555555",
      orCreatedBy: "44444444-4444-4444-8444-444444444444",
      viewer: {
        userId: "44444444-4444-4444-8444-444444444444",
        userRole: "user",
        teamId: "55555555-5555-4555-8555-555555555555",
        teamRole: "member",
      },
      limit: 201,
    });

    const cteAt = capturedQuery.indexOf("WITH bounded_tasks AS MATERIALIZED");
    const authAt = capturedQuery.indexOf("LEFT JOIN project_collaborators pc");
    const limitAt = capturedQuery.indexOf("LIMIT $", authAt);
    const outerJoinAt = capturedQuery.indexOf("JOIN tasks t ON t.id = bt.id", limitAt);
    const decorationAt = capturedQuery.indexOf("-- One newest usable candidate per source");

    expect(cteAt).toBeGreaterThanOrEqual(0);
    expect(authAt).toBeGreaterThan(cteAt);
    expect(limitAt).toBeGreaterThan(authAt);
    expect(outerJoinAt).toBeGreaterThan(limitAt);
    expect(decorationAt).toBeGreaterThan(outerJoinAt);
    expect(capturedQuery).toContain("bt.last_activity_at AS last_activity_at");
    // Team and own chats are two index-bounded branches, never one OR.
    expect(capturedQuery).not.toContain("t.team_id = $1 OR t.created_by");
    const branches = capturedQuery.slice(cteAt, outerJoinAt).split("UNION");
    // A third bounded branch reads a Marketplace talent's chats in this team's projects (migration 382);
    // a fourth the client chats the viewer was brought into as their talent (Bring a Talent).
    expect(branches).toHaveLength(4);
    expect(branches[0]).toContain("t.team_id = $1");
    expect(branches[1]).toContain("t.marketplace_task_id IS NOT NULL");
    expect(branches[2]).toContain("t.created_by = $2");
    expect(branches[3]).toContain("talent_task.primary_talent_user_id = $2::uuid");
    for (const branch of branches) expect(branch).toContain("ORDER BY t.last_activity_at DESC, t.id DESC");
  });

  test("list keeps an explicit createdBy filter even when the value is empty", async () => {
    let capturedQuery = "";
    let capturedParams: unknown[] = [];
    const pool = {
      query: async (query: string, params: unknown[]) => {
        capturedQuery = query;
        capturedParams = params;
        return { rows: [], rowCount: 0 };
      },
    };

    const store = createTaskStore(pool as never);
    await store.list({ createdBy: "" });

    expect(capturedQuery).toContain("t.created_by = $1");
    expect(capturedParams).toEqual([""]);
  });

  test("list applies cursor pagination after last_activity_at and id", async () => {
    let capturedQuery = "";
    let capturedParams: unknown[] = [];
    const pool = {
      query: async (query: string, params: unknown[]) => {
        capturedQuery = query;
        capturedParams = params;
        return { rows: [], rowCount: 0 };
      },
    };

    const store = createTaskStore(pool as never);
    await store.list({
      cursor: {
        lastActivityAt: new Date("2026-05-31T12:00:00.000Z"),
        id: "00000000-0000-0000-0000-000000000042",
      },
      limit: 43,
    });

    expect(capturedQuery).toContain("(t.last_activity_at, t.id) < ($1::timestamptz, $2::uuid)");
    expect(capturedQuery).toContain("LIMIT $3");
    expect(capturedParams).toEqual([new Date("2026-05-31T12:00:00.000Z"), "00000000-0000-0000-0000-000000000042", 43]);
  });

  test("list applies project viewer access before cursor pagination", async () => {
    let capturedQuery = "";
    let capturedParams: unknown[] = [];
    const pool = {
      query: async (query: string, params: unknown[]) => {
        capturedQuery = query;
        capturedParams = params;
        return { rows: [], rowCount: 0 };
      },
    };

    const store = createTaskStore(pool as never);
    await store.list({
      teamId: "55555555-5555-4555-8555-555555555555",
      orCreatedBy: "44444444-4444-4444-8444-444444444444",
      viewer: {
        userId: "44444444-4444-4444-8444-444444444444",
        userRole: "user",
        teamId: "55555555-5555-4555-8555-555555555555",
        teamRole: "member",
      },
      cursor: {
        lastActivityAt: new Date("2026-05-31T12:00:00.000Z"),
        id: "00000000-0000-0000-0000-000000000042",
      },
      limit: 43,
    });

    expect(capturedQuery).toContain("LEFT JOIN project_collaborators pc");
    expect(capturedQuery).toContain("p.status = 'active'");
    expect(capturedQuery).toContain("p.visibility = 'team'");
    expect(capturedQuery).toContain("creator_task.project_id = p.id");
    expect(capturedParams).toEqual([
      "55555555-5555-4555-8555-555555555555",
      "44444444-4444-4444-8444-444444444444",
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
      "member",
      new Date("2026-05-31T12:00:00.000Z"),
      "00000000-0000-0000-0000-000000000042",
      43,
    ]);
  });

  test("list excludes archived-project tasks before creator access can admit them", async () => {
    let capturedQuery = "";
    const pool = {
      query: async (query: string) => {
        capturedQuery = query;
        return { rows: [], rowCount: 0 };
      },
    };

    await createTaskStore(pool as never).list({
      teamId: "55555555-5555-4555-8555-555555555555",
      orCreatedBy: "44444444-4444-4444-8444-444444444444",
      viewer: {
        userId: "44444444-4444-4444-8444-444444444444",
        userRole: "user",
        teamId: "55555555-5555-4555-8555-555555555555",
        teamRole: "member",
      },
    });

    expect(capturedQuery).toMatch(
      /t\.project_id IS NULL\s+OR EXISTS \(\s+SELECT 1\s+FROM projects active_project\s+WHERE active_project\.id = t\.project_id\s+AND active_project\.status = 'active'/,
    );
  });

  test("update locks the title when the user manually renames (§44)", async () => {
    let capturedQuery = "";
    const pool = {
      query: async (query: string) => {
        if (query.startsWith("UPDATE tasks")) capturedQuery = query;
        return { rows: [{ id: "task-1", title: "My Chat" }], rowCount: 1 };
      },
    };

    const store = createTaskStore(pool as never);
    await store.update("task-1", { title: "My Chat" });

    expect(capturedQuery).toContain("title = $1");
    expect(capturedQuery).toContain("title_locked = TRUE");
  });

  test("update does NOT touch title_locked on a status-only change", async () => {
    let capturedQuery = "";
    const pool = {
      query: async (query: string) => {
        if (query.startsWith("UPDATE tasks")) capturedQuery = query;
        return { rows: [{ id: "task-1", title: "My Chat" }], rowCount: 1 };
      },
    };

    const store = createTaskStore(pool as never);
    await store.update("task-1", { status: "completed" });

    expect(capturedQuery).toContain("status = $1");
    expect(capturedQuery).not.toContain("title_locked");
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db bounded cursor ordering (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("createForRequest inserts once and returns the same task as a replay", async () => {
    const userId = randomUUID();
    const id = randomUUID();
    await pool.query(`INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'x', 'Replay Owner')`, [
      userId,
      `replay-${userId}@example.test`,
    ]);
    try {
      const store = createTaskStore(pool);
      await expect(store.createForRequest({ id, title: "First", createdBy: userId })).resolves.toMatchObject({
        replayed: false,
        task: { id, title: "First" },
      });
      await expect(store.createForRequest({ id, title: "Ignored", createdBy: userId })).resolves.toMatchObject({
        replayed: true,
        task: { id, title: "First" },
      });
    } finally {
      await pool.query("DELETE FROM tasks WHERE id = $1", [id]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    }
  });

  test("create rejects a duplicate task id", async () => {
    await withTx(pool, async (client) => {
      const id = randomUUID();
      const store = createTaskStore(client as never);

      await store.create({ id, title: "First", engine: "classic" });
      await expect(store.create({ id, title: "Duplicate", engine: "classic" })).rejects.toMatchObject({
        code: "23505",
      });
    });
  });

  test("projects the first external user message origin and keeps Studio tasks null", async () => {
    await withTx(pool, async (client) => {
      const externalTaskId = randomUUID();
      const normalTaskId = randomUUID();
      const externalSessionId = randomUUID();
      const normalSessionId = randomUUID();

      await client.query(
        `INSERT INTO tasks (id, title, status)
         VALUES ($1, 'External task', 'completed'), ($2, 'Studio task', 'completed')`,
        [externalTaskId, normalTaskId],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $2, 'claude', '/tmp/external-origin', 'idle'),
                ($3, $4, 'claude', '/tmp/studio-origin', 'idle')`,
        [externalSessionId, externalTaskId, normalSessionId, normalTaskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, '2026-10-07T10:00:00Z'),
                ($4, $2, 2, 'user', 'message', $5::jsonb, '2026-10-07T10:01:00Z'),
                ($6, $7, 1, 'user', 'message', $8::jsonb, '2026-10-07T10:00:00Z')`,
        [
          randomUUID(),
          externalSessionId,
          JSON.stringify({
            type: "message",
            role: "user",
            text: "Start externally",
            author: { via: { grantId: randomUUID(), clientLabel: "Desktop helper" } },
          }),
          randomUUID(),
          JSON.stringify({
            type: "message",
            role: "user",
            text: "Continue elsewhere",
            author: { via: { grantId: randomUUID(), clientLabel: "Later helper" } },
          }),
          randomUUID(),
          normalSessionId,
          JSON.stringify({ type: "message", role: "user", text: "Start in Studio" }),
        ],
      );

      const store = createTaskStore(client as never);
      const rows = await store.list({ status: ["completed"] });
      const external = rows.find((row) => row.id === externalTaskId);
      const normal = rows.find((row) => row.id === normalTaskId);

      expect(external?.external_origin).toEqual({ client_label: "Desktop helper" });
      expect(external?.external_origin).not.toHaveProperty("clientLabel");
      expect(normal?.external_origin).toBeNull();
      expect((await store.getById(externalTaskId))?.external_origin).toEqual({ client_label: "Desktop helper" });
      expect((await store.getById(normalTaskId))?.external_origin).toBeNull();
    });
  });

  test("does not skip chats whose activity differs only below JavaScript Date precision", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const ids = [
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000003",
        "00000000-0000-4000-8000-000000000002",
      ];
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'cursor precision', $2)`, [
        teamId,
        `cursor-precision-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Cursor Precision', $3)`,
        [userId, `cursor-precision-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, updated_at)
         VALUES ($1, 'micro 300', 'completed', $4, $5, '2030-01-01T00:00:00.000300Z'),
                ($2, 'micro 200', 'completed', $4, $5, '2030-01-01T00:00:00.000200Z'),
                ($3, 'micro 100', 'completed', $4, $5, '2030-01-01T00:00:00.000100Z')`,
        [...ids, teamId, userId],
      );

      const store = createTaskStore(client as never);
      const seen: string[] = [];
      let cursor: { lastActivityAt: Date; id: string } | undefined;
      for (let page = 0; page < 4; page++) {
        const rows = await store.list({
          teamId,
          orCreatedBy: userId,
          viewer: { userId, userRole: "user", teamId, teamRole: "member" },
          limit: 1,
          ...(cursor ? { cursor } : {}),
        });
        const row = rows[0];
        if (!row) break;
        seen.push(row.id);
        expect(row.last_activity_at.toISOString()).toBe("2030-01-01T00:00:00.000Z");
        cursor = { lastActivityAt: row.last_activity_at, id: row.id };
      }

      expect(seen).toEqual([...ids].sort().reverse());
      expect(new Set(seen).size).toBe(ids.length);
    });
  });

  test("fills the page after excluding newer unauthorized, archived, and empty-draft rows", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const otherTeamId = randomUUID();
      const userId = randomUUID();
      const teammateId = randomUUID();
      const outsiderId = randomUUID();
      const privateProjectId = randomUUID();
      const archivedProjectId = randomUUID();
      const allowedIds = [randomUUID(), randomUUID()];
      const excludedIds: string[] = Array.from({ length: 5 }, () => randomUUID());

      await client.query(
        `INSERT INTO teams (id, name, slug)
         VALUES ($1, 'bounded own team', $2), ($3, 'bounded other team', $4)`,
        [teamId, `bounded-own-${teamId}`, otherTeamId, `bounded-other-${otherTeamId}`],
      );
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Bounded User', $6),
                ($3, $4, 'x', 'Bounded Teammate', $6),
                ($5, $7, 'x', 'Bounded Outsider', $8)`,
        [
          userId,
          `bounded-user-${userId}@test.local`,
          teammateId,
          `bounded-teammate-${teammateId}@test.local`,
          outsiderId,
          teamId,
          `bounded-outsider-${outsiderId}@test.local`,
          otherTeamId,
        ],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, created_by)
         VALUES ($1, $3, 'Private', $4, 'standard', 'active', 'private', $5),
                ($2, $3, 'Archived', $6, 'standard', 'archived', 'private', $5)`,
        [
          privateProjectId,
          archivedProjectId,
          teamId,
          `bounded-private-${privateProjectId}`,
          teammateId,
          `bounded-archived-${archivedProjectId}`,
        ],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, archived_at, updated_at)
         VALUES ($1, 'allowed one', 'completed', $8, $9, NULL, NULL, '2030-01-01T00:00:00Z'),
                ($2, 'allowed two', 'completed', $8, $9, NULL, NULL, '2029-01-01T00:00:00Z'),
                ($3, 'private project', 'completed', $8, $10, $11, NULL, '2035-01-01T00:00:00Z'),
                ($4, 'other team', 'completed', $12, $13, NULL, NULL, '2034-01-01T00:00:00Z'),
                ($5, 'archived project', 'completed', $8, $10, $14, NULL, '2033-01-01T00:00:00Z'),
                ($6, 'archived task', 'completed', $8, $9, NULL, now(), '2032-01-01T00:00:00Z'),
                ($7, 'empty draft', 'draft', $8, $9, NULL, NULL, '2031-01-01T00:00:00Z')`,
        [
          ...allowedIds,
          ...excludedIds,
          teamId,
          userId,
          teammateId,
          privateProjectId,
          otherTeamId,
          outsiderId,
          archivedProjectId,
        ],
      );

      const rows = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
        limit: 2,
      });

      expect(rows.map((row) => row.id)).toEqual(allowedIds);
      expect(rows.some((row) => excludedIds.includes(row.id))).toBe(false);
    });
  });

  test("lists a draft the brief planner waits on, and it lands in Active with its progress; an empty draft ghost stays hidden (AWE-246)", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const planningId = randomUUID();
      const ghostId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'planning team', $2)`, [
        teamId,
        `planning-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Planner', $3)`,
        [userId, `planning-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, source)
         VALUES ($1, 'planning draft', 'draft', $3, $4, 'agent'), ($2, 'empty draft', 'draft', $3, $4, 'agent')`,
        [planningId, ghostId, teamId, userId],
      );
      const question = (id: string) => ({ id, topic: "goal", header: "Goal", text: "?", kind: "text", options: [] });
      await client.query(
        `INSERT INTO task_brief_plans (task_id, user_id, team_id, prompt, status, rounds)
         VALUES ($1, $2, $3, 'A site', 'planning', $4::jsonb)`,
        [
          planningId,
          userId,
          teamId,
          JSON.stringify([
            {
              questions: [question("q1"), question("q2")],
              answers: { q1: { text: "Leads" } },
              asked_at: "2026-11-05T10:00:00.000Z",
            },
          ]),
        ],
      );

      const rows = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
        source: "agent",
        limit: 20,
      });
      expect(rows.map((row) => row.id)).toEqual([planningId]);

      // The board's own read of the listed page (`marketplace/composition.ts`).
      const plans = await readOpenBriefPlans(client as never, [planningId]);
      const [row] = rows;
      if (!row) throw new Error("the planning draft was not listed");
      const card = projectAgentTaskToHomeCard({
        ...row,
        project_name: null,
        agent_session: null,
        latest_run: null,
        brief_plan: plans.get(planningId) ?? null,
      });
      expect(card).toMatchObject({ column: "active", planning: { state: "waiting", answered: 1, asked: 2 } });
    });
  });

  test("orders by the session recency every transcript producer advances", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'agent activity', $2)`, [
        teamId,
        `agent-activity-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Agent Activity', $3)`,
        [userId, `agent-activity-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, updated_at)
         VALUES ($1, 'stale cached activity', 'completed', $2, $3, '2029-01-01T00:00:00Z')`,
        [taskId, teamId, userId],
      );
      await client.query(
        `INSERT INTO agent_sessions
           (id, task_id, provider, cwd_path, status, updated_at, last_message_at)
         VALUES ($1, $2, 'claude', '/tmp/agent-activity', 'idle',
                 '2029-01-01T00:00:00Z', '2029-01-01T00:00:00Z')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages
           (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 1, 'assistant', 'message', $3::jsonb,
                 '2030-01-01T00:00:00.123456Z')`,
        [randomUUID(), sessionId, JSON.stringify({ text: "fresh activity" })],
      );
      // Activity is carried by the session, not by a trigger on the hot
      // transcript table (migration 322): the producer advances recency.
      await client.query(`UPDATE agent_sessions SET last_message_at = '2030-01-01T00:00:00.123456Z' WHERE id = $1`, [
        sessionId,
      ]);

      const [task] = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
        limit: 1,
      });

      expect(task?.id).toBe(taskId);
      expect(task?.last_activity_at.toISOString()).toBe("2030-01-01T00:00:00.123Z");
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db archived-project visibility (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("keeps own inbox and active-project chats while omitting an archived project's chat", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const activeProjectId = randomUUID();
      const archivedProjectId = randomUUID();
      const activeTaskId = randomUUID();
      const archivedTaskId = randomUUID();
      const inboxTaskId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'task list', $2)`, [
        teamId,
        `task-list-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
           VALUES ($1, $2, 'x', 'Task List', $3)`,
        [userId, `task-list-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by)
           VALUES ($1, $3, 'Active', $4, 'standard', 'active', $2),
                  ($5, $3, 'Archived', $6, 'standard', 'archived', $2)`,
        [
          activeProjectId,
          userId,
          teamId,
          `active-${activeProjectId}`,
          archivedProjectId,
          `archived-${archivedProjectId}`,
        ],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
           VALUES ($1, 'Active chat', 'completed', $4, $5, $6),
                  ($2, 'Archived chat', 'completed', $4, $5, $7),
                  ($3, 'Inbox chat', 'completed', $4, $5, NULL)`,
        [activeTaskId, archivedTaskId, inboxTaskId, teamId, userId, activeProjectId, archivedProjectId],
      );

      const tasks = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
      });
      const ids = new Set(tasks.map((task) => task.id));

      expect(ids).toEqual(new Set([activeTaskId, inboxTaskId]));
      expect(ids.has(archivedTaskId)).toBe(false);
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db private-project visibility for legacy creators (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a legacy chat never opens a private project to its own team, only to a member working from another team", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const otherTeamId = randomUUID();
      const ownerId = randomUUID();
      const teammateId = randomUUID();
      const collaboratorId = randomUUID();
      const formerOutsiderId = randomUUID();
      const privateProjectId = randomUUID();
      const ownerTaskId = randomUUID();
      const teammateLegacyTaskId = randomUUID();
      const outsiderLegacyTaskId = randomUUID();

      await client.query(
        `INSERT INTO teams (id, name, slug)
         VALUES ($1, 'legacy creator team', $2), ($3, 'legacy creator other team', $4)`,
        [teamId, `legacy-creator-${teamId}`, otherTeamId, `legacy-creator-other-${otherTeamId}`],
      );
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Owner', $9),
                ($3, $4, 'x', 'Teammate', $9),
                ($5, $6, 'x', 'Collaborator', $9),
                ($7, $8, 'x', 'Former Outsider', $10)`,
        [
          ownerId,
          `legacy-owner-${ownerId}@test.local`,
          teammateId,
          `legacy-teammate-${teammateId}@test.local`,
          collaboratorId,
          `legacy-collaborator-${collaboratorId}@test.local`,
          formerOutsiderId,
          `legacy-outsider-${formerOutsiderId}@test.local`,
          teamId,
          otherTeamId,
        ],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, created_by)
         VALUES ($1, $2, 'Private', $3, 'standard', 'active', 'private', $4)`,
        [privateProjectId, teamId, `legacy-private-${privateProjectId}`, ownerId],
      );
      await client.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
        privateProjectId,
        collaboratorId,
      ]);
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'owner private chat', 'completed', $4, $5, $7),
                ($2, 'teammate legacy chat', 'completed', $4, $6, $7),
                ($3, 'outsider legacy chat', 'completed', $4, $8, $7)`,
        [
          ownerTaskId,
          teammateLegacyTaskId,
          outsiderLegacyTaskId,
          teamId,
          ownerId,
          teammateId,
          privateProjectId,
          formerOutsiderId,
        ],
      );
      await client.query(
        `INSERT INTO runs (task_id, idempotency_key, role)
         VALUES ($1, 'legacy-creator-' || gen_random_uuid(), 'researcher'),
                ($2, 'legacy-creator-' || gen_random_uuid(), 'researcher')`,
        [teammateLegacyTaskId, outsiderLegacyTaskId],
      );

      const store = createTaskStore(client as never);
      const listFor = async (userId: string, viewerTeamId: string) =>
        new Set(
          (
            await store.list({
              teamId: viewerTeamId,
              orCreatedBy: userId,
              viewer: { userId, userRole: "user", teamId: viewerTeamId, teamRole: "member" },
            })
          ).map((task) => task.id),
        );

      // Same-team member without a grant: a chat in a private project follows the
      // creator's current project role, so not even their own legacy chat shows.
      expect(await listFor(teammateId, teamId)).toEqual(new Set());
      // Someone removed from the project's team sees nothing, their own legacy chat included.
      expect(await listFor(formerOutsiderId, otherTeamId)).toEqual(new Set());
      // A member working from another current team keeps read-only sight of their own legacy chat.
      await client.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
        teamId,
        formerOutsiderId,
      ]);
      expect(await listFor(formerOutsiderId, otherTeamId)).toEqual(new Set([outsiderLegacyTaskId]));
      // Owner and direct collaborator are unchanged.
      const everyChat = new Set([ownerTaskId, teammateLegacyTaskId, outsiderLegacyTaskId]);
      expect(await listFor(ownerId, teamId)).toEqual(everyChat);
      expect(await listFor(collaboratorId, teamId)).toEqual(everyChat);
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db latest-message projection (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("takes the newest non-empty line across transcripts, flattened and capped", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const liveSessionId = randomUUID();
      const archivedSessionId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'last message', $2)`, [
        teamId,
        `last-message-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
           VALUES ($1, $2, 'x', 'Last Message', $3)`,
        [userId, `last-message-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
           VALUES ($1, 'Chat', 'completed', $2, $3, NULL)`,
        [taskId, teamId, userId],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
           VALUES ($1, $3, 'claude', '/tmp/live', 'idle'),
                  ($2, $3, 'claude', '/tmp/archived', 'archived')`,
        [liveSessionId, archivedSessionId, taskId],
      );
      // Oldest first; only the newest usable row may win. Row 4 is
      // whitespace-only: it must be skipped, not rendered as a blank line.
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
           VALUES ($1, $6, 1, 'assistant', 'message', $7::jsonb, now() - interval '30 minutes'),
                  ($2, $6, 2, 'assistant', 'message', $8::jsonb, now() - interval '20 minutes'),
                  ($3, $6, 3, 'assistant', 'message', $9::jsonb, now() - interval '5 minutes'),
                  ($4, $6, 4, 'assistant', 'message', $10::jsonb, now() - interval '2 minutes'),
                  ($5, $11, 5, 'assistant', 'message', $12::jsonb, now() - interval '1 minute')`,
        [
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          liveSessionId,
          JSON.stringify({ text: "first reply" }),
          JSON.stringify({ text: "" }),
          JSON.stringify({ text: `line one\n   line two ${"x".repeat(240)}` }),
          JSON.stringify({ text: "   \n  " }),
          archivedSessionId,
          JSON.stringify({ text: "archived transcript must not win" }),
        ],
      );
      await client.query(
        `INSERT INTO task_messages (task_id, role, content, message_type, created_at)
           VALUES ($1, 'user', 'an older user note', 'text', now() - interval '45 minutes')`,
        [taskId],
      );

      const tasks = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
      });
      const task = tasks.find((candidate) => candidate.id === taskId);

      expect(task?.last_message).toBe(`line one line two ${"x".repeat(240)}`.slice(0, 200));
      expect(task?.last_message?.length).toBe(200);
      expect(task?.last_message).not.toContain("archived transcript");
      // The winning row is the agent's, so the row keeps its provider icon and
      // names nobody.
      expect(task?.last_message_role).toBe("assistant");
      expect(task?.last_message_author_name).toBeNull();
      expect(task?.last_message_author_avatar_url).toBeNull();
    });
  });

  test("falls back to the user's own message when no agent transcript has text", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'last message fallback', $2)`, [
        teamId,
        `last-message-fallback-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
           VALUES ($1, $2, 'x', 'Fallback', $3)`,
        [userId, `fallback-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
           VALUES ($1, 'Chat', 'completed', $2, $3, NULL)`,
        [taskId, teamId, userId],
      );
      await client.query(
        `INSERT INTO task_messages (task_id, role, content, message_type, created_at)
           VALUES ($1, 'user', 'please redo the hero', 'text', now())`,
        [taskId],
      );

      const tasks = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
      });

      const task = tasks.find((candidate) => candidate.id === taskId);
      expect(task?.last_message).toBe("please redo the hero");
      // `task_messages` carries no author of its own, so a human row there
      // resolves to the task's creator — the same fallback the chat uses.
      expect(task?.last_message_role).toBe("user");
      expect(task?.last_message_author_name).toBe("Fallback");
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db latest-message author projection (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  async function seedChat(
    client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
    label: string,
    creator: { name: string; avatarUrl: string | null },
  ): Promise<{ teamId: string; userId: string; taskId: string; sessionId: string }> {
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $3)`, [teamId, label, `${label}-${teamId}`]);
    await client.query(
      `INSERT INTO users (id, email, password_hash, name, team_id, avatar_url)
         VALUES ($1, $2, 'x', $3, $4, $5)`,
      [userId, `${label}-${userId}@test.local`, creator.name, teamId, creator.avatarUrl],
    );
    await client.query(
      `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'Chat', 'completed', $2, $3, NULL)`,
      [taskId, teamId, userId],
    );
    await client.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $2, 'claude', '/tmp/live', 'idle')`,
      [sessionId, taskId],
    );
    return { teamId, userId, taskId, sessionId };
  }

  test("takes the sender the message payload carries, not the chat's creator", async () => {
    await withTx(pool, async (client) => {
      const { teamId, userId, taskId, sessionId } = await seedChat(client as never, "payload-author", {
        name: "Chat Creator",
        avatarUrl: "/api/users/creator/avatar?v=1",
      });
      const senderId = randomUUID();
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
           VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, now())`,
        [
          randomUUID(),
          sessionId,
          JSON.stringify({
            text: "one more pass on the hero",
            author: {
              id: senderId,
              email: "sender@test.local",
              name: "Second Designer",
              avatarUrl: "/api/users/sender/avatar?v=7",
            },
          }),
        ],
      );

      const tasks = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
      });
      const task = tasks.find((candidate) => candidate.id === taskId);

      expect(task?.last_message_role).toBe("user");
      expect(task?.last_message_author_name).toBe("Second Designer");
      expect(task?.last_message_author_avatar_url).toBe("/api/users/sender/avatar?v=7");
    });
  });

  test("falls back to the creator when an older payload carries no author", async () => {
    await withTx(pool, async (client) => {
      const { teamId, userId, taskId, sessionId } = await seedChat(client as never, "author-fallback", {
        name: "Only Creator",
        avatarUrl: "/api/users/only/avatar?v=2",
      });
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
           VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, now())`,
        [randomUUID(), sessionId, JSON.stringify({ text: "written before authors were stored" })],
      );

      const tasks = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
      });
      const task = tasks.find((candidate) => candidate.id === taskId);

      expect(task?.last_message_role).toBe("user");
      expect(task?.last_message_author_name).toBe("Only Creator");
      expect(task?.last_message_author_avatar_url).toBe("/api/users/only/avatar?v=2");
    });
  });

  test("names nobody when the agent replied last, even in a chat a human started", async () => {
    await withTx(pool, async (client) => {
      const { teamId, userId, taskId, sessionId } = await seedChat(client as never, "agent-last", {
        name: "Human Starter",
        avatarUrl: "/api/users/human/avatar?v=3",
      });
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
           VALUES ($1, $3, 1, 'user', 'message', $4::jsonb, now() - interval '10 minutes'),
                  ($2, $3, 2, 'assistant', 'message', $5::jsonb, now())`,
        [
          randomUUID(),
          randomUUID(),
          sessionId,
          JSON.stringify({
            text: "build me a landing page",
            author: { id: userId, email: "human@test.local", name: "Human Starter", avatarUrl: null },
          }),
          JSON.stringify({ text: "shipped the first draft" }),
        ],
      );

      const tasks = await createTaskStore(client as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
      });
      const task = tasks.find((candidate) => candidate.id === taskId);

      expect(task?.last_message).toBe("shipped the first draft");
      expect(task?.last_message_role).toBe("assistant");
      expect(task?.last_message_author_name).toBeNull();
      expect(task?.last_message_author_avatar_url).toBeNull();
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db Recents for a removed project member (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a member removed from a private project no longer sees their own chats there", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const ownerId = randomUUID();
      const memberId = randomUUID();
      const privateProjectId = randomUUID();
      const projectChatId = randomUUID();
      const inboxChatId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'removed member', $2)`, [
        teamId,
        `removed-member-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Owner', $5), ($3, $4, 'x', 'Member', $5)`,
        [ownerId, `removed-owner-${ownerId}@test.local`, memberId, `removed-member-${memberId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, created_by)
         VALUES ($1, $2, 'Launch site', $3, 'standard', 'active', 'private', $4)`,
        [privateProjectId, teamId, `removed-private-${privateProjectId}`, ownerId],
      );
      await client.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
        privateProjectId,
        memberId,
      ]);
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'Pricing page', 'completed', $3, $4, $5), ($2, 'Inbox chat', 'completed', $3, $4, NULL)`,
        [projectChatId, inboxChatId, teamId, memberId, privateProjectId],
      );

      const store = createTaskStore(client as never);
      const viewer = { userId: memberId, userRole: "user", teamId, teamRole: "member" };
      const ids = async (filter: Parameters<typeof store.list>[0]) =>
        new Set((await store.list(filter)).map((task) => task.id));
      // The default Recents feed and the "my chats" feed (`scope=mine`).
      const recents = () => ids({ teamId, orCreatedBy: memberId, viewer });
      const mine = () => ids({ ownedBy: memberId, orFollowedBy: memberId, viewer });

      expect(await recents()).toEqual(new Set([projectChatId, inboxChatId]));
      expect(await mine()).toEqual(new Set([projectChatId, inboxChatId]));
      await client.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [
        privateProjectId,
        memberId,
      ]);
      // Their inbox chat stays; the project chat follows the project role they no longer hold.
      expect(await recents()).toEqual(new Set([inboxChatId]));
      expect(await mine()).toEqual(new Set([inboxChatId]));
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db my chats: created or followed (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("lists chats I started or follow, never an unfollowed one or one I cannot open", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const ownerId = randomUUID();
      const memberId = randomUUID();
      const privateProjectId = randomUUID();
      const ownChatId = randomUUID();
      const followedChatId = randomUUID();
      const unfollowedChatId = randomUUID();
      const otherChatId = randomUUID();
      const privateFollowedChatId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'my chats', $2)`, [
        teamId,
        `my-chats-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Owner', $5), ($3, $4, 'x', 'Member', $5)`,
        [ownerId, `my-chats-owner-${ownerId}@test.local`, memberId, `my-chats-member-${memberId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $3, 'owner'), ($2, $3, 'member')`,
        [ownerId, memberId, teamId],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, created_by)
         VALUES ($1, $2, 'Secret', $3, 'standard', 'active', 'private', $4)`,
        [privateProjectId, teamId, `my-chats-private-${privateProjectId}`, ownerId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'Mine', 'completed', $6, $7, NULL),
                ($2, 'Tagged me', 'completed', $6, $8, NULL),
                ($3, 'Hidden', 'completed', $6, $8, NULL),
                ($4, 'Not mine', 'completed', $6, $8, NULL),
                ($5, 'Private', 'completed', $6, $8, $9)`,
        [
          ownChatId,
          followedChatId,
          unfollowedChatId,
          otherChatId,
          privateFollowedChatId,
          teamId,
          memberId,
          ownerId,
          privateProjectId,
        ],
      );
      await client.query(
        `INSERT INTO task_notification_followers (user_id, task_id, following, source)
         VALUES ($1, $2, TRUE, 'explicit'), ($1, $3, FALSE, 'explicit'), ($1, $4, TRUE, 'explicit')`,
        [memberId, followedChatId, unfollowedChatId, privateFollowedChatId],
      );

      const store = createTaskStore(client as never);
      const viewer = { userId: memberId, userRole: "user", teamId, teamRole: "member" };
      const mine = new Set(
        (await store.list({ ownedBy: memberId, orFollowedBy: memberId, viewer })).map((task) => task.id),
      );
      expect(mine).toEqual(new Set([ownChatId, followedChatId]));
    });
  });

  test("lists exactly the followed chats the viewer may open, across projects, newest first, page by page", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const otherTeamId = randomUUID();
      const ownerId = randomUUID();
      const memberId = randomUUID();
      const outsiderId = randomUUID();
      const project = {
        team: randomUUID(),
        privateOwn: randomUUID(),
        privateShared: randomUUID(),
        privateHidden: randomUUID(),
        archived: randomUUID(),
        foreign: randomUUID(),
      };
      await client.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'followed', $2), ($3, 'foreign', $4)", [
        teamId,
        `followed-${teamId}`,
        otherTeamId,
        `foreign-${otherTeamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Owner', $7), ($3, $4, 'x', 'Member', $7), ($5, $6, 'x', 'Outsider', $8)`,
        [
          ownerId,
          `followed-owner-${ownerId}@test.local`,
          memberId,
          `followed-member-${memberId}@test.local`,
          outsiderId,
          `followed-outsider-${outsiderId}@test.local`,
          teamId,
          otherTeamId,
        ],
      );
      await client.query(
        `INSERT INTO memberships (user_id, team_id, role)
         VALUES ($1, $3, 'owner'), ($2, $3, 'member'), ($4, $5, 'owner')`,
        [ownerId, memberId, teamId, outsiderId, otherTeamId],
      );
      // A team project, the member's own private project, a private one shared with them, a private
      // one that is not, an archived one, and one in a team they are not in (shared with them anyway).
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, created_by) VALUES
           ($1, $7, 'Team', gen_random_uuid()::text, 'standard', 'active', 'team', $8),
           ($2, $7, 'Mine', gen_random_uuid()::text, 'standard', 'active', 'private', $9),
           ($3, $7, 'Shared', gen_random_uuid()::text, 'standard', 'active', 'private', $8),
           ($4, $7, 'Hidden', gen_random_uuid()::text, 'standard', 'active', 'private', $8),
           ($5, $7, 'Archived', gen_random_uuid()::text, 'standard', 'archived', 'team', $8),
           ($6, $10, 'Foreign', gen_random_uuid()::text, 'standard', 'active', 'team', $11)`,
        [
          project.team,
          project.privateOwn,
          project.privateShared,
          project.privateHidden,
          project.archived,
          project.foreign,
          teamId,
          ownerId,
          memberId,
          otherTeamId,
          outsiderId,
        ],
      );
      await client.query(
        `INSERT INTO project_collaborators (project_id, user_id, role, source)
         VALUES ($1, $3, 'viewer', 'manual'), ($2, $3, 'editor', 'manual')`,
        [project.privateShared, project.foreign, memberId],
      );
      // Chats the member follows (and one they unfollowed): two per project, a pair sharing an
      // instant, project-less chats of their team and of another team, and an archived chat.
      const followed: { id: string; projectId: string | null; teamId: string; createdBy: string; archived: boolean }[] =
        [];
      const seed = async (projectId: string | null, chatTeamId: string, createdBy: string, archived = false) => {
        const id = randomUUID();
        followed.push({ id, projectId, teamId: chatTeamId, createdBy, archived });
        const at = new Date(Date.UTC(2026, 3, 1, 0, 0, 0) - Math.floor(followed.length / 2) * 60_000).toISOString();
        await client.query(
          `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, archived_at, created_at, updated_at, last_activity_at)
           VALUES ($1, 'followed', 'completed', $2, $3, $4, $5, $6::timestamptz, $6::timestamptz, $6::timestamptz)`,
          [id, chatTeamId, createdBy, projectId, archived ? at : null, at],
        );
        await client.query(
          "INSERT INTO task_notification_followers (user_id, task_id, following, source) VALUES ($1, $2, TRUE, 'explicit')",
          [memberId, id],
        );
      };
      for (const projectId of Object.values(project)) {
        const chatTeamId = projectId === project.foreign ? otherTeamId : teamId;
        const creator = projectId === project.foreign ? outsiderId : ownerId;
        await seed(projectId, chatTeamId, creator);
        await seed(projectId, chatTeamId, creator);
      }
      await seed(null, teamId, ownerId);
      await seed(null, otherTeamId, outsiderId);
      await seed(project.team, teamId, ownerId, true);
      const unfollowedId = randomUUID();
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'unfollowed', 'completed', $2, $3, $4)`,
        [unfollowedId, teamId, ownerId, project.team],
      );
      await client.query(
        "INSERT INTO task_notification_followers (user_id, task_id, following, source) VALUES ($1, $2, FALSE, 'explicit')",
        [memberId, unfollowedId],
      );

      const viewer = { userId: memberId, userRole: "user", teamId, teamRole: "member" };
      // The oracle: each followed, unarchived chat in an active project (or none) that the
      // canonical per-chat check opens for the member, newest first and the larger id first on a tie.
      const { rows: facts } = await client.query<{ id: string; last_activity_at: Date; active: boolean }>(
        `SELECT t.id, t.last_activity_at, (p.id IS NULL OR p.status = 'active') AS active
           FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
          WHERE t.id = ANY($1::uuid[])`,
        [followed.map((chat) => chat.id)],
      );
      const expected: string[] = [];
      for (const chat of followed) {
        const fact = facts.find((row) => row.id === chat.id);
        if (!fact || chat.archived || !fact.active) continue;
        const opens = await authorizeTaskAccess(
          client as never,
          { id: chat.id, createdBy: chat.createdBy, teamId: chat.teamId, projectId: chat.projectId },
          viewer,
        );
        if (opens) expected.push(chat.id);
      }
      const at = (id: string) => facts.find((row) => row.id === id)?.last_activity_at.getTime() ?? 0;
      expected.sort((a, b) => at(b) - at(a) || (a < b ? 1 : a > b ? -1 : 0));
      // Not vacuous: the team, own, shared projects and the team's project-less chat open (7);
      // the hidden, archived, foreign projects and the other team's chat do not.
      expect(expected).toHaveLength(7);

      const store = createTaskStore(client as never);
      const pages: string[][] = [];
      let cursor: { lastActivityAt: Date; id: string } | undefined;
      for (let page = 0; page < 5; page++) {
        const rows = await store.list({ ownedBy: memberId, orFollowedBy: memberId, viewer, limit: 3, cursor });
        pages.push(rows.map((task) => task.id));
        const last = rows.at(-1);
        if (!last || rows.length < 3) break;
        cursor = { lastActivityAt: last.last_activity_at, id: last.id };
      }
      expect(pages).toEqual([expected.slice(0, 3), expected.slice(3, 6), expected.slice(6)]);
    });
  });
});

describe("task-db my chats (query shape)", () => {
  test("the followed chats check their projects as one set per statement; the other branches per chat", async () => {
    let listSql = "";
    const pool = {
      query: async (query: string) => {
        listSql = query;
        return { rows: [], rowCount: 0 };
      },
    };
    const userId = "44444444-4444-4444-8444-444444444444";
    await createTaskStore(pool as never).list({
      ownedBy: userId,
      orFollowedBy: userId,
      viewer: { userId, userRole: "user", teamId: "55555555-5555-4555-8555-555555555555", teamRole: "member" },
      limit: 51,
    });
    const candidates = listSql.slice(listSql.indexOf("WITH bounded_tasks"), listSql.indexOf(") candidate"));
    const branches = candidates.split("UNION");
    const followedBranch =
      branches.find((branch) => branch.includes("FROM task_notification_followers followed")) ?? "";
    const ownBranches = branches.filter((branch) => branch !== followedBranch);
    // Read whole before the page is taken, the followed chats must not pay a project lookup each:
    // that priced "my chats" over Postgres's JIT threshold for a member following thousands of chats.
    expect(followedBranch).toContain("t.id = ANY (ARRAY(");
    expect(followedBranch).toContain("t.project_id = ANY (ARRAY(");
    expect(followedBranch).not.toContain("WHERE p.id = t.project_id");
    // Created by, assigned to, and the client chats the viewer was brought into as their talent.
    expect(ownBranches).toHaveLength(3);
    for (const branch of ownBranches) expect(branch).toContain("WHERE p.id = t.project_id");
  });
});

describe("task-db Recents search (query shape)", () => {
  test("a search term is a literal substring: backslash, % and _ match themselves", () => {
    expect(taskSearchPattern("pricing page")).toBe("%pricing page%");
    expect(taskSearchPattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });

  test("a search reads only transcript lines, through the indexed predicate, under a statement timeout", async () => {
    const queries: string[] = [];
    let listParams: unknown[] = [];
    const pool = {
      query: async (query: string, params?: unknown[]) => {
        queries.push(query);
        if (params) listParams = params;
        return { rows: [], rowCount: 0 };
      },
    };

    await createTaskStore(pool as never).list({
      teamId: "55555555-5555-4555-8555-555555555555",
      orCreatedBy: "44444444-4444-4444-8444-444444444444",
      search: "100%",
    });

    expect(queries[0]).toBe(`SET LOCAL statement_timeout = '${TASK_SEARCH_STATEMENT_TIMEOUT_MS}ms'`);
    const listQuery = (queries[1] ?? "").replace(/\s+/g, " ");
    expect(listQuery).toContain("search_message.message_type = 'message' AND CASE");
    expect(listQuery).toContain("search_task_message.message_type = 'text'");
    // Title, agent line, legacy line — in each of the four access branches (team, talent chats, own,
    // and the client chats the viewer was brought into as their talent).
    expect(listQuery.match(/ESCAPE '\\'/g)).toHaveLength(12);
    expect(listParams).toContain("%100\\%%");
  });

  test("a list without a search keeps its plain single read", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (query: string) => {
        queries.push(query);
        return { rows: [], rowCount: 0 };
      },
    };

    await createTaskStore(pool as never).list({ teamId: "55555555-5555-4555-8555-555555555555" });

    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("statement_timeout");
    expect(queries[0]).not.toContain("ILIKE");
  });
});

describe.skipIf(!DB_AVAILABLE)("task-db Recents search (database)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("matches the title or a chat line, never tool noise, and only inside the viewer's list", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      const otherTeamId = randomUUID();
      const userId = randomUUID();
      const teammateId = randomUUID();
      const outsiderId = randomUUID();
      const privateProjectId = randomUUID();
      const byTitle = randomUUID();
      const byAgentMessage = randomUUID();
      const byLegacyMessage = randomUUID();
      const byToolOnly = randomUUID();
      const byThinkingOnly = randomUUID();
      const unrelated = randomUUID();
      const otherTeam = randomUUID();
      const privateChat = randomUUID();
      const agentSession = randomUUID();
      const toolSession = randomUUID();
      const thinkingSession = randomUUID();
      const otherSession = randomUUID();

      await client.query(
        `INSERT INTO teams (id, name, slug) VALUES ($1, 'search team', $2), ($3, 'search other', $4)`,
        [teamId, `search-${teamId}`, otherTeamId, `search-other-${otherTeamId}`],
      );
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Search User', $3),
                ($4, $5, 'x', 'Search Teammate', $3),
                ($6, $7, 'x', 'Search Outsider', $8)`,
        [
          userId,
          `search-${userId}@test.local`,
          teamId,
          teammateId,
          `search-mate-${teammateId}@test.local`,
          outsiderId,
          `search-out-${outsiderId}@test.local`,
          otherTeamId,
        ],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, created_by)
         VALUES ($1, $2, 'Private', $3, 'standard', 'active', 'private', $4)`,
        [privateProjectId, teamId, `search-private-${privateProjectId}`, teammateId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'Pricing PAGE for launch', 'completed', $9, $10, NULL),
                ($2, 'Untitled', 'completed', $9, $10, NULL),
                ($3, 'Brief chat', 'completed', $9, $10, NULL),
                ($4, 'Tool chat', 'completed', $9, $10, NULL),
                ($5, 'Thinking chat', 'completed', $9, $10, NULL),
                ($6, 'Something else', 'completed', $9, $10, NULL),
                ($7, 'Pricing page elsewhere', 'completed', $11, $12, NULL),
                ($8, 'Pricing page in a private project', 'completed', $9, $13, $14)`,
        [
          byTitle,
          byAgentMessage,
          byLegacyMessage,
          byToolOnly,
          byThinkingOnly,
          unrelated,
          otherTeam,
          privateChat,
          teamId,
          userId,
          otherTeamId,
          outsiderId,
          teammateId,
          privateProjectId,
        ],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $5, 'claude', '/tmp/search-a', 'idle'),
                ($2, $6, 'claude', '/tmp/search-b', 'idle'),
                ($3, $7, 'claude', '/tmp/search-c', 'idle'),
                ($4, $8, 'claude', '/tmp/search-d', 'idle')`,
        [
          agentSession,
          toolSession,
          thinkingSession,
          otherSession,
          byAgentMessage,
          byToolOnly,
          byThinkingOnly,
          otherTeam,
        ],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $5, 1, 'user', 'message', $9::jsonb),
                ($2, $6, 1, 'tool', 'tool_result', $10::jsonb),
                ($3, $7, 1, 'assistant', 'thinking', $11::jsonb),
                ($4, $8, 1, 'assistant', 'message', $12::jsonb)`,
        [
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          agentSession,
          toolSession,
          thinkingSession,
          otherSession,
          JSON.stringify({ text: "Please make a pricing page with three plans" }),
          JSON.stringify({ text: "wrote pricing page.html" }),
          JSON.stringify({ text: "planning the pricing page layout" }),
          JSON.stringify({ text: "pricing page for another team" }),
        ],
      );
      await client.query(
        `INSERT INTO task_messages (task_id, role, content, message_type)
         VALUES ($1, 'user', 'Legacy brief: a pricing page for the spring sale', 'text')`,
        [byLegacyMessage],
      );

      const store = createTaskStore(client as never);
      const viewer = { userId, userRole: "user", teamId, teamRole: "member" };
      const ids = async (search: string) =>
        new Set((await store.list({ teamId, orCreatedBy: userId, viewer, search })).map((row) => row.id));

      // Title (any case), agent chat line, legacy chat line. Never tool or thinking
      // rows, another team's chat, or a private project the viewer cannot open.
      expect(await ids("pricing page")).toEqual(new Set([byTitle, byAgentMessage, byLegacyMessage]));
      expect(
        (await store.list({ createdBy: userId, viewer, search: "pricing page" })).map((row) => row.id).sort(),
      ).toEqual([byTitle, byAgentMessage, byLegacyMessage].sort());

      // `%` and `_` are literal characters in a search, not wildcards.
      expect(await ids("pricing%page")).toEqual(new Set());
      expect(await ids("pricing_page")).toEqual(new Set());
      await client.query(`UPDATE tasks SET title = 'Sale: 100%_off banner' WHERE id = $1`, [unrelated]);
      expect(await ids("100%_off")).toEqual(new Set([unrelated]));
    });
  });
});
