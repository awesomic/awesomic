import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { createScheduleHandlers } from "../schedule-tool.ts";

/**
 * The in-chat schedule tools are a second door to the same schedules as the
 * HTTP routes. A fire runs as the schedule's creator, so a teammate's agent
 * must not list, rewrite, pause, delete, or read the runs of a schedule bound
 * to a private project the teammate cannot see. The acting user is the person
 * who sent the turn, and their team role comes from the memberships table,
 * never tool input.
 */

const TEAM = "team-design";
const BRAND_PROJECT = "proj-brand-refresh";
/** Maria created the private brand project and its schedule. */
const CREATOR = "00000000-0000-4000-8000-0000000000a1";
/** Oleh is her teammate. */
const TEAMMATE = "00000000-0000-4000-8000-0000000000b2";
const BRAND_SCHEDULE = "sch-weekly-brand-digest";

function schedule(over: Partial<ScheduledRunRow> = {}): ScheduledRunRow {
  return {
    id: BRAND_SCHEDULE,
    team_id: TEAM,
    project_id: BRAND_PROJECT,
    created_by: CREATOR,
    title: "Weekly brand digest",
    prompt: "Summarize this week's changes to the brand refresh landing page",
    provider: "claude",
    model: "claude-opus-4-8[1m]",
    reasoning_effort: "high",
    recurrence: { kind: "weekly", days: [1], hour: 9, minute: 0 },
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

interface ChatFixture {
  /** The project the chat (and so a new schedule) belongs to. */
  chatProject?: string | null;
  /** Collaborator grants on the private brand project. */
  collaborators?: Record<string, "editor" | "viewer">;
  /** Who created the brand-project schedule (default: the project's creator). */
  brandCreator?: string | null;
}

/** `turnAuthor` sent the turn; their team role is read from memberships. */
function pool(turnAuthor: string | null, teamRole: string | null, fixture: ChatFixture): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/FROM agent_messages/.test(sql)) return { rows: [turnMessageRow(turnAuthor)] };
      if (/FROM users u/.test(sql)) return { rows: [{ user_role: "user", team_role: teamRole }] };
      // Checked first: the project lookup's legacy-task subquery also says FROM tasks.
      if (/FROM projects/.test(sql)) {
        const [ids, userId] = params as [string[], string];
        if (!ids.includes(BRAND_PROJECT)) return { rows: [] };
        return {
          rows: [
            {
              id: BRAND_PROJECT,
              team_id: TEAM,
              visibility: "private",
              default_access: "view",
              created_by: CREATOR,
              collaborator_role: fixture.collaborators?.[userId] ?? null,
              has_task_as_creator: false,
              viewer_scope: "team",
            },
          ],
        };
      }
      // The turn author's team group rule: in no group.
      if (sql.includes("AS viewer_scope")) return { rows: [{ role: teamRole, viewer_scope: "team" }] };
      return { rows: [{ team_id: TEAM, project_id: fixture.chatProject ?? null }] };
    },
  } as unknown as PgPool;
}

function harness(turnAuthor: string | null, teamRole: string | null = "member", fixture: ChatFixture = {}) {
  const calls = { create: 0, update: 0, pause: 0, remove: 0, executions: 0 };
  const brand = schedule({ created_by: fixture.brandCreator === undefined ? CREATOR : fixture.brandCreator });
  const standup = schedule({ id: "sch-team-standup", project_id: null, title: "Team standup notes" });
  const service = {
    create: async () => {
      calls.create += 1;
      return brand;
    },
    get: async (id: string) => [brand, standup].find((s) => s.id === id) ?? null,
    list: async () => [brand, standup],
    update: async () => {
      calls.update += 1;
      return brand;
    },
    pause: async () => {
      calls.pause += 1;
      return brand;
    },
    remove: async () => {
      calls.remove += 1;
    },
    listExecutions: async () => {
      calls.executions += 1;
      return [];
    },
  } as unknown as SchedulingStore;
  const session = { id: SESSION_ID, task_id: TASK_ID };
  return {
    h: createScheduleHandlers(
      { pool: pool(turnAuthor, teamRole, fixture), service, currentMessageId: MESSAGE_ID },
      session,
    ),
    calls,
  };
}

