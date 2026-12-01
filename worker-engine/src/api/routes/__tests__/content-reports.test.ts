import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createServer } from "../../server.ts";
import { createContentReportHandlers, parseContentReportInput } from "../content-reports.ts";

const TARGET = "7b0e8f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
const REPORT = "11111111-2222-4333-8444-555555555555";

function ctx(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: "reporter-1",
    sessionToken: "session",
    email: "viewer@example.test",
    name: "Viewer",
    userRole: "user",
    teamId: null,
    teamName: null,
    teamRole: null,
    ...overrides,
  };
}

interface Call {
  sql: string;
  params?: unknown[];
}

/** A pool that answers each query from the first matching rule. */
function fakePool(rules: Array<[RegExp, unknown[]]>) {
  const calls: Call[] = [];
  return {
    calls,
    pool: {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        const rule = rules.find(([pattern]) => pattern.test(sql));
        return { rows: rule ? rule[1] : [] };
      },
    } as never,
  };
}

function post(body: unknown): Request {
  return new Request("http://test/content-reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("parseContentReportInput", () => {
  test("accepts a valid report and trims the note", () => {
    expect(
      parseContentReportInput({ target_type: "gallery_item", target_id: TARGET, reason: "spam", note: "  scam  " }),
    ).toEqual({ targetType: "gallery_item", targetId: TARGET, targetPath: null, reason: "spam", note: "scam" });
  });

  test("rejects unknown target types, reasons, fields, bad ids and long notes", () => {
    const base = { target_type: "gallery_item", target_id: TARGET, reason: "spam" };
    expect(() => parseContentReportInput({ ...base, target_type: "task" })).toThrow("target_type");
    expect(() => parseContentReportInput({ ...base, reason: "boring" })).toThrow("reason");
    expect(() => parseContentReportInput({ ...base, target_id: "not-a-uuid" })).toThrow("target_id");
    expect(() => parseContentReportInput({ ...base, target_owner_id: TARGET })).toThrow("Unknown field");
    expect(() => parseContentReportInput({ ...base, note: "x".repeat(501) })).toThrow("note");
    expect(parseContentReportInput({ ...base, note: "x".repeat(500) }).note).toHaveLength(500);
  });

  test("accepts a file path only for a shared preview", () => {
    const preview = { target_type: "agent_preview", target_id: TARGET, reason: "other", target_path: "index.html" };
    expect(parseContentReportInput(preview).targetPath).toBe("index.html");
    expect(() => parseContentReportInput({ ...preview, target_type: "gallery_item" })).toThrow("target_path");
  });
});

