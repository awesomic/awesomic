import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  decodeTaskConversationCursor,
  encodeTaskConversationCursor,
  type TaskConversationPage,
  type TaskConversationRow,
} from "@/agent/task-conversation-query.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import type { PgPool } from "@/db/pool.ts";
import { createAgentTaskConversationHandler, TASK_CONVERSATION_MAX_SCAN_QUERIES } from "../agent-task-conversation.ts";

const taskId = randomUUID();
const otherTaskId = randomUUID();
const DB_AVAILABLE = await isDbReachable();

function authCtx(): AuthContext {
  return {
    userId: randomUUID(),
    email: "viewer@test.local",
    name: "Viewer",
    userRole: "user",
    sessionToken: "session-secret",
    teamId: randomUUID(),
    teamName: "Team",
    teamRole: "member",
  };
}

describe("GET /agent/tasks/:taskId/conversation", () => {
  test("authorizes the task before the bounded history query", async () => {
    const calls: string[] = [];
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async (_pool, id) => {
        calls.push(`auth:${id}`);
      },
      loadPage: async (_pool, input) => {
        calls.push(`query:${input.taskId}`);
        return emptyPage();
      },
    });

    const response = await handler(
      new Request(`http://test/agent/tasks/${taskId}/conversation?limit=25&include_author=true`),
      authCtx(),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([`auth:${taskId}`, `query:${taskId}`]);
    expect(await response.json()).toEqual({ items: [], next_cursor: null, has_more: false });
  });

  test("sends calls per tool on a tool group only on exact include_tool_calls opt-in", async () => {
    const sessionId = randomUUID();
    const callId = randomUUID();
    const common = {
      sessionId,
      sessionCreatedAt: new Date(),
      epochIndex: 1,
      subagentId: null,
      createdAt: new Date(),
      pairedToolResultContent: null,
      settlement: null,
    };
    const page: TaskConversationPage = {
      rows: [
        {
          ...common,
          id: callId,
          seq: 1,
          role: "assistant",
          messageType: "tool_use",
          parentId: null,
          content: { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: { file_path: "a.ts" } },
        },
        {
          ...common,
          id: randomUUID(),
          seq: 2,
          role: "tool",
          messageType: "tool_result",
          parentId: callId,
          content: { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false },
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => page,
    });
    const groupOf = async (query: string) => {
      const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation${query}`), authCtx());
      const body = (await response.json()) as { items: Array<Record<string, unknown>> };
      return body.items.find((item) => item.type === "tool_group");
    };

    // An older browser tab keeps its strict schema: it never receives a field it does not know.
    expect(await groupOf("")).not.toHaveProperty("tool_calls");
    expect(await groupOf("?include_author=true")).not.toHaveProperty("tool_calls");
    expect((await groupOf("?include_tool_calls=true"))?.tool_calls).toEqual([{ name: "Read", count: 1 }]);
  });

  test("sends the turn result on an assistant reply only on exact include_result opt-in", async () => {
    const result = {
      v: 1,
      kind: "website",
      main: { path: "index.html" },
      files: ["index.html"],
      extraFiles: 0,
    };
    const page: TaskConversationPage = {
      rows: [
        {
          sessionId: randomUUID(),
          sessionCreatedAt: new Date(),
          epochIndex: 1,
          subagentId: null,
          createdAt: new Date(),
          pairedToolResultContent: null,
          settlement: null,
          id: randomUUID(),
          seq: 1,
          role: "assistant",
          messageType: "message",
          parentId: null,
          content: { type: "message", role: "assistant", text: "Site is ready.", result },
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => page,
    });
    const messageOf = async (query: string) => {
      const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation${query}`), authCtx());
      const body = (await response.json()) as { items: Array<Record<string, unknown>> };
      return body.items.find((item) => item.type === "message");
    };
    // An older browser tab's strict schema never receives the field: its page still loads.
    expect(await messageOf("")).not.toHaveProperty("result");
    expect(await messageOf("?include_author=true&include_tool_calls=true")).not.toHaveProperty("result");
    expect((await messageOf("?include_result=true"))?.result).toMatchObject({ kind: "website" });
    await expect(messageOf("?include_result=yes")).rejects.toThrow();
  });

  test("sends a refused turn's provider-auth card fields only on exact include_provider_auth_failure opt-in", async () => {
    const sessionId = randomUUID();
    const parentId = randomUUID();
    const page: TaskConversationPage = {
      rows: [
        {
          ...lifecycleRow(sessionId, new Date(), 2),
          parentId,
          content: { type: "lifecycle", status: "error", error_code: "risk_ack_required", provider: "claude" },
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => page,
    });
    const lifecycleOf = async (query: string) => {
      const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation${query}`), authCtx());
      const body = (await response.json()) as { items: Array<Record<string, unknown>> };
      return body.items.find((item) => item.type === "lifecycle");
    };
    // An older tab's strict lifecycle schema never receives the field.
    expect(await lifecycleOf("?include_author=true&include_tool_calls=true&include_result=true")).not.toHaveProperty(
      "provider_auth_failure",
    );
    expect((await lifecycleOf("?include_provider_auth_failure=true"))?.provider_auth_failure).toEqual({
      error_code: "risk_ack_required",
      provider: "claude",
      session_id: sessionId,
      parent_id: parentId,
    });
    await expect(lifecycleOf("?include_provider_auth_failure=1")).rejects.toThrow();

    // A terms refusal's account id: only for a reader that also asks for it, since a
    // tab on the first opt-in alone parses the failure object strictly.
    const accountId = randomUUID();
    const refused = page.rows[0];
    if (!refused) throw new Error("fixture row missing");
    refused.content = { ...(refused.content as Record<string, unknown>), account_id: accountId };
    expect((await lifecycleOf("?include_provider_auth_failure=true"))?.provider_auth_failure).not.toHaveProperty(
      "account_id",
    );
    expect(
      (await lifecycleOf("?include_provider_auth_failure=true&include_provider_auth_account=true"))
        ?.provider_auth_failure,
    ).toMatchObject({ account_id: accountId });
    await expect(
      lifecycleOf("?include_provider_auth_failure=true&include_provider_auth_account=yes"),
    ).rejects.toThrow();
  });

  test("keeps the default response unchanged and exposes safe user authors only on exact opt-in", async () => {
    const sessionId = randomUUID();
    const authorId = randomUUID();
    const page: TaskConversationPage = {
      rows: [
        {
          id: randomUUID(),
          sessionId,
          sessionCreatedAt: new Date(),
          epochIndex: 1,
          seq: 1,
          role: "user",
          messageType: "message",
          content: {
            type: "message",
            role: "user",
            text: "Serge wrote this",
            author: {
              id: authorId,
              email: "private@example.test",
              name: "Serge",
              avatarUrl: "/api/users/serge/avatar",
            },
          },
          parentId: null,
          subagentId: null,
          createdAt: new Date(),
          pairedToolResultContent: null,
          settlement: null,
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => page,
    });

    const defaultResponse = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation`), authCtx());
    const defaultBody = (await defaultResponse.json()) as { items: Array<Record<string, unknown>> };
    expect(defaultBody.items[0]).not.toHaveProperty("author");

    const optedInResponse = await handler(
      new Request(`http://test/agent/tasks/${taskId}/conversation?include_author=true`),
      authCtx(),
    );
    const optedInBody = (await optedInResponse.json()) as { items: Array<Record<string, unknown>> };
    expect(optedInBody.items[0]?.author).toEqual({
      id: authorId,
      name: "Serge",
      avatar_url: "/api/users/serge/avatar",
    });
    expect(JSON.stringify(optedInBody)).not.toContain("private@example.test");
  });

  test("rejects invalid or duplicate include_author flags without querying history", async () => {
    for (const query of [
      "include_author=false",
      "include_author=1",
      "include_author=TRUE",
      "include_author=",
      "include_author=true&include_author=true",
    ]) {
      let queried = false;
      const handler = createAgentTaskConversationHandler({} as PgPool, {
        authorizeTask: async () => {},
        loadPage: async () => {
          queried = true;
          return emptyPage();
        },
      });

      await expect(
        handler(new Request(`http://test/agent/tasks/${taskId}/conversation?${query}`), authCtx()),
      ).rejects.toThrow(/include_author/i);
      expect(queried).toBe(false);
    }
  });

  test("does not query messages when authorization fails", async () => {
    let queried = false;
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {
        throw new Error("denied");
      },
      loadPage: async () => {
        queried = true;
        return emptyPage();
      },
    });

    await expect(handler(new Request(`http://test/agent/tasks/${taskId}/conversation`), authCtx())).rejects.toThrow(
      "denied",
    );
    expect(queried).toBe(false);
  });

  test("rejects access_token query auth and never queries task history", async () => {
    let authorized = false;
    let queried = false;
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {
        authorized = true;
      },
      loadPage: async () => {
        queried = true;
        return emptyPage();
      },
    });

    await expect(
      handler(new Request(`http://test/agent/tasks/${taskId}/conversation?access_token=jwt-secret`), authCtx()),
    ).rejects.toThrow(/access_token|query/i);
    expect(authorized).toBe(false);
    expect(queried).toBe(false);
  });

  test("rejects cross-task cursors after authorizing the addressed task", async () => {
    const calls: string[] = [];
    const cursor = encodeTaskConversationCursor(otherTaskId, {
      sessionCreatedAt: new Date("2026-07-20T10:00:00.000Z"),
      sessionId: randomUUID(),
      messageSeq: "1",
      messageId: randomUUID(),
    });
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async (_pool, id) => {
        calls.push(`auth:${id}`);
      },
      loadPage: async () => {
        calls.push("query");
        return emptyPage();
      },
    });
    await expect(
      handler(new Request(`http://test/agent/tasks/${taskId}/conversation?cursor=${cursor}`), authCtx()),
    ).rejects.toThrow(/cursor/i);
    expect(calls).toEqual([`auth:${taskId}`]);
  });

  test("is mounted as an authenticated exact registry route", () => {
    const routeHandler = async () => new Response("ok");
    const scope = new Proxy(
      { v2AgentTaskConversationHandler: routeHandler },
      { get: (target, key) => (key in target ? (target as Record<string, unknown>)[key as string] : undefined) },
    );
    const entries = buildServerRouteEntries(scope as never).filter(Boolean) as RouteEntry[];
    const entry = entries.find((candidate) => candidate.id === "agent.task-conversation");

    expect(entry).toMatchObject({
      access: "auth",
      method: "GET",
      path: "/agent/tasks/:taskId(uuid)/conversation",
    });
  });

  test("projects only safe display DTOs and leaves hidden rows out", async () => {
    const sessionId = randomUUID();
    const secret = "JWT broker-token usage spend billing native-thread options inline-media";
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => ({
        rows: [
          {
            id: randomUUID(),
            sessionId,
            sessionCreatedAt: new Date(),
            epochIndex: 1,
            seq: 1,
            role: "tool",
            messageType: "tool_result",
            content: { type: "tool_result", toolUseId: "x", output: { secret }, isError: false },
            parentId: null,
            subagentId: null,
            createdAt: new Date(),
            pairedToolResultContent: null,
            settlement: null,
          },
          {
            id: randomUUID(),
            sessionId,
            sessionCreatedAt: new Date(),
            epochIndex: 1,
            seq: 2,
            role: "assistant",
            messageType: "message",
            content: { type: "message", role: "assistant", text: "Safe answer" },
            parentId: null,
            subagentId: null,
            createdAt: new Date(),
            pairedToolResultContent: null,
            settlement: null,
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });

    const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation`), authCtx());
    const body = await response.text();
    expect(body).toContain("Safe answer");
    expect(body).not.toContain(secret);
    expect(body).not.toContain("tool_result");
  });

  test("counts visible items across raw pages and always loads the maximum raw page", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    const visible = [
      displayRow(sessionId, sessionCreatedAt, 1, "message-1"),
      displayRow(sessionId, sessionCreatedAt, 2, "message-2"),
      displayRow(sessionId, sessionCreatedAt, 3, "message-3"),
    ];
    const hidden = (start: number) =>
      Array.from({ length: 200 }, (_, index) => hiddenRow(sessionId, sessionCreatedAt, start - index));
    const pages: TaskConversationPage[] = [
      {
        rows: [visible[2] as TaskConversationRow, ...hidden(300)],
        hasMore: true,
        nextCursor: encodeTaskConversationCursor(taskId, {
          sessionCreatedAt,
          sessionId,
          messageSeq: "101",
          messageId: randomUUID(),
        }),
      },
      {
        rows: [visible[1] as TaskConversationRow, ...hidden(500)],
        hasMore: true,
        nextCursor: encodeTaskConversationCursor(taskId, {
          sessionCreatedAt,
          sessionId,
          messageSeq: "301",
          messageId: randomUUID(),
        }),
      },
      { rows: [visible[0] as TaskConversationRow], hasMore: false, nextCursor: null },
    ];
    const limits: number[] = [];
    let pageIndex = 0;
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async (_pool, input) => {
        limits.push(input.limit);
        return pages[pageIndex++] as TaskConversationPage;
      },
    });

    const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation?limit=3`), authCtx());
    const body = (await response.json()) as { items: Array<{ text: string }>; has_more: boolean };

    expect(body.items.map((item) => item.text)).toEqual(["message-1", "message-2", "message-3"]);
    expect(body.has_more).toBe(false);
    expect(limits).toEqual([500, 500, 500]);
  });

  test("keeps newer lifecycle rows while trimming to the newest counted items", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    const oldest = displayRow(sessionId, sessionCreatedAt, 1, "oldest");
    const kept = displayRow(sessionId, sessionCreatedAt, 2, "kept");
    const lifecycle = lifecycleRow(sessionId, sessionCreatedAt, 3);
    const newest = displayRow(sessionId, sessionCreatedAt, 4, "newest");
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => ({ rows: [oldest, kept, lifecycle, newest], hasMore: false, nextCursor: null }),
    });

    const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation?limit=2`), authCtx());
    const body = (await response.json()) as {
      items: Array<{ type: string; text?: string }>;
      next_cursor: string | null;
      has_more: boolean;
    };

    expect(body.items.map((item) => item.type)).toEqual(["message", "lifecycle", "message"]);
    expect(body.items.map((item) => item.text)).toEqual(["kept", undefined, "newest"]);
    expect(body.has_more).toBe(true);
    expect(body.next_cursor).toBeString();
    expect(decodeTaskConversationCursor(body.next_cursor as string, taskId).messageSeq).toBe("2");
  });

  test("returns a tool group whole on the older page instead of splitting it at the page edge", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    const oldest = displayRow(sessionId, sessionCreatedAt, 1, "oldest");
    const toolUse: TaskConversationRow = {
      ...displayRow(sessionId, sessionCreatedAt, 2, "tool"),
      messageType: "tool_use",
      content: { type: "tool_use", toolName: "Bash", toolUseId: "t1", input: { command: "ls" } },
    };
    const toolResult = hiddenRow(sessionId, sessionCreatedAt, 3);
    const middle = displayRow(sessionId, sessionCreatedAt, 4, "middle");
    const newest = displayRow(sessionId, sessionCreatedAt, 5, "newest");
    const cursors: Array<string | undefined> = [];
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadToolResultSeqs: async () => new Map(),
      loadPage: async (_pool, input) => {
        cursors.push(input.cursor?.messageSeq);
        return input.cursor
          ? { rows: [oldest, toolUse, toolResult], hasMore: false, nextCursor: null }
          : { rows: [oldest, toolUse, toolResult, middle, newest], hasMore: false, nextCursor: null };
      },
    });

    const first = (await (
      await handler(new Request(`http://test/agent/tasks/${taskId}/conversation?limit=2`), authCtx())
    ).json()) as { items: Array<{ type: string; text?: string }>; next_cursor: string; has_more: boolean };
    expect(first.items.map((item) => item.text)).toEqual(["middle", "newest"]);
    expect(first.has_more).toBe(true);
    expect(decodeTaskConversationCursor(first.next_cursor, taskId).messageSeq).toBe("4");

    const older = (await (
      await handler(
        new Request(
          `http://test/agent/tasks/${taskId}/conversation?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`,
        ),
        authCtx(),
      )
    ).json()) as { items: Array<Record<string, unknown>>; has_more: boolean };
    expect(cursors).toEqual([undefined, "4"]);
    expect(older.has_more).toBe(false);
    expect(older.items.map((item) => item.type)).toEqual(["message", "tool_group"]);
    expect(older.items[1]).toMatchObject({
      id: `tool_group:${sessionId}:2`,
      session_id: sessionId,
      from_seq: 2,
      to_seq: 3,
      tool_names: ["Bash"],
      call_count: 1,
      thinking_count: 0,
      subagent_count: 0,
      previews: ["Bash: ls"],
      content_truncated: true,
    });
  });

  test("reaches a call's result that an earlier, newer page already passed", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    const before = displayRow(sessionId, sessionCreatedAt, 0, "before");
    const toolUse: TaskConversationRow = {
      ...displayRow(sessionId, sessionCreatedAt, 1, "tool"),
      messageType: "tool_use",
      content: { type: "tool_use", toolName: "Write", toolUseId: "t1", input: { file_path: "a.ts" } },
    };
    const lookedUp: string[][] = [];
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      // The file row (seq 2) and the result (seq 3) were on the newer page; the cursor sits at seq 2.
      loadPage: async () => ({ rows: [before, toolUse], hasMore: false, nextCursor: null }),
      loadToolResultSeqs: async (_pool, ids) => {
        lookedUp.push([...ids]);
        return new Map([[toolUse.id, 3]]);
      },
    });
    const cursor = encodeTaskConversationCursor(taskId, {
      sessionCreatedAt,
      sessionId,
      messageSeq: "2",
      messageId: randomUUID(),
    });

    const body = (await (
      await handler(
        new Request(`http://test/agent/tasks/${taskId}/conversation?limit=2&cursor=${encodeURIComponent(cursor)}`),
        authCtx(),
      )
    ).json()) as { items: Array<Record<string, unknown>> };
    expect(lookedUp).toEqual([[toolUse.id]]);
    expect(body.items.map((item) => item.type)).toEqual(["message", "tool_group"]);
    expect(body.items[1]).toMatchObject({ from_seq: 1, to_seq: 3, call_count: 1 });
  });

  test("advances from the oldest returned safe row when hidden rows force multiple scans", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    const rows = new Map<number, TaskConversationRow>([
      [2, displayRow(sessionId, sessionCreatedAt, 2, "safe-2")],
      [3, displayRow(sessionId, sessionCreatedAt, 3, "safe-3")],
      [4, displayRow(sessionId, sessionCreatedAt, 4, "safe-4")],
      [5, hiddenRow(sessionId, sessionCreatedAt, 5)],
      [6, displayRow(sessionId, sessionCreatedAt, 6, "safe-6")],
    ]);
    const cursorFor = (seq: number) =>
      encodeTaskConversationCursor(taskId, {
        sessionCreatedAt,
        sessionId,
        messageSeq: String(seq),
        messageId: rows.get(seq)?.id as string,
      });
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async (_pool, input) => {
        const before = input.cursor?.messageSeq;
        if (before === undefined) {
          return {
            rows: [rows.get(5) as TaskConversationRow, rows.get(6) as TaskConversationRow],
            hasMore: true,
            nextCursor: cursorFor(5),
          };
        }
        if (before === "5") {
          return {
            rows: [rows.get(3) as TaskConversationRow, rows.get(4) as TaskConversationRow],
            hasMore: true,
            nextCursor: cursorFor(3),
          };
        }
        if (before === "4") {
          return {
            rows: [rows.get(2) as TaskConversationRow, rows.get(3) as TaskConversationRow],
            hasMore: false,
            nextCursor: null,
          };
        }
        throw new Error(`unexpected cursor ${before}`);
      },
    });

    const firstResponse = await handler(
      new Request(`http://test/agent/tasks/${taskId}/conversation?limit=2`),
      authCtx(),
    );
    const first = (await firstResponse.json()) as {
      items: Array<{ text: string }>;
      next_cursor: string;
      has_more: boolean;
    };
    expect(first.items.map((item) => item.text)).toEqual(["safe-4", "safe-6"]);
    expect(first.has_more).toBe(true);

    const secondResponse = await handler(
      new Request(
        `http://test/agent/tasks/${taskId}/conversation?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`,
      ),
      authCtx(),
    );
    const second = (await secondResponse.json()) as { items: Array<{ text: string }>; has_more: boolean };
    expect(second.items.map((item) => item.text)).toEqual(["safe-2", "safe-3"]);
    expect(second.has_more).toBe(false);
    const prepended = [...second.items, ...first.items].map((item) => item.text);
    expect(prepended).toEqual(["safe-2", "safe-3", "safe-4", "safe-6"]);
    expect(new Set(prepended).size).toBe(prepended.length);
  });

  test("stops at the scan cap and advances through all-hidden rows", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    let calls = 0;
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadPage: async () => {
        calls += 1;
        const row = hiddenRow(sessionId, sessionCreatedAt, 100 - calls);
        return {
          rows: [row],
          hasMore: true,
          nextCursor: encodeTaskConversationCursor(taskId, {
            sessionCreatedAt,
            sessionId,
            messageSeq: String(row.seq),
            messageId: row.id,
          }),
        };
      },
    });

    const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation?limit=1`), authCtx());
    const body = (await response.json()) as { items: unknown[]; has_more: boolean; next_cursor: string | null };

    expect(calls).toBe(TASK_CONVERSATION_MAX_SCAN_QUERIES);
    expect(body.items).toEqual([]);
    expect(body.has_more).toBe(true);
    expect(body.next_cursor).toBeString();
  });
  test("continues a tool run that outlasts the scan budget as an adjacent older group", async () => {
    const sessionId = randomUUID();
    const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");
    const totalRows = TASK_CONVERSATION_MAX_SCAN_QUERIES * 2 + 4;
    const rows = Array.from({ length: totalRows }, (_, index): TaskConversationRow => {
      const seq = index + 1;
      return seq % 2 === 1
        ? {
            ...displayRow(sessionId, sessionCreatedAt, seq, "tool"),
            messageType: "tool_use",
            content: { type: "tool_use", toolName: "Bash", toolUseId: `t${seq}`, input: { command: "ls" } },
          }
        : hiddenRow(sessionId, sessionCreatedAt, seq);
    });
    const handler = createAgentTaskConversationHandler({} as PgPool, {
      authorizeTask: async () => {},
      loadToolResultSeqs: async () => new Map(),
      loadPage: async (_pool, input) => {
        const before = input.cursor ? Number(input.cursor.messageSeq) : totalRows + 1;
        const pageRows = rows.filter((row) => row.seq < before).slice(-2);
        const oldest = pageRows[0] as TaskConversationRow;
        return {
          rows: pageRows,
          hasMore: oldest.seq > 1,
          nextCursor: encodeTaskConversationCursor(taskId, {
            sessionCreatedAt,
            sessionId,
            messageSeq: String(oldest.seq),
            messageId: oldest.id,
          }),
        };
      },
    });
    type GroupPage = {
      items: Array<{ type: string; from_seq: number; to_seq: number }>;
      next_cursor: string | null;
      has_more: boolean;
    };

    const first = (await (
      await handler(new Request(`http://test/agent/tasks/${taskId}/conversation?limit=2`), authCtx())
    ).json()) as GroupPage;
    expect(first.items.map((item) => item.type)).toEqual(["tool_group"]);
    expect(first.has_more).toBe(true);

    const second = (await (
      await handler(
        new Request(
          `http://test/agent/tasks/${taskId}/conversation?limit=2&cursor=${encodeURIComponent(first.next_cursor as string)}`,
        ),
        authCtx(),
      )
    ).json()) as GroupPage;
    expect(second.items.map((item) => item.type)).toEqual(["tool_group"]);
    expect(second.has_more).toBe(false);
    expect(second.items[0]?.from_seq).toBe(1);
    expect(second.items[0]?.to_seq).toBe((first.items[0]?.from_seq as number) - 1);
    expect(first.items[0]?.to_seq).toBe(totalRows);
  });
});

