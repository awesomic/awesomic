import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createAgentMessageFeedbackHandlers,
  createAgentMessageFeedbackRouteEntries,
  parseFeedbackVote,
} from "@/api/routes/agent-message-feedback.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";

const MESSAGE = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const RESULT = { v: 1, kind: "website", main: { path: "index.html" }, files: ["index.html"], extraFiles: 0 };

function ctx(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: "voter-1",
    sessionToken: "session",
    email: "voter@example.test",
    name: "Voter",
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

/** A pool that answers each query from the first matching rule; anything else is an empty result. */
function fakePool(rules: Array<[RegExp, unknown[]]>) {
  const calls: Call[] = [];
  return {
    calls,
    pool: {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        const rule = rules.find(([pattern]) => pattern.test(sql));
        return { rows: rule ? rule[1] : [], rowCount: rule ? rule[1].length : 0 };
      },
    } as unknown as PgPool,
  };
}

const ownChat: Array<[RegExp, unknown[]]> = [
  [
    /role = 'assistant'/,
    [{ session_id: "sess-1", content: { type: "message", role: "assistant", text: "Done", result: RESULT } }],
  ],
  [/FROM agent_sessions s/, [{ created_by: "voter-1", team_id: null, project_id: null }]],
];

function body(value: unknown, method = "PUT"): Request {
  return new Request("http://test/agent/messages/m/feedback", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
}

describe("parseFeedbackVote", () => {
  test("accepts up and down and nothing else", () => {
    expect(parseFeedbackVote({ vote: "up" })).toBe("up");
    expect(parseFeedbackVote({ vote: "down" })).toBe("down");
    expect(() => parseFeedbackVote({ vote: "meh" })).toThrow(ValidationError);
    expect(() => parseFeedbackVote({})).toThrow(ValidationError);
    expect(() => parseFeedbackVote({ vote: "up", note: "x" })).toThrow(ValidationError);
  });
});

describe("route registration", () => {
  test("registers the vote, take-back and own-votes routes", () => {
    const entries = createAgentMessageFeedbackRouteEntries({
      pool: {} as PgPool,
      withAuth: (handler) => (req) => handler(req, {} as never),
    });
    const routes = entries.map((entry) => `${[entry.method].flat().join(",")} ${entry.path}`);
    expect(routes).toEqual([
      "PUT /agent/messages/:id(uuid)/feedback",
      "DELETE /agent/messages/:id(uuid)/feedback",
      "GET /agent/tasks/:taskId(uuid)/feedback",
    ]);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
  });
});

describe("voting", () => {
  test("stores the vote under the voter with the reply's kind read from the stored message", async () => {
    const { pool, calls } = fakePool(ownChat);
    const res = await createAgentMessageFeedbackHandlers(pool).put(body({ vote: "down" }), ctx(), MESSAGE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message_id: MESSAGE, vote: "down" });
    const write = calls.at(-1);
    expect(write?.sql).toContain("ON CONFLICT (message_id, user_id)");
    expect(write?.params).toEqual([MESSAGE, "voter-1", "down", "website"]);
  });

  test("a vote that names a kind of its own is refused before anything is read", async () => {
    const { pool, calls } = fakePool(ownChat);
    await expect(
      createAgentMessageFeedbackHandlers(pool).put(body({ vote: "up", result_kind: "image" }), ctx(), MESSAGE),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  test("a missing reply, and a reply with no result card, are not found", async () => {
    await expect(
      createAgentMessageFeedbackHandlers(fakePool([]).pool).put(body({ vote: "up" }), ctx(), MESSAGE),
    ).rejects.toMatchObject({ statusCode: 404 });
    const plain = fakePool([
      [/role = 'assistant'/, [{ session_id: "sess-1", content: { type: "message", role: "assistant", text: "Hi" } }]],
    ]);
    await expect(
      createAgentMessageFeedbackHandlers(plain.pool).put(body({ vote: "up" }), ctx(), MESSAGE),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(plain.calls.some((call) => call.sql.includes("INSERT"))).toBe(false);
  });

  test("someone who cannot edit that chat gets a 404 and nothing is saved", async () => {
    const { pool, calls } = fakePool([
      ownChat[0] as [RegExp, unknown[]],
      [/FROM agent_sessions s/, [{ created_by: "other-user", team_id: "team-b", project_id: null }]],
    ]);
    await expect(
      createAgentMessageFeedbackHandlers(pool).put(body({ vote: "up" }), ctx({ teamId: "team-a" }), MESSAGE),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(calls.some((call) => call.sql.includes("INSERT"))).toBe(false);
  });

  test("taking a vote back deletes only the voter's own row", async () => {
    const { pool, calls } = fakePool(ownChat);
    const res = await createAgentMessageFeedbackHandlers(pool).remove(body({}, "DELETE"), ctx(), MESSAGE);
    expect(await res.json()).toEqual({ message_id: MESSAGE, vote: null });
    const write = calls.at(-1);
    expect(write?.sql).toContain("DELETE FROM agent_message_feedback");
    expect(write?.params).toEqual([MESSAGE, "voter-1"]);
  });
});

describe("own votes in a chat", () => {
  test("lists the caller's votes for the chat after the task view gate", async () => {
    const { pool, calls } = fakePool([
      [/FROM tasks/, [{ id: TASK, created_by: "voter-1", team_id: null, project_id: null }]],
      [/FROM agent_message_feedback/, [{ message_id: MESSAGE, vote: "up" }]],
    ]);
    const res = await createAgentMessageFeedbackHandlers(pool).listForTask(
      new Request("http://test/agent/tasks/t/feedback"),
      ctx(),
      TASK,
    );
    expect(await res.json()).toEqual({ votes: [{ message_id: MESSAGE, vote: "up" }] });
    expect(calls.at(-1)?.params).toEqual([TASK, "voter-1"]);
  });
});