describe("POST /content-reports", () => {
  test("creates a report with the owner resolved on the server", async () => {
    const { pool, calls } = fakePool([
      [/FROM gallery_items/, [{ owner_id: "owner-1" }]],
      [/INSERT INTO content_reports/, [{ id: REPORT, status: "open" }]],
    ]);
    const res = await createContentReportHandlers(pool).create(
      post({ target_type: "gallery_item", target_id: TARGET, reason: "hate" }),
      ctx(),
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: REPORT, status: "open" });
    expect(calls[0]?.sql).toContain("gi.is_published = TRUE AND gi.status = 'approved'");
    expect(calls[0]?.sql).toContain("public_cover.status = 'ready'");
    expect(calls[1]?.params).toEqual(["reporter-1", "gallery_item", TARGET, null, "owner-1", "hate", null]);
  });

  test("reports only active public skills and resolves their creator", async () => {
    const { pool, calls } = fakePool([
      [/FROM skills/, [{ owner_id: "owner-1" }]],
      [/INSERT INTO content_reports/, [{ id: REPORT, status: "open" }]],
    ]);
    const res = await createContentReportHandlers(pool).create(
      post({ target_type: "skill", target_id: TARGET, reason: "spam" }),
      ctx(),
    );
    expect(res.status).toBe(201);
    expect(calls[0]?.sql).toContain("status = 'active'");
    expect(calls[0]?.sql).toContain("visibility IN ('public', 'community')");
    expect(calls[1]?.params).toEqual(["reporter-1", "skill", TARGET, null, "owner-1", "spam", null]);
  });

  test("returns the existing open report for a duplicate", async () => {
    const { pool } = fakePool([
      [/FROM users/, [{ owner_id: TARGET }]],
      [/INSERT INTO content_reports/, []],
      [/SELECT id, status FROM content_reports/, [{ id: REPORT, status: "open" }]],
    ]);
    const res = await createContentReportHandlers(pool).create(
      post({ target_type: "user_profile", target_id: TARGET, reason: "spam" }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: REPORT, status: "open" });
  });

  test("rejects reporting your own content", async () => {
    const { pool, calls } = fakePool([[/FROM agent_session_file_shares/, [{ owner_id: "reporter-1" }]]]);
    await expect(
      createContentReportHandlers(pool).create(
        post({ target_type: "agent_preview", target_id: TARGET, reason: "other" }),
        ctx(),
      ),
    ).rejects.toThrow("You can't report your own content");
    expect(calls.some((call) => call.sql.includes("INSERT"))).toBe(false);
  });

  test("reports an AI reply in the reporter's own chat, with the chat's creator as owner", async () => {
    const { pool, calls } = fakePool([
      [/FROM agent_messages m/, [{ session_id: "session-1", owner_id: "reporter-1" }]],
      [/FROM agent_sessions s/, [{ created_by: "reporter-1", team_id: null, project_id: null }]],
      [/INSERT INTO content_reports/, [{ id: REPORT, status: "open" }]],
    ]);
    const res = await createContentReportHandlers(pool).create(
      post({ target_type: "agent_message", target_id: TARGET, reason: "violence", note: "harmful advice" }),
      ctx(),
    );
    expect(res.status).toBe(201);
    expect(calls[0]?.sql).toContain("m.role = 'assistant' AND m.message_type = 'message'");
    expect(calls.at(-1)?.params).toEqual([
      "reporter-1",
      "agent_message",
      TARGET,
      null,
      "reporter-1",
      "violence",
      "harmful advice",
    ]);
  });

  test("an AI reply in a chat the reporter cannot view is a 404 and is not saved", async () => {
    const { pool, calls } = fakePool([
      [/FROM agent_messages m/, [{ session_id: "session-1", owner_id: "other-user" }]],
      [/FROM agent_sessions s/, [{ created_by: "other-user", team_id: "team-b", project_id: null }]],
    ]);
    await expect(
      createContentReportHandlers(pool).create(
        post({ target_type: "agent_message", target_id: TARGET, reason: "other" }),
        ctx({ teamId: "team-a" }),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(calls.some((call) => call.sql.includes("INSERT"))).toBe(false);
    await expect(
      createContentReportHandlers(fakePool([]).pool).create(
        post({ target_type: "agent_message", target_id: TARGET, reason: "other" }),
        ctx(),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  test("404s when the target is not public", async () => {
    const { pool } = fakePool([]);
    await expect(
      createContentReportHandlers(pool).create(
        post({ target_type: "gallery_item", target_id: TARGET, reason: "spam" }),
        ctx(),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("admin content reports", () => {
  test("non-admins are refused for list and review", async () => {
    const handlers = createContentReportHandlers(fakePool([]).pool);
    await expect(handlers.adminList(new Request("http://test/admin/content-reports"), ctx())).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(
      handlers.adminReview(
        new Request("http://test/admin/content-reports/x", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: '{"status":"dismissed"}',
        }),
        ctx(),
        REPORT,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  test("admins list by status and record who reviewed", async () => {
    const { pool, calls } = fakePool([
      [/FROM content_reports cr/, [{ id: REPORT }]],
      [/UPDATE content_reports/, [{ id: REPORT, status: "actioned" }]],
    ]);
    const handlers = createContentReportHandlers(pool);
    const admin = ctx({ userId: "admin-1", userRole: "admin" });
    const list = await handlers.adminList(new Request("http://test/admin/content-reports?status=dismissed"), admin);
    expect(await list.json()).toEqual({ reports: [{ id: REPORT }] });
    expect(calls[0]?.params?.[0]).toBe("dismissed");
    // A reported AI reply links the team to its task.
    expect(calls[0]?.sql).toContain("reported_message_session.task_id AS target_task_id");
    await expect(
      handlers.adminList(new Request("http://test/admin/content-reports?status=all"), admin),
    ).rejects.toThrow("status");

    const review = await handlers.adminReview(
      new Request("http://test/admin/content-reports/x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: '{"status":"actioned"}',
      }),
      admin,
      REPORT,
    );
    expect(await review.json()).toEqual({ id: REPORT, status: "actioned" });
    expect(calls.at(-1)?.params).toEqual([REPORT, "actioned", "admin-1"]);
    await expect(
      handlers.adminReview(
        new Request("http://test/admin/content-reports/x", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: '{"status":"open"}',
        }),
        admin,
        REPORT,
      ),
    ).rejects.toThrow("actioned or dismissed");
  });
});

describe("content report and AI training routes are mounted", () => {
  test("each route answers 401 without a session instead of 404", async () => {
    const client = { query: async () => ({ rows: [] }), release: () => {} };
    const server = createServer({
      pool: { query: async () => ({ rows: [] }), connect: async () => client },
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);
    try {
      const requests = [
        new Request("http://test/content-reports", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        new Request("http://test/admin/content-reports"),
        new Request(`http://test/admin/content-reports/${REPORT}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        new Request("http://test/me/ai-training"),
        new Request("http://test/me/ai-training", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        new Request("http://test/admin/waitlist"),
        new Request("http://test/admin/waitlist/stats"),
      ];
      for (const req of requests) {
        expect({ path: new URL(req.url).pathname, status: (await server.server.fetch(req)).status }).toEqual({
          path: new URL(req.url).pathname,
          status: 401,
        });
      }
    } finally {
      server.stop();
    }
  });
});
