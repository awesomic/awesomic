import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { SCHEDULE_PROVIDERS } from "@/scheduling/model-config.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createScheduledRunHandlers, type ScheduledRunFire } from "../scheduled-runs.ts";

/**
 * Minimal pool stub for the handleCreate authorizeProjectForActor gate: returns
 * `project` for the `FROM projects` lookup and empty rows otherwise. With no
 * project the gate resolves role "none"; a project `created_by` the caller
 * resolves "owner". Only consulted when the request carries a project_id.
 */
function stubPool(project?: Record<string, unknown>): PgPool {
  return {
    query: async (sql: string) => ({
      rows: /FROM projects/.test(sql) && project ? [project] : [],
    }),
  } as unknown as PgPool;
}

function authCtx(over: Partial<AuthContext> = {}): AuthContext {
  return { userId: "user1", teamId: "team1", userRole: "user", ...over } as unknown as AuthContext;
}

function row(over: Partial<ScheduledRunRow> = {}): ScheduledRunRow {
  return {
    id: "sch1",
    team_id: "team1",
    project_id: null,
    created_by: "user1",
    instructions_edited_by: "user1",
    title: "Digest",
    prompt: "summarize",
    provider: "claude",
    model: "claude-opus-4-8[1m]",
    reasoning_effort: "high",
    recurrence: { kind: "daily", hour: 9, minute: 0 },
    timezone: "UTC",
    next_run_at: new Date("2026-06-01T09:00:00Z"),
    last_run_at: null,
    status: "active",
    task_id: null,
    max_runs: null,
    run_count: 0,
    created_at: new Date(),
    updated_at: new Date(),
    route_decision: null,
    ...over,
  };
}

