import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import { createScheduledRunHandlers, type ScheduledRunFire } from "../scheduled-runs.ts";

/**
 * A schedule fires as its creator (start-scheduled-turn checks the creator's
 * edit access, not the caller's). So team membership alone must not let a
 * teammate read a schedule bound to a project they cannot see, nor rewrite or
 * fire someone else's schedule. These cases run the real access rule against a
 * pool stub that answers its one bulk project-permission lookup.
 */

const TEAM = "team-design";
const BRAND_PROJECT = "proj-brand-refresh";
const CREATOR = "user-maria";
const TEAMMATE = "user-oleh";

interface ProjectFixture {
  visibility: "private" | "team";
  default_access: "view" | "edit";
  collaborators?: Record<string, "editor" | "viewer">;
}

/** Answers the bulk lookup for any project ids in `projects`; counts how often it ran. */
function accessPool(projects: Record<string, ProjectFixture>, counter = { projectQueries: 0 }): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (!/FROM projects/.test(sql)) return { rows: [] };
      counter.projectQueries += 1;
      const [ids, userId] = params as [string[], string];
      return {
        rows: ids.flatMap((id) => {
          const project = projects[id];
          if (!project) return [];
          return [
            {
              id,
              team_id: TEAM,
              visibility: project.visibility,
              default_access: project.default_access,
              created_by: CREATOR,
              collaborator_role: project.collaborators?.[userId] ?? null,
              has_task_as_creator: false,
              viewer_scope: "team",
            },
          ];
        }),
      };
    },
  } as unknown as PgPool;
}

const PRIVATE_PROJECT: ProjectFixture = { visibility: "private", default_access: "view" };

function ctx(userId: string, teamRole: string | null = "member"): AuthContext {
  return { userId, teamId: TEAM, userRole: "user", teamRole } as unknown as AuthContext;
}

function schedule(over: Partial<ScheduledRunRow> = {}): ScheduledRunRow {
  return {
    id: "sch-weekly-brand-digest",
    team_id: TEAM,
    project_id: BRAND_PROJECT,
    created_by: CREATOR,
    title: "Weekly brand digest",
    prompt: "Summarize this week's changes to the brand refresh landing page",
    provider: "claude",
    model: "claude-opus-4-8[1m]",
    reasoning_effort: "high",
    recurrence: { kind: "weekly", weekday: 1, hour: 9, minute: 0 },
    timezone: "Europe/Kyiv",
    next_run_at: new Date("2026-10-19T06:00:00Z"),
    last_run_at: null,
    status: "active",
    task_id: "task-brand-digest",
    max_runs: null,
    run_count: 3,
    created_at: new Date("2026-09-01T00:00:00Z"),
    updated_at: new Date("2026-09-01T00:00:00Z"),
    route_decision: null,
    ...over,
  } as ScheduledRunRow;
}

function harness(project: ProjectFixture, row = schedule()) {
  const calls = { create: 0, update: 0, pause: 0, resume: 0, remove: 0, fire: 0, executions: 0 };
  const service = {
    create: async () => {
      calls.create += 1;
      return row;
    },
    get: async (id: string) => (id === row.id ? row : null),
    list: async () => [row, schedule({ id: "sch-team-standup", project_id: null, title: "Team standup notes" })],
    update: async () => {
      calls.update += 1;
      return { ...row, prompt: "rewritten" };
    },
    pause: async () => {
      calls.pause += 1;
      return { ...row, status: "paused" };
    },
    resume: async () => {
      calls.resume += 1;
      return row;
    },
    remove: async () => {
      calls.remove += 1;
    },
    listExecutions: async () => {
      calls.executions += 1;
      return [];
    },
  } as unknown as SchedulingStore;
  const fire: ScheduledRunFire = async () => {
    calls.fire += 1;
    return { status: "queued", executionId: "exec-1" };
  };
  return { h: createScheduledRunHandlers(service, accessPool({ [BRAND_PROJECT]: project }), fire), calls, row };
}

const url = (suffix = "") => `http://test/scheduled-runs/sch-weekly-brand-digest${suffix}`;
const patchReq = () =>
  new Request(url(), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Delete every file in this project" }),
  });
const post = (suffix: string) => new Request(url(suffix), { method: "POST" });

