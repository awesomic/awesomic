import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ValidationError } from "@/shared/index.ts";
import { createTaskStore } from "../../task-db.ts";
import { createTasksHandlers, encodeTaskListCursor, TASK_LIST_PROJECT_PARAM } from "../tasks.ts";

function auth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: "user-1",
    email: "user@example.com",
    name: "User One",
    userRole: "user",
    sessionToken: "session-token",
    teamId: "team-1",
    teamName: "Team One",
    teamRole: "member",
    ...overrides,
  };
}

function createListHarness(rows: unknown[] = []) {
  const calls: unknown[] = [];
  const taskStore = {
    list: async (filter: unknown) => {
      calls.push(filter);
      return rows;
    },
  };
  // The participant summary batch runs whenever the page has tasks; a stub pool
  // returning no rows keeps these filter-focused tests off a live database.
  const pool = { query: async () => ({ rows: [] }) };
  const handlers = createTasksHandlers(taskStore as never, pool as never);
  return { calls, handlers };
}

describe("GET /tasks search", () => {
  test("q narrows the viewer's own scoped list; it never widens it", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request(`http://localhost/tasks?limit=24&q=${encodeURIComponent("  pricing page  ")}`),
      auth(),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        readerId: "user-1",
        limit: 25,
        search: "pricing page",
        teamId: "team-1",
        orCreatedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("q composes with scope=mine instead of replacing it", async () => {
    const { calls, handlers } = createListHarness();

    await handlers.handleListTasks(new Request("http://localhost/tasks?scope=mine&q=logo"), auth());

    expect(calls[0]).toMatchObject({ search: "logo", ownedBy: "user-1", orFollowedBy: "user-1" });
  });

  test("a blank q is no search", async () => {
    const { calls, handlers } = createListHarness();

    await handlers.handleListTasks(new Request("http://localhost/tasks?q=%20%20"), auth());

    expect(calls[0]).not.toHaveProperty("search");
  });

  test("rejects a q shorter than 2 characters after trimming", async () => {
    const { calls, handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?q=%20a%20"), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test("rejects a q longer than 200 characters", async () => {
    const { calls, handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request(`http://localhost/tasks?q=${"a".repeat(201)}`), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test("accepts a q of exactly 200 characters", async () => {
    const { calls, handlers } = createListHarness();

    await handlers.handleListTasks(new Request(`http://localhost/tasks?q=${"a".repeat(200)}`), auth());

    expect(calls[0]).toMatchObject({ search: "a".repeat(200) });
  });
});

describe("GET /tasks list scope", () => {
  test("team users default to team OR own tasks (orphan-safe after personal-team fallback)", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks"), auth());

    expect(response.status).toBe(200);
    expect((await response.clone().json()).preview_backfill_scheduled).toBe(0);
    expect(calls).toEqual([
      {
        readerId: "user-1",
        hideUnfollowedBy: "user-1",
        limit: 201,
        teamId: "team-1",
        orCreatedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("teamless user falls back to own tasks only", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request("http://localhost/tasks"),
      auth({ teamId: null, teamName: null, teamRole: null }),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        createdBy: "user-1",
        limit: 201,
        readerId: "user-1",
        hideUnfollowedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: null, teamRole: null },
      },
    ]);
  });

  test("scope=mine limits team users to tasks they created, were assigned, or follow", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks?scope=mine"), auth());

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        ownedBy: "user-1",
        orFollowedBy: "user-1",
        limit: 201,
        readerId: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("scope=mine with creator=<own id> lists only the chats the caller started", async () => {
    const { calls, handlers } = createListHarness();

    const me = "00000000-0000-4000-8000-000000000001";

    await handlers.handleListTasks(
      new Request(`http://localhost/tasks?scope=mine&creator=${me}`),
      auth({ userId: me }),
    );

    expect(calls).toEqual([
      {
        createdBy: me,
        limit: 201,
        readerId: me,
        viewer: { userId: me, userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("scope=mine ignores another user's creator id instead of reading their chats", async () => {
    const { calls, handlers } = createListHarness();
    const other = "00000000-0000-4000-8000-000000000002";

    await handlers.handleListTasks(new Request(`http://localhost/tasks?scope=mine&creator=${other}`), auth());

    expect(calls[0]).toMatchObject({ ownedBy: "user-1", orFollowedBy: "user-1" });
    expect(calls[0]).not.toHaveProperty("createdBy");
  });

  test("scope=mine preserves status filters", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request("http://localhost/tasks?scope=mine&status=running,completed"),
      auth(),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        status: ["running", "completed"],
        ownedBy: "user-1",
        orFollowedBy: "user-1",
        limit: 201,
        readerId: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("scope=mine never falls back to an unscoped list", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request("http://localhost/tasks?scope=mine"),
      auth({ userId: "", teamId: null }),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        ownedBy: "",
        orFollowedBy: "",
        limit: 201,
        readerId: "",
        viewer: { userId: "", userRole: "user", teamId: null, teamRole: "member" },
      },
    ]);
  });

  test("creator narrows a team member's feed without dropping the team and viewer predicates", async () => {
    const { calls, handlers } = createListHarness();
    const teammate = "00000000-0000-4000-8000-000000000002";

    const response = await handlers.handleListTasks(
      new Request(`http://localhost/tasks?creator=${teammate}&limit=24`),
      auth(),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        readerId: "user-1",
        limit: 25,
        teamId: "team-1",
        orCreatedBy: "user-1",
        createdBy: teammate,
        hideUnfollowedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("rejects a creator filter that is not a user id", async () => {
    const { calls, handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?creator=someone"), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test("an admin's default list is scoped to their team like everyone else's, not the whole database", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request("http://localhost/tasks"),
      auth({ userRole: "admin", teamRole: "owner" }),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        readerId: "user-1",
        hideUnfollowedBy: "user-1",
        limit: 201,
        teamId: "team-1",
        orCreatedBy: "user-1",
        viewer: { userId: "user-1", userRole: "admin", teamId: "team-1", teamRole: "owner" },
      },
    ]);
  });

  test("a teamless admin's default list is their own chats", async () => {
    const { calls, handlers } = createListHarness();

    await handlers.handleListTasks(
      new Request("http://localhost/tasks"),
      auth({ userRole: "admin", teamId: null, teamName: null, teamRole: null }),
    );

    expect(calls).toEqual([
      {
        createdBy: "user-1",
        limit: 201,
        readerId: "user-1",
        hideUnfollowedBy: "user-1",
        viewer: { userId: "user-1", userRole: "admin", teamId: null, teamRole: null },
      },
    ]);
  });

  test("an admin's creator lookup still reaches any author across teams", async () => {
    const { calls, handlers } = createListHarness();
    const anyone = "00000000-0000-4000-8000-000000000009";

    await handlers.handleListTasks(
      new Request(`http://localhost/tasks?creator=${anyone}`),
      auth({ userRole: "admin" }),
    );

    expect(calls).toEqual([{ createdBy: anyone, limit: 201, readerId: "user-1" }]);
  });

  test("an admin's creator lookup rejects a value that is not a user id", async () => {
    const { calls, handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?creator=someone"), auth({ userRole: "admin" })),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test("rejects unknown task list scopes", async () => {
    const { handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?scope=team"), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("limit fetches one extra row and returns next_cursor from the last visible task", async () => {
    const rows = [
      { id: "00000000-0000-0000-0000-000000000003", last_activity_at: new Date("2026-05-31T12:03:00.000Z") },
      { id: "00000000-0000-0000-0000-000000000002", last_activity_at: new Date("2026-05-31T12:02:00.000Z") },
      { id: "00000000-0000-0000-0000-000000000001", last_activity_at: new Date("2026-05-31T12:01:00.000Z") },
    ];
    const { calls, handlers } = createListHarness(rows);

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks?limit=2"), auth());
    const body = await response.json();

    expect(calls).toEqual([
      {
        readerId: "user-1",
        hideUnfollowedBy: "user-1",
        limit: 3,
        teamId: "team-1",
        orCreatedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
    expect(body.tasks.map((task: { id: string }) => task.id)).toEqual([
      "00000000-0000-0000-0000-000000000003",
      "00000000-0000-0000-0000-000000000002",
    ]);
    expect(body.next_cursor).toBe(encodeTaskListCursor(rows[1] as { id: string; last_activity_at: Date }));
  });

  test("defaults old clients to a 200-task page and keeps the lookahead row out of response decorations", async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${(201 - index).toString().padStart(12, "0")}`,
      last_activity_at: new Date(1_800_000_000_000 - index * 1_000),
    }));
    const batchIds: string[][] = [];
    const taskStore = {
      list: async (filter: unknown) => {
        expect(filter).toMatchObject({ limit: 201 });
        return rows;
      },
    };
    const pool = {
      query: async (_sql: string, params?: unknown[]) => {
        if (Array.isArray(params?.[0])) batchIds.push(params[0] as string[]);
        return { rows: [] };
      },
    };
    const handlers = createTasksHandlers(taskStore as never, pool as never);

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks"), auth());
    const body = await response.json();

    expect(body.tasks).toHaveLength(200);
    expect(body.tasks.at(-1)?.id).toBe(rows[199]?.id);
    expect(body.next_cursor).toBe(encodeTaskListCursor(rows[199] as { id: string; last_activity_at: Date }));
    expect(batchIds.length).toBeGreaterThan(0);
    const lookaheadId = rows[200]?.id;
    expect(lookaheadId).toBeDefined();
    expect(batchIds.every((ids) => ids.length === 200 && !ids.includes(lookaheadId as string))).toBe(true);
  });

  test("returns a null cursor when the default page has no lookahead row", async () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000001",
      last_activity_at: new Date("2026-05-31T12:01:00.000Z"),
    };
    const { handlers } = createListHarness([row]);

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks"), auth());

    expect((await response.json()).next_cursor).toBeNull();
  });

  test("projects the authenticated user's follower state without inferring it from task access", async () => {
    const row = {
      id: "00000000-0000-0000-0000-000000000001",
      last_activity_at: new Date("2026-05-31T12:01:00.000Z"),
    };
    const taskStore = { list: async () => [row] };
    const pool = {
      query: async (sql: string) =>
        sql.includes("task_notification_followers") ? { rows: [{ task_id: row.id, following: true }] } : { rows: [] },
    };
    const handlers = createTasksHandlers(taskStore as never, pool as never);
    const response = await handlers.handleListTasks(new Request("http://localhost/tasks"), auth());
    expect((await response.json()).tasks[0].notification_following).toBe(true);
  });

  test("cursor is decoded into the task store filter", async () => {
    const cursor = encodeTaskListCursor({
      id: "00000000-0000-0000-0000-000000000042",
      last_activity_at: new Date("2026-05-31T12:00:00.000Z"),
    });
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request(`http://localhost/tasks?limit=42&cursor=${cursor}`),
      auth(),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        readerId: "user-1",
        hideUnfollowedBy: "user-1",
        limit: 43,
        cursor: {
          id: "00000000-0000-0000-0000-000000000042",
          lastActivityAt: new Date("2026-05-31T12:00:00.000Z"),
        },
        teamId: "team-1",
        orCreatedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
      },
    ]);
  });

  test("rejects malformed pagination params", async () => {
    const { handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?limit=0"), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?cursor=not-a-cursor"), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("GET /tasks preview backfill count", () => {
  // The UI refetches the whole list once after any response reporting scheduled
  // preview work, so this count decides whether a boot downloads the list twice.
  function chatRow(id: string, preview: Record<string, unknown>) {
    const capturedAt = new Date(Date.now() - 60 * 60 * 1000);
    return {
      id,
      agent_session: { id: `${id}-session` },
      preview_captured_at: capturedAt,
      preview_checked_at: capturedAt,
      preview_status: "ready",
      preview_source: "screenshot",
      preview_source_content_hash: "hash",
      last_activity_at: new Date(capturedAt.getTime() - 1000),
      ...preview,
    };
  }

  test("a page of current previews reports no scheduled work", async () => {
    const { handlers } = createListHarness([chatRow("chat-1", {}), chatRow("chat-2", {})]);

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks?limit=24"), auth());
    const body = await response.json();

    expect(body.preview_backfill_scheduled).toBe(0);
    // The check time is server bookkeeping, not list payload.
    expect(body.tasks[0]).not.toHaveProperty("preview_checked_at");
    expect(body.tasks[0].preview_status).toBe("ready");
  });

  test("counts only the chats whose preview is missing or behind their activity", async () => {
    const { handlers } = createListHarness([
      chatRow("chat-current", {}),
      chatRow("chat-missing", { preview_status: null, preview_captured_at: null, preview_checked_at: null }),
      chatRow("chat-moved", { last_activity_at: new Date() }),
    ]);

    const response = await handlers.handleListTasks(new Request("http://localhost/tasks?limit=24"), auth());

    expect((await response.json()).preview_backfill_scheduled).toBe(2);
  });
});

describe("GET /tasks unfollowed chats", () => {
  test("Recents hides chats the caller unfollowed; search, a project's list and scope=mine still find them", async () => {
    for (const query of ["", "?creator=00000000-0000-4000-8000-000000000002"]) {
      const recents = createListHarness();
      await recents.handlers.handleListTasks(new Request(`http://localhost/tasks${query}`), auth());
      expect(recents.calls[0]).toMatchObject({ hideUnfollowedBy: "user-1" });
    }

    for (const query of [
      "?q=pricing",
      `?${TASK_LIST_PROJECT_PARAM}=00000000-0000-4000-8000-0000000000aa`,
      "?scope=mine",
    ]) {
      const { calls, handlers } = createListHarness();
      await handlers.handleListTasks(new Request(`http://localhost/tasks${query}`), auth());
      expect(calls[0]).not.toHaveProperty("hideUnfollowedBy");
    }
  });

  test("the store drops rows the caller explicitly unfollowed, and only when asked", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    };
    const store = createTaskStore(pool as never);
    const userId = "00000000-0000-4000-8000-0000000000bb";

    await store.list({ teamId: "team-1", hideUnfollowedBy: userId });
    const hidden = calls.find((call) => call.sql.includes("task_notification_followers unfollowed"));
    expect(hidden?.sql).toContain("unfollowed.following = FALSE");
    expect(hidden?.params).toContain(userId);

    calls.length = 0;
    await store.list({ teamId: "team-1" });
    expect(calls.some((call) => call.sql.includes("task_notification_followers unfollowed"))).toBe(false);
  });
});

describe("GET /tasks one project's chats", () => {
  const project = "00000000-0000-4000-8000-0000000000aa";
  const teamView = {
    readerId: "user-1",
    limit: 201,
    teamId: "team-1",
    orCreatedBy: "user-1",
    viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
  };

  test("the project key is the wire contract the UI mirrors", () => {
    expect(TASK_LIST_PROJECT_PARAM).toBe("project");
  });

  test("a missing, empty or misspelled project key never widens past the caller's own team view", async () => {
    for (const query of ["", `?${TASK_LIST_PROJECT_PARAM}=`, `?projects=${project}`, `?projectId=${project}`]) {
      const { calls, handlers } = createListHarness();

      await handlers.handleListTasks(new Request(`http://localhost/tasks${query}`), auth());

      expect(calls).toEqual([{ ...teamView, hideUnfollowedBy: "user-1" }]);
    }
  });

  test("an admin's misspelled project key still gets the team-scoped default, not every chat", async () => {
    const { calls, handlers } = createListHarness();

    await handlers.handleListTasks(
      new Request(`http://localhost/tasks?projects=${project}`),
      auth({ userRole: "admin", teamRole: "owner" }),
    );

    expect(calls).toEqual([
      {
        ...teamView,
        hideUnfollowedBy: "user-1",
        viewer: { userId: "user-1", userRole: "admin", teamId: "team-1", teamRole: "owner" },
      },
    ]);
  });

  test("project narrows a member's team view without dropping the team and viewer predicates", async () => {
    const { calls, handlers } = createListHarness();

    const response = await handlers.handleListTasks(
      new Request(`http://localhost/tasks?project=${project}&limit=200`),
      auth(),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        readerId: "user-1",
        limit: 201,
        teamId: "team-1",
        orCreatedBy: "user-1",
        viewer: { userId: "user-1", userRole: "user", teamId: "team-1", teamRole: "member" },
        projectId: project,
      },
    ]);
  });

  test("project narrows a teamless user's own chats", async () => {
    const { calls, handlers } = createListHarness();

    await handlers.handleListTasks(
      new Request(`http://localhost/tasks?project=${project}`),
      auth({ teamId: null, teamName: null, teamRole: null }),
    );

    expect(calls).toEqual([
      {
        createdBy: "user-1",
        limit: 201,
        readerId: "user-1",
        projectId: project,
        viewer: { userId: "user-1", userRole: "user", teamId: null, teamRole: null },
      },
    ]);
  });

  test("rejects a project that is not an id", async () => {
    const { calls, handlers } = createListHarness();

    await expect(
      handlers.handleListTasks(new Request("http://localhost/tasks?project=inbox"), auth()),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });
});

describe("task store: a user's own tasks include the ones assigned to them", () => {
  const userId = "00000000-0000-4000-8000-0000000000bb";

  function recordingStore(rows: Record<string, unknown>[] = []) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows, rowCount: rows.length };
      },
    };
    return { calls, store: createTaskStore(pool as never) };
  }

  test("ownedBy reads the creator and the assignee as two keyset branches, never one cross-column OR", async () => {
    const { calls, store } = recordingStore();
    await store.list({ ownedBy: userId, limit: 21 });
    const sql = calls[0]?.sql ?? "";
    const param = calls[0]?.params.indexOf(userId) ?? -1;
    expect(param).toBeGreaterThanOrEqual(0);
    expect(sql).toContain(`AND t.created_by = $${param + 1}`);
    expect(sql).toContain(`AND t.assigned_to = $${param + 1}`);
    expect(sql).toContain("UNION");
    expect(sql).not.toContain("t.created_by = $1 OR");
    // Like every own-chats feed, an archived project's chats stay out.
    expect(sql).toContain("active_project.status = 'active'");
  });

  test("assignment narrows to assigned tasks or to the rest", async () => {
    const { calls, store } = recordingStore();
    await store.list({ ownedBy: userId, assignment: "assigned" });
    expect(calls[0]?.sql).toContain("t.assigned_to IS NOT NULL");
    await store.list({ teamId: "team-1", assignment: "unassigned" });
    expect(calls[1]?.sql).toContain("t.assigned_to IS NULL");
  });

  test("an assigned row carries assigned_to and who assigned it; an agent chat carries neither", async () => {
    const base = {
      id: "00000000-0000-4000-8000-0000000000c1",
      title: "Logo",
      status: "review",
      created_at: new Date(0),
      updated_at: new Date(0),
      last_activity_at: new Date(0),
      created_by: userId,
      creator_name: "Olivia",
      creator_avatar_url: "https://x.test/o.png",
    };
    const { store } = recordingStore([
      { ...base, assigned_to: "00000000-0000-4000-8000-0000000000dd", assignee_id: null },
      { ...base, id: "00000000-0000-4000-8000-0000000000c2", assigned_to: null },
    ]);
    const [assigned, plain] = await store.list({ ownedBy: userId });
    expect(assigned?.assigned_to).toBe("00000000-0000-4000-8000-0000000000dd");
    // The assignee left the team: no assignee, but the task still reads as assigned.
    expect(assigned?.assignee).toBeNull();
    expect(assigned?.created_by_user).toEqual({ id: userId, name: "Olivia", avatar_url: "https://x.test/o.png" });
    expect(plain?.assigned_to).toBeNull();
    expect(plain?.created_by_user).toBeNull();
  });

  test("GET /tasks/:id's row carries the assignee with their title and who assigned it", async () => {
    const calls: Array<{ sql: string }> = [];
    const row = {
      id: "00000000-0000-4000-8000-0000000000c1",
      title: "Logo",
      status: "review",
      created_by: userId,
      creator_name: "Olivia",
      creator_avatar_url: null,
      assigned_to: "00000000-0000-4000-8000-0000000000dd",
      assignee_id: "00000000-0000-4000-8000-0000000000dd",
      assignee_name: "Dana",
      assignee_avatar_url: null,
      assignee_job_title: "Brand designer",
    };
    const pool = {
      query: async (sql: string) => {
        calls.push({ sql });
        return { rows: sql.includes("FROM runs") ? [] : [row] };
      },
    };
    const task = await createTaskStore(pool as never).getById(row.id);
    expect(task).toMatchObject({
      assigned_to: row.assigned_to,
      assignee: { id: row.assignee_id, name: "Dana", avatar_url: null, job_title: "Brand designer" },
      created_by_user: { id: userId, name: "Olivia", avatar_url: null },
    });
    expect(task).not.toHaveProperty("assignee_job_title");
    // A departed assignee is no longer on the task's team, so the join drops them.
    expect(calls[0]?.sql).toContain("LEFT JOIN users assignee");
    expect(calls[0]?.sql).toContain("team_member.user_id = tasks.assigned_to");
  });
});

describe("GET /tasks explicit work-item Tasks view", () => {
  test("flag off delegates exactly to the legacy chat store", async () => {
    const { calls, handlers } = createListHarness();
    await handlers.handleListTasks(
      new Request("http://localhost/tasks?view=tasks&project=00000000-0000-4000-8000-000000000001"),
      auth(),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ projectId: "00000000-0000-4000-8000-000000000001", readerId: "user-1" });
  });
  test("flag on Tasks reads work items; default and explicit Chats stay on legacy SQL", async () => {
    const queries: string[] = [];
    let legacyCalls = 0;
    const handlers = createTasksHandlers(
      {
        list: async () => {
          legacyCalls++;
          return [];
        },
      } as never,
      {
        query: async (sql: string) => {
          queries.push(sql);
          return { rows: sql.includes("AS feature_flags") ? [{ feature_flags: { chat_v1: true } }] : [] };
        },
      } as never,
    );
    await handlers.handleListTasks(
      new Request("http://localhost/tasks?view=tasks&limit=24&project=00000000-0000-4000-8000-000000000001"),
      auth(),
    );
    expect(legacyCalls).toBe(0);
    expect(queries).toHaveLength(2);
    expect(queries[1]).toContain("FROM work_items wi");
    expect(queries[1]).toContain("wi.project_id=$3");
    await handlers.handleListTasks(new Request("http://localhost/tasks?view=chats"), auth());
    await handlers.handleListTasks(new Request("http://localhost/tasks?q=search"), auth());
    expect(legacyCalls).toBe(2);
    expect(queries).toHaveLength(2);
  });
});
