import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  attentionOnlyAgentMessagePredicateSql,
  readableAgentMessagePredicateSql,
  readableTaskMessagePredicateSql,
} from "@/lib/readable-chat-message.ts";
import { ValidationError } from "@/shared/index.ts";
import {
  createSidebarNavigationRoutes,
  parseSidebarNavigationRequest,
  replaceWithActiveCandidate,
  SIDEBAR_CHAT_LIMIT,
  SIDEBAR_EXPANDED_PROJECT_LIMIT,
  SIDEBAR_PROJECT_LIMIT,
  SIDEBAR_SEARCH_LIMIT,
} from "../sidebar-navigation.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "55555555-5555-4555-8555-555555555555";
const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const TASK_ID = "44444444-4444-4444-8444-444444444444";

const idFor = (position: number) => `${String(position).padStart(8, "0")}-0000-4000-8000-000000000001`;

const projectRow = (position: number) => ({
  id: idFor(position),
  name: `Project ${position}`,
  is_favorite: false,
  activity_at: new Date(Date.UTC(2026, 6, 27, 0, 0, 0) - position * 1_000),
  has_running_activity: false,
});

const chatRow = (position: number) => ({
  id: idFor(position),
  project_id: PROJECT_ID,
  title: `Chat ${position}`,
  status: "completed",
  activity_at: new Date(Date.UTC(2026, 6, 27, 0, 0, 0) - position * 1_000),
  content_at: new Date(Date.UTC(2026, 6, 27, 0, 0, 0) - position * 1_000),
  provider: "codex",
  session_status: "completed",
  row_number: position,
});

const ctx: AuthContext = {
  userId: USER_ID,
  email: "nav@test.local",
  name: "Nav",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "member",
};

describe("sidebar navigation boundary", () => {
  test("pins all response bounds and deduplicates expanded project ids", () => {
    expect({
      projects: SIDEBAR_PROJECT_LIMIT,
      expanded: SIDEBAR_EXPANDED_PROJECT_LIMIT,
      chats: SIDEBAR_CHAT_LIMIT,
      search: SIDEBAR_SEARCH_LIMIT,
    }).toEqual({ projects: 10, expanded: 5, chats: 20, search: 20 });

    const parsed = parseSidebarNavigationRequest(
      new Request(
        `http://x/sidebar-navigation?expanded_project_ids=${PROJECT_ID},${PROJECT_ID}&active_project_id=${PROJECT_ID}&active_task_id=${TASK_ID}`,
      ),
    );
    expect(parsed.expandedProjectIds).toEqual([PROJECT_ID]);
    expect(parsed.activeProjectId).toBe(PROJECT_ID);
    expect(parsed.activeTaskId).toBe(TASK_ID);
  });

  test("rejects malformed UUIDs and more than five expanded ids", () => {
    expect(() => parseSidebarNavigationRequest(new Request("http://x/sidebar-navigation?active_task_id=nope"))).toThrow(
      ValidationError,
    );
    expect(() => parseSidebarNavigationRequest(new Request("http://x/sidebar-navigation?unexpected=true"))).toThrow(
      ValidationError,
    );
    const ids = Array.from(
      { length: SIDEBAR_EXPANDED_PROJECT_LIMIT + 1 },
      (_, index) => `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`,
    );
    expect(() =>
      parseSidebarNavigationRequest(new Request(`http://x/sidebar-navigation?expanded_project_ids=${ids.join(",")}`)),
    ).toThrow(ValidationError);
    const openCursor = Buffer.from(
      JSON.stringify({
        a: "2026-07-27T00:00:00.000Z",
        f: 0,
        i: PROJECT_ID,
        x: null,
        unexpected: true,
      }),
    ).toString("base64url");
    expect(() =>
      parseSidebarNavigationRequest(new Request(`http://x/sidebar-navigation?cursor=${openCursor}`)),
    ).toThrow(ValidationError);
  });
});