describe("scheduled runs on a project the caller cannot see", () => {
  test("a teammate outside the private project does not see the schedule in the list", async () => {
    const { h } = harness(PRIVATE_PROJECT);
    const res = await h.handleList(new Request("http://test/scheduled-runs"), ctx(TEAMMATE));
    const body = (await res.json()) as { scheduled_runs: ScheduledRunRow[] };
    expect(body.scheduled_runs.map((s) => s.id)).toEqual(["sch-team-standup"]);
  });

  test("a teammate outside the private project gets 404 on read, rewrite, and run-now", async () => {
    const { h, calls } = harness(PRIVATE_PROJECT);
    const caller = ctx(TEAMMATE);
    await expect(h.handleGet(new Request(url()), caller)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleListExecutions(new Request(url("/executions")), caller)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handlePatch(patchReq(), caller)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleRunNow(post("/run-now"), caller)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handlePause(post("/pause"), caller)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleDelete(new Request(url(), { method: "DELETE" }), caller)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(calls).toEqual({ create: 0, update: 0, pause: 0, resume: 0, remove: 0, fire: 0, executions: 0 });
  });
});

describe("scheduled runs the caller can see but does not own", () => {
  test("a project viewer can read the schedule but not rewrite, pause, delete, or fire it", async () => {
    const { h, calls } = harness({ ...PRIVATE_PROJECT, collaborators: { [TEAMMATE]: "viewer" } });
    const caller = ctx(TEAMMATE);
    expect((await h.handleGet(new Request(url()), caller)).status).toBe(200);
    await expect(h.handlePatch(patchReq(), caller)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.handleRunNow(post("/run-now"), caller)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.handlePause(post("/pause"), caller)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.handleResume(post("/resume"), caller)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.handleDelete(new Request(url(), { method: "DELETE" }), caller)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(calls.update + calls.pause + calls.resume + calls.remove + calls.fire).toBe(0);
  });

  test("a project editor who did not create the schedule cannot rewrite or fire it as the creator", async () => {
    const { h, calls } = harness({ visibility: "team", default_access: "edit" });
    const caller = ctx(TEAMMATE);
    await expect(h.handlePatch(patchReq(), caller)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.handleRunNow(post("/run-now"), caller)).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls.update + calls.fire).toBe(0);
  });

  test("the creator who lost edit access to the project cannot fire it", async () => {
    // Creator demoted to viewer on a project someone else now owns.
    const { h, calls } = harness(
      { ...PRIVATE_PROJECT, collaborators: { [TEAMMATE]: "viewer" } },
      schedule({ created_by: TEAMMATE }),
    );
    await expect(h.handleRunNow(post("/run-now"), ctx(TEAMMATE))).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls.fire).toBe(0);
  });
});