function postReq(body: unknown, path = "http://test/scheduled-runs") {
  return new Request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("scheduled-runs route handlers", () => {
  test("create validates + persists, returns 201", async () => {
    const created: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        created.push(input);
        return row({ id: "new" });
      },
    } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    const res = await h.handleCreate(
      postReq({ title: "Digest", prompt: "summarize PRs", recurrence: { kind: "daily", hour: 9, minute: 0 } }),
      authCtx(),
    );
    expect(res.status).toBe(201);
    expect(created[0]).toMatchObject({ teamId: "team1", createdBy: "user1", title: "Digest" });
  });

  test("create accepts explicit model and reasoning effort", async () => {
    const created: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        created.push(input);
        return row({ id: "new", provider: "codex", model: "gpt-5.5", reasoning_effort: "xhigh" });
      },
    } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    await h.handleCreate(
      postReq({
        title: "Digest",
        prompt: "summarize PRs",
        provider: "codex",
        model: "gpt-5.5",
        reasoning_effort: "xhigh",
        recurrence: { kind: "daily", hour: 9, minute: 0 },
      }),
      authCtx(),
    );
    expect(created[0]).toMatchObject({ provider: "codex", model: "gpt-5.5", reasoningEffort: "xhigh" });
  });

  /**
   * The route held its own provider vocabulary — a literal list written when
   * OpenCode was added and never updated for Cursor. The scheduling boundary
   * (`normalizeScheduleModelConfig`) accepts `cursor`, and it is what actually
   * decides the stored tuple. So the same selection got two different answers
   * depending on which field the caller filled in: naming the model was
   * accepted, naming the provider that model implies was refused.
   */
  test("create accepts every provider the scheduling boundary accepts", async () => {
    for (const provider of SCHEDULE_PROVIDERS) {
      const created: unknown[] = [];
      const service = {
        create: async (input: unknown) => {
          created.push(input);
          return row({ id: "new" });
        },
      } as unknown as SchedulingStore;
      const h = createScheduledRunHandlers(service, stubPool());
      const res = await h.handleCreate(
        postReq({
          title: "Digest",
          prompt: "summarize PRs",
          provider,
          recurrence: { kind: "daily", hour: 9, minute: 0 },
        }),
        authCtx(),
      );
      expect(res.status).toBe(201);
      expect(created[0]).toMatchObject({ provider });
    }
  });

  test("create refuses an explicit provider and an inferred provider identically", async () => {
    const created: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        created.push(input);
        return row({ id: "new", provider: "cursor", model: "cursor/composer-2.5" });
      },
    } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    const base = { title: "Digest", prompt: "summarize PRs", recurrence: { kind: "daily", hour: 9, minute: 0 } };

    // Inferred from the model id — accepted before this change.
    await h.handleCreate(postReq({ ...base, model: "cursor/composer-2.5" }), authCtx());
    // The same selection, stating the provider the model already implies.
    await h.handleCreate(postReq({ ...base, provider: "cursor", model: "cursor/composer-2.5" }), authCtx());

    expect(created).toHaveLength(2);
    expect(created[1]).toMatchObject({ provider: "cursor", model: "cursor/composer-2.5" });
  });

  test("update accepts every provider the scheduling boundary accepts", async () => {
    for (const provider of SCHEDULE_PROVIDERS) {
      const patches: unknown[] = [];
      const service = {
        get: async () => row(),
        update: async (_id: string, patch: unknown) => {
          patches.push(patch);
          return row({ provider });
        },
      } as unknown as SchedulingStore;
      const h = createScheduledRunHandlers(service, stubPool());
      const res = await h.handlePatch(
        new Request("http://test/scheduled-runs/sch1", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider }),
        }),
        authCtx(),
      );
      expect(res.status).toBe(200);
      expect(patches[0]).toMatchObject({ provider });
    }
  });

  test("create still refuses a provider no boundary accepts", async () => {
    const service = { create: async () => row() } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    await expect(
      h.handleCreate(
        postReq({
          title: "t",
          prompt: "x",
          provider: "anthropic",
          recurrence: { kind: "daily", hour: 9, minute: 0 },
        }),
        authCtx(),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("create rejects a missing title (400) and a bad recurrence (400)", async () => {
    const service = { create: async () => row() } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    await expect(
      h.handleCreate(postReq({ prompt: "x", recurrence: { kind: "daily", hour: 9, minute: 0 } }), authCtx()),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      h.handleCreate(
        postReq({ title: "t", prompt: "x", recurrence: { kind: "interval", everyMinutes: 1 } }),
        authCtx(),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      h.handleCreate(
        postReq({ title: "t", prompt: "x".repeat(10_001), recurrence: { kind: "daily", hour: 9, minute: 0 } }),
        authCtx(),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("create without a team is forbidden", async () => {
    const service = { create: async () => row() } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    await expect(
      h.handleCreate(
        postReq({ title: "t", prompt: "x", recurrence: { kind: "daily", hour: 9, minute: 0 } }),
        authCtx({ teamId: null }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("create refuses an unauthorized project_id (404, no existence leak)", async () => {
    const created: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        created.push(input);
        return row({ id: "new" });
      },
    } as unknown as SchedulingStore;
    // stubPool() with no project row → authorizeProjectForActor resolves "none".
    const h = createScheduledRunHandlers(service, stubPool());
    await expect(
      h.handleCreate(
        postReq({
          title: "t",
          prompt: "x",
          project_id: "00000000-0000-0000-0000-000000000999",
          recurrence: { kind: "daily", hour: 9, minute: 0 },
        }),
        authCtx(),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(created).toHaveLength(0); // never reached service.create
  });

  test("create accepts a project_id the caller is authorized for (201)", async () => {
    const created: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        created.push(input);
        return row({ id: "new", project_id: "p-owned" });
      },
    } as unknown as SchedulingStore;
    // Project created_by the caller → deriveProjectAccessRole returns "owner".
    const ownedProject = {
      id: "p-owned",
      team_id: "team1",
      status: "active",
      visibility: "team",
      default_access: "view",
      created_by: "user1",
    };
    const h = createScheduledRunHandlers(service, stubPool(ownedProject));
    const res = await h.handleCreate(
      postReq({
        title: "t",
        prompt: "x",
        project_id: "p-owned",
        recurrence: { kind: "daily", hour: 9, minute: 0 },
      }),
      authCtx(),
    );
    expect(res.status).toBe(201);
    expect(created[0]).toMatchObject({ projectId: "p-owned", teamId: "team1" });
  });

  test("get/executions refuse a schedule from another team (404, no existence leak)", async () => {
    const service = {
      get: async () => row({ team_id: "other-team" }),
      listExecutions: async () => [],
    } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    await expect(h.handleGet(new Request("http://test/scheduled-runs/sch1"), authCtx())).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      h.handleListExecutions(new Request("http://test/scheduled-runs/sch1/executions"), authCtx()),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("run-now returns 202 on queue and 409 on duplicate window", async () => {
    const service = { get: async () => row() } as unknown as SchedulingStore;
    const fireQueued: ScheduledRunFire = async () => ({ status: "queued", executionId: "e1" });
    const okHandlers = createScheduledRunHandlers(service, stubPool(), fireQueued);
    const res = await okHandlers.handleRunNow(
      new Request("http://test/scheduled-runs/sch1/run-now", { method: "POST" }),
      authCtx(),
    );
    expect(res.status).toBe(202);

    const fireDup: ScheduledRunFire = async () => ({ status: "duplicate", executionId: null });
    const dupHandlers = createScheduledRunHandlers(service, stubPool(), fireDup);
    const dup = await dupHandlers.handleRunNow(
      new Request("http://test/scheduled-runs/sch1/run-now", { method: "POST" }),
      authCtx(),
    );
    expect(dup.status).toBe(409);
  });

  test("pause/resume no-ops return the existing schedule shape", async () => {
    const pausedSchedule = row({ status: "paused" });
    const activeSchedule = row({ status: "active" });
    const seen: string[] = [];
    const service = {
      get: async (id: string) => {
        seen.push(id);
        return seen.length === 1 ? pausedSchedule : activeSchedule;
      },
      pause: async () => null,
      resume: async () => null,
    } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());

    const pause = await h.handlePause(
      new Request("http://test/scheduled-runs/sch1/pause", { method: "POST" }),
      authCtx(),
    );
    expect(pause.status).toBe(200);
    expect(await pause.json()).toMatchObject({ id: "sch1", status: "paused", title: "Digest" });

    const resume = await h.handleResume(
      new Request("http://test/scheduled-runs/sch1/resume", { method: "POST" }),
      authCtx(),
    );
    expect(resume.status).toBe(200);
    expect(await resume.json()).toMatchObject({ id: "sch1", status: "active", title: "Digest" });
  });

  test("list is scoped to the caller's team", async () => {
    const seen: unknown[] = [];
    const service = {
      list: async (f: unknown) => {
        seen.push(f);
        return [row()];
      },
    } as unknown as SchedulingStore;
    const h = createScheduledRunHandlers(service, stubPool());
    const res = await h.handleList(new Request("http://test/scheduled-runs?project_id=p1&status=active"), authCtx());
    expect(res.status).toBe(200);
    expect(seen[0]).toMatchObject({ teamId: "team1", projectId: "p1", status: "active" });
  });
});