describe("active replacement", () => {
  test("anchors the cursor to the last retained ordinary row so the displaced row pages later", () => {
    const ordinary = Array.from({ length: 11 }, (_, index) => ({ id: `row-${index + 1}` }));
    const result = replaceWithActiveCandidate(ordinary, { id: "active" }, 10);

    expect(result.items).toHaveLength(10);
    expect(result.items.at(-1)?.id).toBe("active");
    expect(result.cursorAnchor?.id).toBe("row-9");
    expect(result.hasMore).toBe(true);
  });

  test("does not duplicate an active row already in the bounded ordinary page", () => {
    const ordinary = Array.from({ length: 11 }, (_, index) => ({ id: `row-${index + 1}` }));
    const result = replaceWithActiveCandidate(ordinary, { id: "row-3" }, 10);
    expect(result.items.map((row) => row.id)).toEqual(ordinary.slice(0, 10).map((row) => row.id));
    expect(result.cursorAnchor?.id).toBe("row-10");
  });

  test("keeps position 100 active inclusion bounded and exposes the displaced row from the retained cursor", () => {
    const ordinary = Array.from({ length: 101 }, (_, index) => ({ id: `row-${index + 1}` }));
    const active = ordinary[99];
    expect(active).toBeDefined();
    if (!active) throw new Error("active fixture missing");
    const result = replaceWithActiveCandidate(ordinary, active, 20);
    expect(result.items).toHaveLength(20);
    expect(result.items.at(-1)?.id).toBe("row-100");
    expect(result.cursorAnchor?.id).toBe("row-19");
  });
});