describe("the creator can always stop their own schedule", () => {
  test("after losing edit access, the creator can pause and delete it but not resume or rewrite it", async () => {
    const { h, calls } = harness(
      { ...PRIVATE_PROJECT, collaborators: { [TEAMMATE]: "viewer" } },
      schedule({ created_by: TEAMMATE }),
    );
    const creator = ctx(TEAMMATE);
    expect((await h.handlePause(post("/pause"), creator)).status).toBe(200);
    expect((await h.handleDelete(new Request(url(), { method: "DELETE" }), creator)).status).toBe(200);
    await expect(h.handleResume(post("/resume"), creator)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(h.handlePatch(patchReq(), creator)).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toMatchObject({ pause: 1, remove: 1, resume: 0, update: 0, fire: 0 });
  });

  test("after losing the project entirely, the creator can pause and delete it but not read, resume, or fire it", async () => {
    // Archived project or revoked access: the project lookup returns nothing, so the role is "none".
    const { h, calls } = harness(PRIVATE_PROJECT, schedule({ created_by: TEAMMATE, project_id: "proj-archived" }));
    const creator = ctx(TEAMMATE);
    const paused = await h.handlePause(post("/pause"), creator);
    expect(paused.status).toBe(200);
    // Stopping never reads the schedule back: its prompt may have been rewritten since.
    expect(await paused.json()).toEqual({ id: "sch-weekly-brand-digest", status: "paused" });
    expect((await h.handleDelete(new Request(url(), { method: "DELETE" }), creator)).status).toBe(200);
    const list = (await (await h.handleList(new Request("http://test/scheduled-runs"), creator)).json()) as {
      scheduled_runs: ScheduledRunRow[];
    };
    expect(list.scheduled_runs.map((s) => s.id)).toEqual(["sch-team-standup"]);
    await expect(h.handleGet(new Request(url()), creator)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleListExecutions(new Request(url("/executions")), creator)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(h.handleResume(post("/resume"), creator)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleRunNow(post("/run-now"), creator)).rejects.toBeInstanceOf(NotFoundError);
    expect(calls).toMatchObject({ pause: 1, remove: 1, resume: 0, fire: 0, executions: 0 });
  });

  test("a creator who can still see the project gets the paused schedule back", async () => {
    const { h } = harness(
      { ...PRIVATE_PROJECT, collaborators: { [TEAMMATE]: "viewer" } },
      schedule({ created_by: TEAMMATE }),
    );
    const body = (await (await h.handlePause(post("/pause"), ctx(TEAMMATE))).json()) as ScheduledRunRow;
    expect(body).toMatchObject({ id: "sch-weekly-brand-digest", status: "paused", title: "Weekly brand digest" });
  });

  test("a schedule with no recorded creator gives nobody the creator's exception", async () => {
    const { h, calls } = harness(PRIVATE_PROJECT, schedule({ created_by: null }));
    await expect(h.handlePause(post("/pause"), ctx(TEAMMATE))).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleDelete(new Request(url(), { method: "DELETE" }), ctx(TEAMMATE))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(calls).toMatchObject({ pause: 0, remove: 0 });
  });

  test("the creator's exception stays inside the schedule's team", async () => {
    const { h, calls } = harness(PRIVATE_PROJECT);
    const formerMember = { ...ctx(CREATOR), teamId: "team-other" } as AuthContext;
    await expect(h.handlePause(post("/pause"), formerMember)).rejects.toBeInstanceOf(NotFoundError);
    await expect(h.handleDelete(new Request(url(), { method: "DELETE" }), formerMember)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(calls).toMatchObject({ pause: 0, remove: 0 });
  });
});

describe("scheduled runs the caller manages", () => {
  test("the creator can rewrite and fire their schedule", async () => {
    const { h, calls } = harness(PRIVATE_PROJECT);
    expect((await h.handlePatch(patchReq(), ctx(CREATOR))).status).toBe(200);
    expect((await h.handleRunNow(post("/run-now"), ctx(CREATOR))).status).toBe(202);
    expect(calls).toMatchObject({ update: 1, fire: 1 });
  });

  test("a team admin can see, rewrite, and fire a member's schedule on a private project", async () => {
    const { h, calls } = harness(PRIVATE_PROJECT);
    const admin = ctx(TEAMMATE, "admin");
    const list = (await (await h.handleList(new Request("http://test/scheduled-runs"), admin)).json()) as {
      scheduled_runs: ScheduledRunRow[];
    };
    expect(list.scheduled_runs.map((s) => s.id)).toContain("sch-weekly-brand-digest");
    expect((await h.handlePatch(patchReq(), admin)).status).toBe(200);
    expect((await h.handleRunNow(post("/run-now"), admin)).status).toBe(202);
    expect(calls).toMatchObject({ update: 1, fire: 1 });
  });

  test("a team-wide schedule is still visible to every teammate but only managed by its creator", async () => {
    const teamWide = schedule({ project_id: null });
    const { h, calls } = harness(PRIVATE_PROJECT, teamWide);
    expect((await h.handleGet(new Request(url()), ctx(TEAMMATE))).status).toBe(200);
    await expect(h.handlePatch(patchReq(), ctx(TEAMMATE))).rejects.toBeInstanceOf(ForbiddenError);
    expect((await h.handlePatch(patchReq(), ctx(CREATOR))).status).toBe(200);
    expect(calls.update).toBe(1);
  });
});

describe("creating a schedule in a project", () => {
  const createReq = () =>
    new Request("http://test/scheduled-runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Weekly brand digest",
        prompt: "Summarize this week's changes to the brand refresh landing page",
        project_id: BRAND_PROJECT,
        recurrence: { kind: "weekly", days: [1], hour: 9, minute: 0 },
      }),
    });

  test("needs edit access: a viewer gets 403 and a teammate without access gets 404", async () => {
    const viewer = harness({ ...PRIVATE_PROJECT, collaborators: { [TEAMMATE]: "viewer" } });
    await expect(viewer.h.handleCreate(createReq(), ctx(TEAMMATE))).rejects.toBeInstanceOf(ForbiddenError);
    const outsider = harness(PRIVATE_PROJECT);
    await expect(outsider.h.handleCreate(createReq(), ctx(TEAMMATE))).rejects.toBeInstanceOf(NotFoundError);
    expect(viewer.calls.create + outsider.calls.create).toBe(0);
  });

  test("an editor can create", async () => {
    const { h, calls } = harness({ ...PRIVATE_PROJECT, collaborators: { [TEAMMATE]: "editor" } });
    expect((await h.handleCreate(createReq(), ctx(TEAMMATE))).status).toBe(201);
    expect(calls.create).toBe(1);
  });
});

describe("listing schedules across many projects", () => {
  test("resolves every project in one query and keeps exactly the visible schedules", async () => {
    const projects: Record<string, ProjectFixture> = {};
    const schedules: ScheduledRunRow[] = [];
    for (let i = 0; i < 120; i++) {
      const id = `proj-${i}`;
      // Every third project is private without access; the rest are team-visible.
      projects[id] = i % 3 === 0 ? PRIVATE_PROJECT : { visibility: "team", default_access: "view" };
      schedules.push(schedule({ id: `sch-${i}`, project_id: id }));
      schedules.push(schedule({ id: `sch-${i}-second`, project_id: id }));
    }
    const counter = { projectQueries: 0 };
    const service = { list: async () => schedules } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, accessPool(projects, counter));
    const res = await h.handleList(new Request("http://test/scheduled-runs"), ctx(TEAMMATE));
    const body = (await res.json()) as { scheduled_runs: ScheduledRunRow[] };
    const expected = schedules.filter((s) => Number(s.project_id?.slice("proj-".length)) % 3 !== 0).map((s) => s.id);
    expect(body.scheduled_runs.map((s) => s.id)).toEqual(expected);
    expect(counter.projectQueries).toBe(1);
  });
});
