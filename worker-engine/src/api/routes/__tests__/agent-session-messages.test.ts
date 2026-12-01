import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { PgPool } from "@/db/pool.ts";
import { createAgentSessionMessagesHandler } from "../agent-session-messages.ts";

const DB_AVAILABLE = await isDbReachable();
const sessionId = randomUUID();
const ctx: AuthContext = {
  userId: randomUUID(),
  email: "viewer@test.local",
  name: "Viewer",
  userRole: "user",
  sessionToken: "session-secret",
  teamId: randomUUID(),
  teamName: "Team",
  teamRole: "member",
};

describe("GET /agent/sessions/:sessionId/messages", () => {
  test("authorizes before querying messages", async () => {
    const calls: string[] = [];
    const handler = createAgentSessionMessagesHandler({} as PgPool, {
      authorizeSession: async () => {
        calls.push("auth");
      },
    });
    const pool = {
      query: async () => {
        calls.push("query");
        return { rows: [] };
      },
    } as unknown as PgPool;
    const response = await createAgentSessionMessagesHandler(pool, {
      authorizeSession: async () => {
        calls.push("auth");
      },
    })(new Request(`http://test/agent/sessions/${sessionId}/messages?from_seq=1&to_seq=2`), ctx);
    expect(response.status).toBe(200);
    expect(calls).toEqual(["auth", "query"]);
    expect(handler).toBeFunction();
  });

  test("rejects bad parameters without querying", async () => {
    let queried = false;
    const handler = createAgentSessionMessagesHandler(
      {
        query: async () => {
          queried = true;
          return { rows: [] };
        },
      } as unknown as PgPool,
      { authorizeSession: async () => {} },
    );
    for (const query of ["from_seq=1", "from_seq=-1&to_seq=2", "from_seq=3&to_seq=2", "from_seq=1.5&to_seq=2"]) {
      const response = await withErrorHandler((req) => handler(req, ctx))(
        new Request(`http://test/agent/sessions/${sessionId}/messages?${query}`),
      );
      expect(response.status).toBe(400);
    }
    expect(queried).toBe(false);
  });

  test("rejects query-token authentication", async () => {
    const handler = createAgentSessionMessagesHandler({} as PgPool, {
      authorizeSession: async () => {
        throw new Error("must not authorize");
      },
    });
    const response = await withErrorHandler((req) => handler(req, ctx))(
      new Request(`http://test/agent/sessions/${sessionId}/messages?from_seq=1&to_seq=2&access_token=x`),
    );
    expect(response.status).toBe(401);
  });

  test("surfaces forbidden authorization through the error handler", async () => {
    const handler = createAgentSessionMessagesHandler({} as PgPool, {
      authorizeSession: async () => {
        const { ForbiddenError } = await import("@/shared/errors.ts");
        throw new ForbiddenError("no access");
      },
    });
    const response = await withErrorHandler((req) => handler(req, ctx))(
      new Request(`http://test/agent/sessions/${sessionId}/messages?from_seq=1&to_seq=2`),
    );
    expect(response.status).toBe(403);
  });

  test("returns projected rows in sequence order and caps the page", async () => {
    const rows = Array.from({ length: 2_001 }, (_, index) => ({
      id: randomUUID(),
      session_id: sessionId,
      seq: index + 1,
      role: index % 2 ? "assistant" : "user",
      message_type: "message",
      content: { type: "message", role: index % 2 ? "assistant" : "user", text: `row-${index + 1}` },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    }));
    const handler = createAgentSessionMessagesHandler({ query: async () => ({ rows }) } as unknown as PgPool, {
      authorizeSession: async () => {},
    });
    const response = await handler(
      new Request(`http://test/agent/sessions/${sessionId}/messages?from_seq=1&to_seq=3000`),
      ctx,
    );
    const body = (await response.json()) as { messages: Array<{ seq: number }>; next_from_seq: number | null };
    expect(body.messages).toHaveLength(2_000);
    expect(body.messages[0]?.seq).toBe(1);
    expect(body.messages.at(-1)?.seq).toBe(2_000);
    expect(body.next_from_seq).toBe(2_001);
  });
});

describe.skipIf(!DB_AVAILABLE)("GET /agent/sessions/:sessionId/messages with real access checks", () => {
  let pool: PgPool;
  const teamA = randomUUID();
  const teamB = randomUUID();
  const owner = randomUUID();
  const outsider = randomUUID();
  const taskId = randomUUID();
  const realSessionId = randomUUID();
  const toolUseId = randomUUID();
  const handler = () =>
    withErrorHandler((req: Request) => createAgentSessionMessagesHandler(pool)(req, viewer(owner, teamA)));

  function viewer(userId: string, teamId: string): AuthContext {
    return { ...ctx, userId, teamId };
  }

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
      [outsider, teamB],
    ] as const) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `messages-${id}@test.local`,
        team,
      ]);
    }
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'messages', $2, $3)`, [
      taskId,
      teamA,
      owner,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp/m')`,
      [realSessionId, taskId],
    );
    const rows = [
      { id: randomUUID(), role: "user", content: { type: "message", role: "user", text: "Build it" } },
      {
        id: toolUseId,
        role: "assistant",
        content: { type: "tool_use", toolName: "Bash", toolUseId: "t1", input: { command: "ls -la" } },
      },
      { id: randomUUID(), role: "tool", content: { type: "tool_result", toolUseId: "t1", output: "full output text" } },
      { id: randomUUID(), role: "assistant", content: { type: "thinking", text: "The whole thought" } },
      { id: randomUUID(), role: "assistant", content: { type: "message", role: "assistant", text: "Done" } },
    ];
    for (const [index, row] of rows.entries()) {
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          row.id,
          realSessionId,
          index + 1,
          row.role,
          row.content.type,
          JSON.stringify(row.content),
          row.content.type === "tool_result" ? toolUseId : null,
        ],
      );
    }
  });

  test("a viewer gets the full rows of exactly the requested range", async () => {
    const response = await handler()(
      new Request(`http://test/agent/sessions/${realSessionId}/messages?from_seq=2&to_seq=4`),
    );
    const body = (await response.json()) as {
      messages: Array<{ seq: number; message_type: string; parent_id: string | null; content: unknown }>;
      next_from_seq: number | null;
    };

    expect(response.status).toBe(200);
    expect(body.next_from_seq).toBeNull();
    expect(body.messages.map((message) => [message.seq, message.message_type])).toEqual([
      [2, "tool_use"],
      [3, "tool_result"],
      [4, "thinking"],
    ]);
    expect(body.messages[0]?.content).toEqual({
      type: "tool_use",
      toolName: "Bash",
      toolUseId: "t1",
      input: { command: "ls -la" },
    });
    expect(body.messages[1]?.parent_id).toBe(toolUseId);
    expect(body.messages[1]?.content).toEqual({ type: "tool_result", toolUseId: "t1", output: "full output text" });
    expect(body.messages[2]?.content).toEqual({ type: "thinking", text: "The whole thought" });
  });

  test("a user outside the chat's team gets 403 and no rows", async () => {
    const response = await withErrorHandler((req: Request) =>
      createAgentSessionMessagesHandler(pool)(req, viewer(outsider, teamB)),
    )(new Request(`http://test/agent/sessions/${realSessionId}/messages?from_seq=1&to_seq=5`));

    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("full output text");
  });

  test("an unknown session is 404", async () => {
    const response = await handler()(
      new Request(`http://test/agent/sessions/${randomUUID()}/messages?from_seq=1&to_seq=5`),
    );
    expect(response.status).toBe(404);
  });
});
