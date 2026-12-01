import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { type ChatScopeRow, isSharedChat, resolveTurnAudience } from "../app-chat-access.ts";

const AUTHOR = "11111111-1111-4111-8111-111111111111";
const SCOPE: ChatScopeRow = {
  task_id: "22222222-2222-4222-8222-222222222222",
  project_id: "33333333-3333-4333-8333-333333333333",
  team_id: "44444444-4444-4444-8444-444444444444",
};

describe("isSharedChat", () => {
  test("fails closed when scope or author is missing", async () => {
    const pool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
    const log = { warn: () => {} };

    expect(await isSharedChat(pool, null, AUTHOR, log)).toBe(true);
    expect(await isSharedChat(pool, SCOPE, null, log)).toBe(true);
  });

  test("fails closed and logs only the error name when audience lookup throws", async () => {
    const pool = {
      query: async () => {
        throw new TypeError("customer-shaped detail must stay private");
      },
    } as unknown as PgPool;
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const log = { warn: (message: string, fields?: Record<string, unknown>) => warnings.push({ message, fields }) };

    expect(await isSharedChat(pool, SCOPE, AUTHOR, log)).toBe(true);
    expect(warnings).toEqual([
      { message: "chat audience unavailable; treating chat as shared", fields: { error: "TypeError" } },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("customer-shaped detail");
  });

  test("recognizes a one-person audience", async () => {
    const pool = { query: async () => ({ rows: [{ user_id: AUTHOR }] }) } as unknown as PgPool;
    expect(await isSharedChat(pool, SCOPE, AUTHOR, { warn: () => {} })).toBe(false);
  });
});

describe("resolveTurnAudience", () => {
  const SESSION = "55555555-5555-4555-8555-555555555555";
  const MESSAGE = "66666666-6666-4666-8666-666666666666";
  const MEMBER = "77777777-7777-4777-8777-777777777777";

  /** A chat message `author` sent, in a project whose audience is `audience`. */
  function chatPool(options: { author: string | null; audience: string[]; name?: string | null }) {
    return {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions s JOIN tasks t")) return { rows: [SCOPE] };
        if (sql.includes("FROM agent_messages am")) {
          return {
            rows: [
              {
                id: MESSAGE,
                session_id: SESSION,
                task_id: SCOPE.task_id,
                role: "user",
                message_type: "message",
                content: {
                  type: "message",
                  role: "user",
                  ...(options.author ? { author: { id: options.author } } : {}),
                },
                schedule_owner: null,
              },
            ],
          };
        }
        if (sql.includes("SELECT 1 FROM users")) return { rows: [{}], rowCount: 1 };
        if (sql.includes("SELECT name FROM users")) return { rows: [{ name: options.name ?? null }] };
        return { rows: options.audience.map((user_id) => ({ user_id })) };
      },
    } as unknown as PgPool;
  }
  const turn = { sessionId: SESSION, messageId: MESSAGE };
  const log = { warn: () => {} };

  test("a chat a teammate can open is shared and names its author for the marks", async () => {
    const pool = chatPool({ author: AUTHOR, audience: [AUTHOR, MEMBER], name: "  Alex Rivera " });
    expect(await resolveTurnAudience(pool, turn, log)).toEqual({
      sharedChat: true,
      authorId: AUTHOR,
      ownerName: "Alex Rivera",
    });
  });

  test("a chat only its author can open is not shared", async () => {
    const pool = chatPool({ author: AUTHOR, audience: [AUTHOR], name: "Alex" });
    expect(await resolveTurnAudience(pool, turn, log)).toEqual({
      sharedChat: false,
      authorId: AUTHOR,
      ownerName: null,
    });
  });

  test("a turn without a resolvable author is shared and names nobody", async () => {
    const pool = chatPool({ author: null, audience: [MEMBER] });
    expect(await resolveTurnAudience(pool, turn, log)).toEqual({ sharedChat: true, authorId: null, ownerName: null });
  });

  test("a failed name lookup keeps the real audience verdict", async () => {
    const base = chatPool({ author: AUTHOR, audience: [AUTHOR, MEMBER] });
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("SELECT name FROM users")) throw new Error("down");
        return (base as unknown as { query: (s: string, p?: unknown[]) => Promise<unknown> }).query(sql, params);
      },
    } as unknown as PgPool;
    expect(await resolveTurnAudience(pool, turn, log)).toEqual({ sharedChat: true, authorId: AUTHOR, ownerName: null });
  });

  test("a failed lookup fails closed", async () => {
    const pool = {
      query: async () => {
        throw new Error("down");
      },
    } as unknown as PgPool;
    expect(await resolveTurnAudience(pool, turn, log)).toEqual({ sharedChat: true, authorId: null, ownerName: null });
  });
});