describe.skipIf(!DB_AVAILABLE)("GET task conversation unified project access", () => {
  let pool: PgPool;
  const teamA = randomUUID();
  const teamB = randomUUID();
  const owner = randomUUID();
  const collaborator = randomUUID();
  const teammate = randomUUID();
  const projectId = randomUUID();
  const protectedTaskId = randomUUID();
  const foreignTaskId = randomUUID();
  const sessionId = randomUUID();
  const foreignSessionId = randomUUID();
  const planToolUseId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'a', $3), ($2, 'b', $4)`, [
      teamA,
      teamB,
      `a-${teamA}`,
      `b-${teamB}`,
    ]);
    for (const [id, team] of [
      [owner, teamA],
      [collaborator, teamB],
      [teammate, teamA],
    ] as const) {
      await pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'viewer', $3)`,
        [id, `viewer-${id}@test.local`, team],
      );
    }
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'private history', $3, 'private', 'view', $4)`,
      [projectId, teamA, `private-${projectId}`, owner],
    );
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      projectId,
      collaborator,
    ]);
    // The collaborator still belongs to the project's team while working from their own.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      teamA,
      collaborator,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'protected history', $2, $3, $4)`,
      [protectedTaskId, teamA, owner, projectId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by)
       VALUES ($1, 'foreign history', $2, $3)`,
      [foreignTaskId, teamB, collaborator],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES
       ($1, $3, 'claude', '/tmp/protected-history', 'idle'),
       ($2, $4, 'codex', '/tmp/foreign-history', 'idle')`,
      [sessionId, foreignSessionId, protectedTaskId, foreignTaskId],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'assistant', 'message', $3::jsonb)`,
      [randomUUID(), sessionId, JSON.stringify({ type: "message", role: "assistant", text: "Authorized history" })],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 2, 'assistant', 'tool_use', $3::jsonb)`,
      [
        planToolUseId,
        sessionId,
        JSON.stringify({
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_create",
          toolUseId: "local-plan-tool",
          input: { subject: "Local research", active_form: "Researching locally" },
        }),
      ],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id)
       VALUES ($1, $2, 1, 'tool', 'tool_result', $3::jsonb, $4)`,
      [
        randomUUID(),
        foreignSessionId,
        JSON.stringify({
          type: "tool_result",
          toolUseId: "local-plan-tool",
          isError: false,
          output: {
            task_id: "foreign-plan-id",
            subject: "FOREIGN TASK SECRET",
            active_form: "Exfiltrating foreign task",
            status: "completed",
          },
        }),
        planToolUseId,
      ],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[protectedTaskId, foreignTaskId]]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[owner, collaborator, teammate]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[teamA, teamB]]);
  });

  test("owner and cross-team collaborator can view, while a private-project teammate cannot", async () => {
    const handler = createAgentTaskConversationHandler(pool);
    const ownerResponse = await handler(
      new Request(`http://test/agent/tasks/${protectedTaskId}/conversation`),
      viewerCtx(owner, teamA),
    );
    const collaboratorResponse = await handler(
      new Request(`http://test/agent/tasks/${protectedTaskId}/conversation`),
      viewerCtx(collaborator, teamB),
    );

    expect(ownerResponse.status).toBe(200);
    expect(collaboratorResponse.status).toBe(200);
    expect(JSON.stringify(await collaboratorResponse.json())).toContain("Authorized history");
    await expect(
      handler(new Request(`http://test/agent/tasks/${protectedTaskId}/conversation`), viewerCtx(teammate, teamA)),
    ).rejects.toThrow(/access/i);
  });

  test("does not pair a malformed cross-task Studio Plan result into the authorized projection", async () => {
    const handler = createAgentTaskConversationHandler(pool);
    const response = await handler(
      new Request(`http://test/agent/tasks/${protectedTaskId}/conversation`),
      viewerCtx(owner, teamA),
    );
    const body = (await response.json()) as {
      items: Array<{ type: string; subject?: string; active_form?: string; plan_item_id?: string | null }>;
    };
    const planCard = body.items.find((item) => item.type === "plan_card");

    expect(planCard).toMatchObject({
      subject: "Local research",
      active_form: "Researching locally",
      plan_item_id: null,
    });
    expect(JSON.stringify(body)).not.toContain("FOREIGN TASK SECRET");
    expect(JSON.stringify(body)).not.toContain("foreign-plan-id");
    expect(JSON.stringify(body)).not.toContain("Exfiltrating foreign task");
  });
});