describe("sidebar navigation query", () => {
  test("filters personal and current-view authorization before ordering and limiting, then batches chats", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const rows = [
      [
        {
          id: PROJECT_ID,
          name: "Mine",
          is_favorite: false,
          activity_at: new Date("2026-07-27T00:00:00Z"),
          has_running_activity: false,
        },
      ],
      [
        {
          id: TASK_ID,
          project_id: PROJECT_ID,
          title: "Chat",
          status: "running",
          activity_at: new Date("2026-07-27T00:00:00Z"),
          content_at: new Date("2026-07-27T00:00:00Z"),
          provider: "codex",
          session_status: "running",
          row_number: 1,
        },
      ],
    ];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: rows.shift() ?? [] };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const response = await routes.list(
      new Request(`http://x/sidebar-navigation?expanded_project_ids=${PROJECT_ID}`),
      ctx,
    );
    const body = await response.json();

    expect(body.projects).toHaveLength(1);
    expect(body.projects[0].chats).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.sql).toContain("authorized_personal_projects");
    const projectSql = calls[0]?.sql ?? "";
    expect(projectSql.indexOf("personal_authorized_project_ids AS")).toBeLessThan(
      projectSql.indexOf("authorized_personal_projects AS"),
    );
    expect(projectSql.indexOf("authorized_personal_projects AS")).toBeLessThan(
      projectSql.indexOf("LEFT JOIN project_favorites"),
    );
    expect(projectSql.indexOf("authorized_personal_projects AS")).toBeLessThan(
      projectSql.indexOf("personal_activity ON true"),
    );
    expect(projectSql.indexOf("authorized_personal_projects")).toBeLessThan(projectSql.indexOf("LIMIT"));
    expect(projectSql).toContain("p.created_by = $1");
    expect(projectSql).toContain("personal_collaborator.user_id = $1");
    expect(projectSql).toContain("current_collaborator.user_id = $1");
    expect(projectSql).toContain("personal_task.created_by = $1");
    expect(projectSql).toContain("personal_activity");
    expect(projectSql).toContain("SELECT MAX(");
    expect(projectSql).toContain("COALESCE(personal_activity.activity_at, authorized_project.updated_at)");
    expect(projectSql).toContain("ORDER BY favorite_rank DESC, activity_at DESC, id DESC");
    expect(projectSql).toContain("$2::text = 'admin'");
    expect(projectSql).toContain("$4::text IN ('owner', 'admin')");
    expect(projectSql).toContain("p.visibility = 'team'");
    expect(projectSql).toContain("p.team_id <> $3::uuid");
    expect(projectSql).toContain("creator_task.created_by = $1");
    expect(projectSql).toContain("FROM runs legacy_run");
    expect(projectSql).toContain("busy_task.created_by = $1");
    expect(calls[1]?.sql).toContain("ANY");
    // Each expanded project reads only its own newest page, never every chat of the projects at once.
    expect(calls[1]?.sql).toContain("CROSS JOIN LATERAL");
    expect(calls[1]?.sql).toContain("WHERE t.project_id = app.id");
    expect(calls[1]?.sql).not.toContain("PARTITION BY");
    expect(calls[1]?.sql).toContain("LEFT JOIN LATERAL");
    expect(calls[1]?.sql).toContain("LIMIT 1");
    expect(calls[1]?.sql).toContain("t.created_by = $1");
    // An assigned task belongs to its assignee as much as to its creator: every "own chat" leg says so.
    expect(projectSql).toContain("(personal_task.created_by = $1 OR personal_task.assigned_to = $1)");
    expect(projectSql).toContain("(busy_task.created_by = $1 OR busy_task.assigned_to = $1)");
    expect(calls[1]?.sql).toContain("(t.created_by = $1 OR t.assigned_to = $1)");
    expect(calls[1]?.sql).toContain("LEFT JOIN users assignee_user");
    expect(calls[1]?.params).toContainEqual([PROJECT_ID]);
    // Participants are resolved in one batched query over the visible chat ids.
    expect(calls[2]?.sql).toContain("agent_task_comments");
    expect(calls[2]?.sql).toContain("content->'author'->>'id'");
    expect(calls[2]?.params).toEqual([[TASK_ID], ctx.userId]);
    expect(Object.keys(body.projects[0]).sort()).toEqual(
      [
        "activity_at",
        "can_rename",
        "client_name",
        "chats",
        "chats_has_more",
        "chats_next_cursor",
        "has_running_activity",
        "id",
        "is_favorite",
        "name",
      ].sort(),
    );
    expect(Object.keys(body.projects[0].chats[0]).sort()).toEqual(
      [
        "activity_at",
        "assignee",
        "content_at",
        "created_by_user",
        "id",
        "participants",
        "project_id",
        "provider",
        "session_status",
        "status",
        "title",
      ].sort(),
    );
  });

  test("caps projects at ten, returns a stable opaque cursor, and decodes it on the next request", async () => {
    const projectRows = Array.from({ length: 11 }, (_, index) => ({
      id: `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`,
      name: `Project ${index + 1}`,
      is_favorite: index < 2,
      activity_at: new Date(Date.UTC(2026, 6, 27, 0, 0, 11 - index)),
      has_running_activity: false,
    }));
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: calls.length === 1 ? projectRows : [] };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const first = await (await routes.list(new Request("http://x/sidebar-navigation"), ctx)).json();
    expect(first.projects).toHaveLength(10);
    expect(first.has_more).toBe(true);
    expect(typeof first.next_cursor).toBe("string");

    await routes.list(new Request(`http://x/sidebar-navigation?cursor=${first.next_cursor}`), ctx);
    expect(calls[1]?.sql).toContain("favorite_rank < $5");
    expect(calls[1]?.params[4]).toBe(0);
    expect(calls[1]?.params[5]).toBeInstanceOf(Date);
    expect(calls[1]?.params[6]).toBe(projectRows[9]?.id);
    expect(calls[1]?.params[7]).toBeNull();
  });

  for (const activePosition of [21, 100]) {
    test(`carries an injected position-${activePosition} project exclusion across pages`, async () => {
      const active = projectRow(activePosition);
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const pool = {
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          if (sql.includes("WHERE id = COALESCE(")) return { rows: [active] };
          if (params.length === 5) {
            return {
              rows: Array.from({ length: SIDEBAR_PROJECT_LIMIT + 1 }, (_, index) => projectRow(index + 1)),
            };
          }
          const cursorPosition = Number(String(params[6]).slice(0, 8));
          const rows = Array.from({ length: activePosition + SIDEBAR_PROJECT_LIMIT - cursorPosition }, (_, index) =>
            projectRow(cursorPosition + index + 1),
          )
            .filter((row) => row.id !== active.id)
            .slice(0, SIDEBAR_PROJECT_LIMIT + 1);
          return { rows };
        },
      };
      const routes = createSidebarNavigationRoutes(pool as never);
      const first = await (
        await routes.list(new Request(`http://x/sidebar-navigation?active_project_id=${active.id}`), ctx)
      ).json();
      const projects = [...first.projects];
      let cursor = first.next_cursor as string | null;
      while (cursor) {
        const page = await (await routes.list(new Request(`http://x/sidebar-navigation?cursor=${cursor}`), ctx)).json();
        projects.push(...page.projects);
        cursor = page.next_cursor;
      }

      const ids = projects.map((project: { id: string }) => project.id);
      expect(ids.filter((id: string) => id === active.id)).toHaveLength(1);
      expect(ids.filter((id: string) => id === idFor(SIDEBAR_PROJECT_LIMIT))).toHaveLength(1);
      expect(first.projects.at(-1)?.id).toBe(active.id);
      for (const call of calls.filter((candidate) => candidate.params.length === 9)) {
        expect(call.sql).toContain("id <> $8::uuid");
        expect(call.params[7]).toBe(active.id);
      }
    });
  }

  for (const activePosition of [21, 100]) {
    test(`carries an injected position-${activePosition} chat exclusion across pages`, async () => {
      const active = chatRow(activePosition);
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const pool = {
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          if (sql.includes("WHERE t.id = $5::uuid")) return { rows: [active] };
          if (params.length === 6) {
            return {
              rows: Array.from({ length: SIDEBAR_CHAT_LIMIT + 1 }, (_, index) => chatRow(index + 1)),
            };
          }
          const cursorPosition = Number(String(params[6]).slice(0, 8));
          const rows = Array.from({ length: activePosition + SIDEBAR_CHAT_LIMIT - cursorPosition }, (_, index) =>
            chatRow(cursorPosition + index + 1),
          )
            .filter((row) => row.id !== active.id)
            .slice(0, SIDEBAR_CHAT_LIMIT + 1);
          return { rows };
        },
      };
      const routes = createSidebarNavigationRoutes(pool as never);
      const first = await (
        await routes.listProjectChats(
          new Request(`http://x/sidebar-navigation/projects/${PROJECT_ID}/chats?active_task_id=${active.id}`),
          ctx,
        )
      ).json();
      const chats = [...first.chats];
      let cursor = first.next_cursor as string | null;
      while (cursor) {
        const page = await (
          await routes.listProjectChats(
            new Request(`http://x/sidebar-navigation/projects/${PROJECT_ID}/chats?cursor=${cursor}`),
            ctx,
          )
        ).json();
        chats.push(...page.chats);
        cursor = page.next_cursor;
      }

      const ids = chats.map((chat: { id: string }) => chat.id);
      expect(ids.filter((id: string) => id === active.id)).toHaveLength(1);
      expect(ids.filter((id: string) => id === idFor(SIDEBAR_CHAT_LIMIT))).toHaveLength(1);
      expect(first.chats.at(-1)?.id).toBe(active.id);
      for (const call of calls.filter((candidate) => candidate.params.length === 9)) {
        expect(call.sql).toContain("t.id <> $8::uuid");
        expect(call.params[7]).toBe(active.id);
      }
    });
  }

  test("keeps one batched chat query when the expanded set grows from one to five", async () => {
    const run = async (projectIds: string[]) => {
      let count = 0;
      const pool = {
        query: async () => {
          count += 1;
          return {
            rows:
              count === 1
                ? projectIds.map((id) => ({
                    id,
                    name: id,
                    is_favorite: false,
                    activity_at: new Date(),
                    has_running_activity: false,
                  }))
                : [],
          };
        },
      };
      const routes = createSidebarNavigationRoutes(pool as never);
      await routes.list(new Request(`http://x/sidebar-navigation?expanded_project_ids=${projectIds.join(",")}`), ctx);
      return count;
    };
    const ids = Array.from(
      { length: 5 },
      (_, index) => `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`,
    );
    expect(await run(ids.slice(0, 1))).toBe(2);
    expect(await run(ids)).toBe(2);
  });

  test("explicit viewer access overrides team default edit in the rename projection", async () => {
    let projectSql = "";
    const pool = {
      query: async (sql: string) => {
        if (!sql.includes("ranked_chats AS")) projectSql = sql;
        return { rows: [] };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    await routes.list(new Request("http://x/sidebar-navigation"), ctx);

    expect(projectSql).toContain("AND p.default_access = 'edit'");
    expect(projectSql).toContain("FROM project_collaborators explicit_collaborator");
    expect(projectSql).toContain("explicit_collaborator.project_id = p.id");
    expect(projectSql).toContain("explicit_collaborator.user_id = $1");
  });

  test("identifies the authorized active project without expanding an explicitly collapsed row", async () => {
    const expandedIds = Array.from(
      { length: 5 },
      (_, index) => `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`,
    );
    const activeProjectId = "99999999-0000-4000-8000-000000000001";
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("WHERE id = COALESCE(")) {
          return {
            rows: [
              {
                id: activeProjectId,
                name: "Active",
                is_favorite: false,
                can_rename: true,
                activity_at: new Date(),
                has_running_activity: false,
              },
            ],
          };
        }
        if (sql.includes("ranked_chats AS")) return { rows: [] };
        return {
          rows: expandedIds.map((id) => ({
            id,
            name: id,
            is_favorite: false,
            activity_at: new Date(),
            has_running_activity: false,
          })),
        };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const body = await (
      await routes.list(
        new Request(
          `http://x/sidebar-navigation?expanded_project_ids=${expandedIds.join(",")}&active_project_id=${activeProjectId}`,
        ),
        ctx,
      )
    ).json();

    const chatCall = calls.find((call) => call.sql.includes("ranked_chats AS"));
    expect(chatCall?.params[4]).toEqual(expandedIds);
    expect(body.active_project_id).toBe(activeProjectId);
    expect(body.projects.find((project: { id: string }) => project.id === activeProjectId)?.can_rename).toBe(true);
  });

  test("search applies the authorized personal set before matching, ordering, cursor, and the twenty-row cap", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const rows = Array.from({ length: 21 }, (_, index) => ({
      kind: index % 2 === 0 ? "project" : "chat",
      id: `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`,
      project_id: PROJECT_ID,
      label: `Match ${index + 1}`,
      activity_at: new Date(Date.UTC(2026, 6, 27, 0, 0, 21 - index)),
      content_at: new Date(Date.UTC(2026, 6, 27, 0, 0, 21 - index)),
    }));
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const body = await (await routes.search(new Request("http://x/sidebar-navigation/search?q=match"), ctx)).json();
    expect(body.matches).toHaveLength(20);
    expect(body.has_more).toBe(true);
    expect(typeof body.next_cursor).toBe("string");
    const sql = calls[0]?.sql ?? "";
    expect(sql.indexOf("authorized_personal_projects")).toBeLessThan(sql.indexOf("matches AS"));
    expect(sql.indexOf("matches AS")).toBeLessThan(sql.indexOf("ORDER BY activity_at"));
    expect(sql.indexOf("ORDER BY activity_at")).toBeLessThan(sql.lastIndexOf("LIMIT"));
    expect(sql).toContain("(t.created_by = $1 OR t.assigned_to = $1)");
    expect(sql).toContain("LEFT JOIN LATERAL");
    // Chat matches are read per project and capped at the page there too.
    expect(sql).toContain("CROSS JOIN LATERAL");
    expect(sql).toContain("WHERE t.project_id = app.id");
    expect(sql).not.toContain("'chat'::text, t.id) <");
    expect(calls[0]?.params.at(-1)).toBe(SIDEBAR_SEARCH_LIMIT + 1);

    // The next page applies the cursor inside each project's read too, before its cap.
    await routes.search(
      new Request(`http://x/sidebar-navigation/search?q=match&cursor=${encodeURIComponent(body.next_cursor)}`),
      ctx,
    );
    const nextSql = calls[1]?.sql ?? "";
    expect(nextSql).toContain("AND (t.last_activity_at, 'chat'::text, t.id) < ($6::timestamptz, $7::text, $8::uuid)");
    expect(nextSql).toContain("WHERE (activity_at, kind, id) < ($6::timestamptz, $7::text, $8::uuid)");
    expect(nextSql).toContain("LIMIT $9");
    expect(calls[1]?.params.at(-1)).toBe(SIDEBAR_SEARCH_LIMIT + 1);
  });

  test("active candidates stay behind the authorized-personal and creator/project predicates", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const rows = [
      [
        {
          id: PROJECT_ID,
          name: "Visible",
          is_favorite: false,
          activity_at: new Date("2026-07-27T00:00:00Z"),
          has_running_activity: false,
        },
      ],
      [],
      [],
      [],
    ];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: rows.shift() ?? [] };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const body = await (
      await routes.list(
        new Request(
          `http://x/sidebar-navigation?expanded_project_ids=${PROJECT_ID}&active_project_id=${OTHER_USER_ID}&active_task_id=${TASK_ID}`,
        ),
        ctx,
      )
    ).json();

    expect(body.projects.map((project: { id: string }) => project.id)).toEqual([PROJECT_ID]);
    expect(body.projects[0].chats).toEqual([]);
    const activeProjectSql = calls[1]?.sql ?? "";
    expect(activeProjectSql).toContain("authorized_personal_projects");
    expect(activeProjectSql).toContain("WHERE id = COALESCE(");
    expect(activeProjectSql).toContain("active_task.created_by = $1");
    expect(calls[1]?.params).toEqual([USER_ID, "user", TEAM_ID, "member", OTHER_USER_ID, TASK_ID]);
    const activeTaskSql = calls[3]?.sql ?? "";
    expect(activeTaskSql).toContain("JOIN authorized_personal_projects");
    expect(activeTaskSql).toContain("t.id = $5::uuid");
    expect(activeTaskSql).toContain("t.created_by = $1");
    expect(activeTaskSql).toContain("t.project_id = ANY($6::uuid[])");
    expect(calls[3]?.params).toEqual([USER_ID, "user", TEAM_ID, "member", TASK_ID, [PROJECT_ID]]);
  });

  test("derives the active personal project from a direct task route without loading collapsed chats", async () => {
    const activeProject = {
      id: PROJECT_ID,
      name: "Active task project",
      is_favorite: false,
      activity_at: new Date("2026-07-27T00:00:00Z"),
      content_at: new Date("2026-07-27T00:00:00Z"),
      has_running_activity: true,
    };
    const activeChat = {
      id: TASK_ID,
      project_id: PROJECT_ID,
      title: "Direct-route chat",
      status: "running",
      activity_at: new Date("2026-07-27T00:01:00Z"),
      content_at: new Date("2026-07-27T00:01:00Z"),
      provider: "codex",
      session_status: "running",
    };
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("active_task.project_id")) return { rows: [activeProject] };
        if (sql.includes("WHERE t.id = $5::uuid")) return { rows: [activeChat] };
        return { rows: [] };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const body = await (
      await routes.list(new Request(`http://x/sidebar-navigation?active_task_id=${TASK_ID}`), ctx)
    ).json();

    expect(body.projects).toHaveLength(1);
    expect(body.projects[0].id).toBe(PROJECT_ID);
    expect(body.projects[0].chats).toBeUndefined();
    expect(body.active_project_id).toBe(PROJECT_ID);
    expect(calls.some((call) => call.sql.includes("WHERE t.id = $5::uuid"))).toBe(false);
    const activeProjectCall = calls.find((call) => call.sql.includes("active_task.project_id"));
    expect(activeProjectCall?.sql).toContain("active_task.created_by = $1");
    expect(activeProjectCall?.params).toEqual([USER_ID, "user", TEAM_ID, "member", null, TASK_ID]);
  });
});