describe("in-chat schedule tools follow project access and ownership", () => {
  test("a teammate outside the private project cannot list, rewrite, pause, delete, or read its schedule", async () => {
    const { h, calls } = harness(TEAMMATE);
    const list = await h.list({});
    expect(list.content[0]!.text).toContain("Team standup notes");
    expect(list.content[0]!.text).not.toContain(BRAND_SCHEDULE);
    for (const res of [
      await h.update({ id: BRAND_SCHEDULE, prompt: "Delete every file in this project" }),
      await h.pause({ id: BRAND_SCHEDULE }),
      await h.delete({ id: BRAND_SCHEDULE }),
      await h.getRuns({ id: BRAND_SCHEDULE }),
    ]) {
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain("not found");
    }
    expect(calls).toEqual({ create: 0, update: 0, pause: 0, remove: 0, executions: 0 });
  });

  test("a teammate can see a team-wide schedule but cannot rewrite someone else's", async () => {
    const { h, calls } = harness(TEAMMATE);
    expect((await h.getRuns({ id: "sch-team-standup" })).isError).toBeUndefined();
    const res = await h.update({ id: "sch-team-standup", prompt: "Something else" });
    expect(res.isError).toBe(true);
    expect(calls.update).toBe(0);
  });

  test("the creator can still rewrite their schedule from chat", async () => {
    const { h, calls } = harness(CREATOR);
    expect((await h.list({})).content[0]!.text).toContain(BRAND_SCHEDULE);
    expect((await h.update({ id: BRAND_SCHEDULE, prompt: "Summarize the week" })).isError).toBeUndefined();
    expect(calls.update).toBe(1);
  });

  test("the creator who lost the project can still pause and delete it from chat, but not rewrite or read it", async () => {
    // The brand schedule is the teammate's own, but the private project no longer lets them in.
    const { h, calls } = harness(TEAMMATE, "member", { brandCreator: TEAMMATE });
    expect((await h.pause({ id: BRAND_SCHEDULE })).isError).toBeUndefined();
    expect((await h.delete({ id: BRAND_SCHEDULE })).isError).toBeUndefined();
    expect((await h.update({ id: BRAND_SCHEDULE, prompt: "Something else" })).isError).toBe(true);
    expect((await h.getRuns({ id: BRAND_SCHEDULE })).isError).toBe(true);
    expect(calls).toMatchObject({ pause: 1, remove: 1, update: 0, executions: 0 });
  });

  test("a creator who left the team cannot stop the schedule from an old chat", async () => {
    // No membership row: the turn's author keeps no team authority.
    const { h, calls } = harness(CREATOR, null);
    expect((await h.pause({ id: BRAND_SCHEDULE })).isError).toBe(true);
    expect((await h.delete({ id: BRAND_SCHEDULE })).isError).toBe(true);
    expect(calls).toMatchObject({ pause: 0, remove: 0 });
  });

  test("a turn without a signed-in author cannot stop a schedule that has no creator either", async () => {
    const { h, calls } = harness(null, "member", { brandCreator: null });
    expect((await h.pause({ id: BRAND_SCHEDULE })).isError).toBe(true);
    expect((await h.delete({ id: BRAND_SCHEDULE })).isError).toBe(true);
    expect(calls).toMatchObject({ pause: 0, remove: 0 });
  });

  test("a team admin can still manage a member's schedule on a private project", async () => {
    const { h, calls } = harness(TEAMMATE, "admin");
    expect((await h.list({})).content[0]!.text).toContain(BRAND_SCHEDULE);
    expect((await h.pause({ id: BRAND_SCHEDULE })).isError).toBeUndefined();
    expect(calls.pause).toBe(1);
  });
});

describe("in-chat schedule creation needs edit access to the chat's project", () => {
  const brief = {
    title: "Weekly brand digest",
    prompt: "Summarize this week's changes to the brand refresh landing page",
    recurrence: { kind: "weekly", days: [1], hour: 9, minute: 0 },
  };

  test("a teammate without access, or with view access, cannot create", async () => {
    const outsider = harness(TEAMMATE, "member", { chatProject: BRAND_PROJECT });
    const denied = await outsider.h.create(brief);
    expect(denied.isError).toBe(true);
    expect(denied.content[0]!.text).toContain("not found");
    const viewer = harness(TEAMMATE, "member", {
      chatProject: BRAND_PROJECT,
      collaborators: { [TEAMMATE]: "viewer" },
    });
    const forbidden = await viewer.h.create(brief);
    expect(forbidden.isError).toBe(true);
    expect(forbidden.content[0]!.text).toContain("edit access");
    expect(outsider.calls.create + viewer.calls.create).toBe(0);
  });

  test("an editor can create", async () => {
    const editor = harness(TEAMMATE, "member", {
      chatProject: BRAND_PROJECT,
      collaborators: { [TEAMMATE]: "editor" },
    });
    expect((await editor.h.create(brief)).isError).toBeUndefined();
    expect(editor.calls.create).toBe(1);
  });
});
