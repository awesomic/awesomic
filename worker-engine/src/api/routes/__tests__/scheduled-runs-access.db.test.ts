import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createSchedulingStore, type ScheduledRunRow } from "@/scheduling/scheduling-service.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import { createScheduledRunHandlers, type ScheduledRunFire } from "../scheduled-runs.ts";

const DB_AVAILABLE = await isDbReachable();

/**
 * The scheduled-runs access exploit against real project, collaborator, and
 * schedule tables: a teammate outside a private project must not list, read,
 * rewrite, or fire the creator's schedule on it.
 */
describe.skipIf(!DB_AVAILABLE)("scheduled runs access against the database", () => {
  let pool: PgPool;
  let teamId: string;
  let creatorId: string;
  let teammateId: string;
  let privateProjectId: string;
  let privateScheduleId: string;
  let teamScheduleId: string;

  beforeAll(async () => {
    pool = (await getTestPool()) as unknown as PgPool;
    const users = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('sched-creator-' || gen_random_uuid() || '@test.local', 'hash'),
              ('sched-teammate-' || gen_random_uuid() || '@test.local', 'hash')
       RETURNING id`,
    );
    [creatorId, teammateId] = users.rows.map((r) => r.id) as [string, string];
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('Design', 'design-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = team.rows[0]!.id;
    const project = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by, visibility)
       VALUES ($1, 'Brand refresh', 'brand-' || gen_random_uuid(), 'standard', 'active', $2, 'private') RETURNING id`,
      [teamId, creatorId],
    );
    privateProjectId = project.rows[0]!.id;
    const schedules = await pool.query<{ id: string; project_id: string | null }>(
      `INSERT INTO scheduled_runs (team_id, project_id, created_by, title, prompt, recurrence)
       VALUES ($1, $2, $3, 'Weekly brand digest', 'Summarize this week''s brand changes', '{"kind":"daily","hour":9,"minute":0}'::jsonb),
              ($1, NULL, $3, 'Team standup notes', 'Collect standup notes', '{"kind":"daily","hour":9,"minute":0}'::jsonb)
       RETURNING id, project_id`,
      [teamId, privateProjectId, creatorId],
    );
    privateScheduleId = schedules.rows.find((r) => r.project_id)!.id;
    teamScheduleId = schedules.rows.find((r) => !r.project_id)!.id;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM scheduled_runs WHERE team_id = $1`, [teamId]);
    await pool.query(
      `DELETE FROM project_collaborators WHERE project_id IN (SELECT id FROM projects WHERE team_id = $1)`,
      [teamId],
    );
    await pool.query(`DELETE FROM projects WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [[creatorId, teammateId]]);
  });

  function handlers() {
    let fired = 0;
    const fire: ScheduledRunFire = async () => {
      fired += 1;
      return { status: "queued", executionId: null };
    };
    return { h: createScheduledRunHandlers(createSchedulingStore(pool), pool, fire), fired: () => fired };
  }

  const as = (userId: string) => ({ userId, teamId, userRole: "user", teamRole: "member" }) as unknown as AuthContext;
  const at = (id: string, suffix = "") => `http://test/scheduled-runs/${id}${suffix}`;
  const runNow = (id: string) => new Request(at(id, "/run-now"), { method: "POST" });

  test("a teammate outside the private project cannot list, read, rewrite, or fire the schedule", async () => {
    const { h, fired } = handlers();
    const list = (await (await h.handleList(new Request("http://test/scheduled-runs"), as(teammateId))).json()) as {
      scheduled_runs: ScheduledRunRow[];
    };
    expect(list.scheduled_runs.map((s) => s.id)).toEqual([teamScheduleId]);
    await expect(h.handleGet(new Request(at(privateScheduleId)), as(teammateId))).rejects.toBeInstanceOf(NotFoundError);
    const rewrite = new Request(at(privateScheduleId), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Delete every file in this project" }),
    });
    await expect(h.handlePatch(rewrite, as(teammateId))).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleRunNow(runNow(privateScheduleId), as(teammateId))).rejects.toBeInstanceOf(NotFoundError);
    expect(fired()).toBe(0);
    const stored = await pool.query<{ prompt: string }>(`SELECT prompt FROM scheduled_runs WHERE id = $1`, [
      privateScheduleId,
    ]);
    expect(stored.rows[0]?.prompt).toBe("Summarize this week's brand changes");
  });

  test("a viewer collaborator can read but not fire; the creator still can", async () => {
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      privateProjectId,
      teammateId,
    ]);
    const { h, fired } = handlers();
    expect((await h.handleGet(new Request(at(privateScheduleId)), as(teammateId))).status).toBe(200);
    await expect(h.handleRunNow(runNow(privateScheduleId), as(teammateId))).rejects.toBeInstanceOf(ForbiddenError);
    expect(fired()).toBe(0);
    expect((await h.handleRunNow(runNow(privateScheduleId), as(creatorId))).status).toBe(202);
    expect(fired()).toBe(1);
  });

  test("a viewer collaborator cannot create a schedule in the project", async () => {
    const { h } = handlers();
    const create = new Request("http://test/scheduled-runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Viewer digest",
        prompt: "Summarize the brand refresh",
        project_id: privateProjectId,
        recurrence: { kind: "daily", hour: 9, minute: 0 },
      }),
    });
    await expect(h.handleCreate(create, as(teammateId))).rejects.toBeInstanceOf(ForbiddenError);
    const count = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM scheduled_runs WHERE project_id = $1 AND created_by = $2`,
      [privateProjectId, teammateId],
    );
    expect(count.rows[0]?.n).toBe("0");
  });

  test("a list across many projects resolves real access in one project query", async () => {
    // 10 private (no access), 10 team-visible, 10 private shared with the teammate.
    const kinds = ["private", "team", "shared"] as const;
    const expectedVisible: string[] = [];
    for (let i = 0; i < 30; i++) {
      const kind = kinds[i % 3]!;
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (team_id, name, slug, kind, status, created_by, visibility)
         VALUES ($1, $2, 'bulk-' || gen_random_uuid(), 'standard', 'active', $3, $4) RETURNING id`,
        [teamId, `Client ${i}`, creatorId, kind === "team" ? "team" : "private"],
      );
      const projectId = project.rows[0]!.id;
      if (kind === "shared") {
        await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
          projectId,
          teammateId,
        ]);
      }
      const row = await pool.query<{ id: string }>(
        `INSERT INTO scheduled_runs (team_id, project_id, created_by, title, prompt, recurrence)
         VALUES ($1, $2, $3, $4, 'Weekly client digest', '{"kind":"daily","hour":9,"minute":0}'::jsonb) RETURNING id`,
        [teamId, projectId, creatorId, `Client ${i} digest`],
      );
      if (kind !== "private") expectedVisible.push(row.rows[0]!.id);
    }
    let projectQueries = 0;
    const countingPool = {
      query: (sql: string, params?: unknown[]) => {
        if (/FROM projects/.test(sql)) projectQueries += 1;
        return pool.query(sql, params);
      },
    } as unknown as PgPool;
    const h = createScheduledRunHandlers(createSchedulingStore(pool), countingPool);
    const list = (await (await h.handleList(new Request("http://test/scheduled-runs"), as(teammateId))).json()) as {
      scheduled_runs: ScheduledRunRow[];
    };
    const ids = list.scheduled_runs.map((s) => s.id);
    // The earlier viewer grant makes the brand digest visible too.
    expect(ids.sort()).toEqual([...expectedVisible, teamScheduleId, privateScheduleId].sort());
    expect(projectQueries).toBe(1);
  });
});