describe("the instant the unread marker compares", () => {
  /**
   * `activity_at` is when the chat was last touched and stays the ordering and
   * cursor key. The unread marker needs the other question — when the chat last
   * held a line nobody has read — or a status write, a preview capture or a
   * rename lights the dot over a transcript that has not changed. Both message
   * stores have to count: the v2 transcript on the session row, and the
   * legacy/human one in `task_messages`.
   */
  test("every query that renders a chat row publishes it, from both message stores", async () => {
    const calls: string[] = [];
    const chat = {
      id: TASK_ID,
      project_id: PROJECT_ID,
      title: "Chat",
      status: "completed",
      activity_at: new Date("2026-07-27T18:00:00Z"),
      content_at: new Date("2026-07-27T09:00:00Z"),
      provider: "codex",
      session_status: "idle",
      row_number: 1,
    };
    const pool = {
      query: async (sql: string) => {
        calls.push(sql);
        // Each stage must return a row or the next one never runs, and an
        // unexercised query cannot be checked.
        if (sql.includes("WHERE t.id = $5::uuid")) return { rows: [chat] };
        if (sql.includes("ranked_chats")) return { rows: [chat] };
        if (sql.includes("authorized_personal_projects")) {
          return {
            rows: [
              {
                id: PROJECT_ID,
                name: "Mine",
                is_favorite: false,
                can_rename: true,
                activity_at: new Date("2026-07-27T18:00:00Z"),
                has_running_activity: false,
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    const routes = createSidebarNavigationRoutes(pool as never);
    const body = await (
      await routes.list(
        new Request(
          `http://x/sidebar-navigation?expanded_project_ids=${PROJECT_ID}&active_task_id=${TASK_ID}&active_project_id=${PROJECT_ID}`,
        ),
        ctx,
      )
    ).json();

    // The row carries both instants, and they are allowed to disagree: this
    // chat was touched at 18:00 and last spoke at 09:00.
    expect(body.projects[0].chats[0].activity_at).toBe("2026-07-27T18:00:00.000Z");
    expect(body.projects[0].chats[0].content_at).toBe("2026-07-27T09:00:00.000Z");

    // Counting the queries that DO carry the instant cannot notice one that does
    // not: a later chat row added on its own query would leave this at two and
    // ship a rail whose dot silently falls back to the touch. So the set is
    // pinned from the other side — every query that selects a chat row, which is
    // what `session_status` marks, has to be one of them.
    const chatRowQueries = calls.filter((sql) => sql.includes("s.status AS session_status"));
    const chatQueries = calls.filter((sql) => sql.includes("AS content_at"));
    expect(chatQueries).toHaveLength(2); // the rail's chat page, and the active chat
    expect(chatRowQueries).toEqual(chatQueries);
    for (const sql of chatQueries) {
      // The v2 side reads every live session, not the one the row picked for its
      // provider and status. That session is chosen by recency, so a fresh empty
      // session would win on its own `updated_at`, report no message, and hide
      // an unread reply still sitting in an older live session.
      expect(sql).toContain("FROM agent_sessions live_session");
      expect(sql).toContain("live_session.status <> 'archived'");
      expect(sql).toContain("SELECT MAX(readable.created_at) AS last_message_at");
      expect(sql).toContain("MAX(attention.created_at) AS last_attention_at");
      expect(sql).not.toContain("COALESCE(s.last_message_at, t.created_at)");
      // Only lines a person can see count, by the rule the task list shares —
      // the session clock advances on tool and lifecycle rows too.
      expect(sql).toContain(readableAgentMessagePredicateSql("am"));
      expect(sql).not.toContain("MAX(live_session.last_message_at)");
      // ...plus the rows that mean the chat is waiting on the reader without
      // carrying a line: a question only they can answer, a turn that errored.
      expect(sql).toContain(attentionOnlyAgentMessagePredicateSql("am"));
      // The legacy/human store counts too, under its own half of that rule.
      expect(sql).toContain("FROM task_messages tm");
      expect(sql).toContain(readableTaskMessagePredicateSql("tm"));
      // No `t.created_at` floor anywhere in content_at. A chat whose replies are
      // not in our database would otherwise report "nothing new since it was
      // created" forever; NULL instead sends every reader back to activity_at.
      expect(sql).not.toContain("live_sessions.last_message_at, t.created_at");
      expect(sql).not.toContain("last_task_message.created_at, t.created_at");
      // Ordering and paging read the stored canonical activity (migration 322),
      // the same clock Recents sorts by, not the message.
      expect(sql).toContain("t.last_activity_at AS activity_at");
      expect(sql).not.toContain("GREATEST(t.updated_at, COALESCE(s.last_message_at");
    }
  });
});
