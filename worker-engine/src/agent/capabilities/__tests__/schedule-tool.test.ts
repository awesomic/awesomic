import { describe, expect, test } from "bun:test";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import {
  createScheduleHandlers,
  SCHEDULE_RUNS_DEFAULT,
  SCHEDULE_RUNS_MAX,
  SCHEDULE_TOOL_CAPABILITY_CLASS,
  SOMIC_SCHEDULE_MCP_SERVER,
  SOMIC_SCHEDULE_TOOL_NAMES,
} from "../schedule-tool.ts";

describe("schedule tool — names + capability classes", () => {
  test("exposes the six fully-qualified tool names", () => {
    expect(SOMIC_SCHEDULE_TOOL_NAMES).toEqual([
      "mcp__schedule__schedule_create",
      "mcp__schedule__schedule_list",
      "mcp__schedule__schedule_update",
      "mcp__schedule__schedule_pause",
      "mcp__schedule__schedule_delete",
      "mcp__schedule__schedule_get_runs",
    ]);
    expect(SOMIC_SCHEDULE_MCP_SERVER).toBe("schedule");
  });

  test("reads are always_allow, mutations are schedule(always_ask)", () => {
    expect(SCHEDULE_TOOL_CAPABILITY_CLASS.schedule_list).toBe("read");
    expect(SCHEDULE_TOOL_CAPABILITY_CLASS.schedule_get_runs).toBe("read");
    expect(SCHEDULE_TOOL_CAPABILITY_CLASS.schedule_create).toBe("schedule");
    expect(SCHEDULE_TOOL_CAPABILITY_CLASS.schedule_delete).toBe("schedule");
  });
});

const SESSION_ID = "00000000-0000-4000-8000-00000000005e";
const TASK_ID = "00000000-0000-4000-8000-00000000007a";
const MESSAGE_ID = "00000000-0000-4000-8000-00000000003e";

/** The turn's persisted user message, written by the API with the sender as `author`. */
function turnMessageRow(authorId: string | null) {
  return {
    id: MESSAGE_ID,
    session_id: SESSION_ID,
    task_id: TASK_ID,
    role: "user",
    message_type: "message",
    content: {
      type: "message",
      role: "user",
      text: "Manage my schedules",
      ...(authorId ? { author: { id: authorId, email: "sender@example.test", name: "Sender" } } : {}),
    },
  };
}
const USER = "00000000-0000-4000-8000-0000000000c3";

function fakeSession(): Pick<AgentSession, "id" | "task_id"> {
  return { id: SESSION_ID, task_id: TASK_ID };
}

function runtime(pool: PgPool, service: SchedulingStore) {
  return { pool, service, currentMessageId: MESSAGE_ID };
}

function fakeRow(over: Partial<ScheduledRunRow> = {}): ScheduledRunRow {
  return {
    id: "sch1",
    team_id: "team1",
    project_id: null,
    created_by: USER,
    instructions_edited_by: USER,
    title: "Daily digest",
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

/** The chat's task, a turn sent by USER, and a project USER owns (so creation is allowed). */
function poolReturning(teamId: string | null, projectId: string | null = "project1") {
  return {
    query: async (sql: string) =>
      /FROM agent_messages/.test(sql)
        ? { rows: [turnMessageRow(USER)] }
        : /FROM users u/.test(sql)
          ? { rows: [{ user_role: "user", team_role: "member" }] }
          : /FROM projects/.test(sql)
            ? {
                rows: [
                  {
                    id: projectId,
                    team_id: teamId,
                    visibility: "team",
                    default_access: "view",
                    created_by: USER,
                    instructions_edited_by: USER,
                    collaborator_role: null,
                    has_task_as_creator: false,
                  },
                ],
              }
            : { rows: [{ team_id: teamId, project_id: projectId }] },
  } as unknown as PgPool;
}

describe("schedule tool — handlers", () => {
  test("create resolves the acting team and calls service.create", async () => {
    const calls: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        calls.push(input);
        return fakeRow({ id: "new-sched" });
      },
    } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning("team1"), service), fakeSession());
    const res = await h.create({
      title: "Digest",
      prompt: "summarize PRs",
      recurrence: { kind: "daily", hour: 9, minute: 0 },
      model: "gpt-5.5",
      reasoningEffort: "xhigh",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      teamId: "team1",
      projectId: "project1",
      title: "Digest",
      model: "gpt-5.5",
      reasoningEffort: "xhigh",
    });
    expect(res.content[0]!.text).toContain("new-sched");
  });

  test("create preserves null project for team-wide task chats", async () => {
    const calls: unknown[] = [];
    const service = {
      create: async (input: unknown) => {
        calls.push(input);
        return fakeRow({ id: "team-sched" });
      },
    } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning("team1", null), service), fakeSession());
    await h.create({ title: "Digest", prompt: "summarize PRs", recurrence: { kind: "daily", hour: 9, minute: 0 } });
    expect(calls[0]).toMatchObject({ teamId: "team1", projectId: null });
  });

  test("create surfaces an error as tool text (not a throw) when there is no team", async () => {
    const service = { create: async () => fakeRow() } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning(null), service), fakeSession());
    const res = await h.create({ title: "x", prompt: "y", recurrence: { kind: "daily", hour: 9, minute: 0 } });
    expect(res.content[0]!.text).toContain("Error");
    expect(res.content[0]!.text).toContain("team chat");
  });

  // The admin error KPI and chat-health page only count a tool_result whose
  // persisted envelope has `isError` true (admin-errors.ts,
  // admin-chat-health.ts). A failure returned as plain text is invisible there.
  test("a failed schedule tool call is reported as an MCP error, not plain text", async () => {
    const service = { create: async () => fakeRow() } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning(null), service), fakeSession());
    const res = await h.create({ title: "x", prompt: "y", recurrence: { kind: "daily", hour: 9, minute: 0 } });
    expect(res.isError).toBe(true);
  });

  test("a successful schedule tool call is not reported as an MCP error", async () => {
    const service = { create: async () => fakeRow({ id: "ok-sched" }) } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning("team1"), service), fakeSession());
    const res = await h.create({ title: "x", prompt: "y", recurrence: { kind: "daily", hour: 9, minute: 0 } });
    expect(res.isError).toBeUndefined();
  });

  test("get_runs refuses a schedule from another team", async () => {
    const service = {
      get: async () => fakeRow({ team_id: "other-team" }),
      listExecutions: async () => [],
    } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning("team1"), service), fakeSession());
    const res = await h.getRuns({ id: "sch1" });
    expect(res.content[0]!.text).toContain("not found");
  });

  test("get_runs serves an over-cap page size from the newest runs instead of refusing it", async () => {
    const asked: number[] = [];
    const service = {
      get: async () => fakeRow({ team_id: "team1" }),
      listExecutions: async (_id: string, opts?: { limit?: number }) => {
        asked.push(opts?.limit ?? -1);
        return [];
      },
    } as unknown as SchedulingStore;
    const h = createScheduleHandlers(runtime(poolReturning("team1"), service), fakeSession());

    await h.getRuns({ id: "sch1", limit: 200 });
    await h.getRuns({ id: "sch1", limit: 0 });
    await h.getRuns({ id: "sch1" });

    expect(asked).toEqual([SCHEDULE_RUNS_MAX, 1, SCHEDULE_RUNS_DEFAULT]);
  });
});