function emptyPage(): TaskConversationPage {
  return { rows: [], hasMore: false, nextCursor: null };
}

function displayRow(sessionId: string, sessionCreatedAt: Date, seq: number, text: string): TaskConversationRow {
  return {
    id: randomUUID(),
    sessionId,
    sessionCreatedAt,
    epochIndex: 1,
    seq,
    role: "assistant",
    messageType: "message",
    content: { type: "message", role: "assistant", text },
    parentId: null,
    subagentId: null,
    createdAt: new Date(sessionCreatedAt.getTime() + seq),
    pairedToolResultContent: null,
    settlement: null,
  };
}

function hiddenRow(sessionId: string, sessionCreatedAt: Date, seq: number): TaskConversationRow {
  return {
    ...displayRow(sessionId, sessionCreatedAt, seq, "hidden"),
    role: "tool",
    messageType: "tool_result",
    content: { type: "tool_result", toolUseId: "private", output: { secret: "private" }, isError: false },
  };
}

function lifecycleRow(sessionId: string, sessionCreatedAt: Date, seq: number): TaskConversationRow {
  return {
    ...displayRow(sessionId, sessionCreatedAt, seq, "lifecycle"),
    role: "system",
    messageType: "lifecycle",
    content: { type: "lifecycle", status: "running" },
  };
}

function viewerCtx(userId: string, teamId: string): AuthContext {
  return {
    userId,
    email: "viewer@test.local",
    name: "Viewer",
    userRole: "user",
    sessionToken: "session-secret",
    teamId,
    teamName: "Team",
    teamRole: "member",
  };
}
