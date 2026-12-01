import { describe, expect, test } from "bun:test";
import { resolveAgentTurnContext } from "../agent-turn-author.ts";

const TASK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MESSAGE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const AUTHOR_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const TASK_CREATOR_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

function poolWithRow(row: unknown, onQuery?: (sql: string, params: unknown[]) => void) {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      onQuery?.(sql, params);
      return { rows: row === undefined ? [] : [row] };
    },
  };
}

async function resolveAgentTurnAuthorId(
  pool: unknown,
  input: { taskId: string; messageId?: string | null },
): Promise<string | null> {
  return (await resolveAgentTurnContext(pool as never, input)).authorId;
}

describe("resolveAgentTurnContext author resolution", () => {
  test("a via author never inherits personal authority from the message or task creator", async () => {
    const pool = poolWithRow({
      task_created_by: TASK_CREATOR_ID,
      message_content: {
        author: {
          id: AUTHOR_ID,
          email: "external@example.test",
          name: "External",
          avatarUrl: null,
          via: { grantId: "30000000-0000-4000-8000-000000000003", clientLabel: "Editor (localhost)" },
        },
      },
    });
    const authorId = await resolveAgentTurnAuthorId(pool, { taskId: TASK_ID, messageId: MESSAGE_ID });

    expect(authorId).toBeNull();
  });
  test("prefers the server-set author on the message that started this turn", async () => {
    const pool = poolWithRow({
      task_created_by: TASK_CREATOR_ID,
      message_content: { type: "message", role: "user", author: { id: AUTHOR_ID, email: "a@test.local" } },
    });

    await expect(resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID })).resolves.toBe(
      AUTHOR_ID,
    );
  });

  test("parses the content JSON when the driver hands back a string", async () => {
    const pool = poolWithRow({
      task_created_by: TASK_CREATOR_ID,
      message_content: JSON.stringify({ type: "message", role: "user", author: { id: AUTHOR_ID } }),
    });

    await expect(resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID })).resolves.toBe(
      AUTHOR_ID,
    );
  });

  test("falls back to the task creator for a detached message that carries no author", async () => {
    const pool = poolWithRow({
      task_created_by: TASK_CREATOR_ID,
      message_content: { type: "message", role: "user", detached: true },
    });

    await expect(resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID })).resolves.toBe(
      TASK_CREATOR_ID,
    );
  });

  test("falls back to the task creator when the turn names no message", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const pool = poolWithRow({ task_created_by: TASK_CREATOR_ID, message_content: null }, (sql, params) =>
      seen.push({ sql, params }),
    );

    await expect(resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID })).resolves.toBe(TASK_CREATOR_ID);
    expect(seen[0]?.params).toEqual([TASK_ID, null]);
  });

  test("ignores a non-UUID author id and an author that is not an object", async () => {
    for (const author of ["not-a-uuid", { id: 42 }, "someone", null]) {
      const pool = poolWithRow({
        task_created_by: TASK_CREATOR_ID,
        message_content: { type: "message", role: "user", author },
      });
      await expect(resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID })).resolves.toBe(
        TASK_CREATOR_ID,
      );
    }
  });

  test("returns null when neither an author nor a task creator exists", async () => {
    const pool = poolWithRow({ task_created_by: null, message_content: null });

    await expect(
      resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID }),
    ).resolves.toBeNull();
  });

  test("returns null when the task row is missing", async () => {
    const pool = poolWithRow(undefined);

    await expect(
      resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID }),
    ).resolves.toBeNull();
  });

  test("never sends a malformed message id to Postgres", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const pool = poolWithRow({ task_created_by: TASK_CREATOR_ID, message_content: null }, (sql, params) =>
      seen.push({ sql, params }),
    );

    await expect(resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: "nope" })).resolves.toBe(
      TASK_CREATOR_ID,
    );
    expect(seen[0]?.params).toEqual([TASK_ID, null]);
  });

  test("fails open with null when the lookup throws", async () => {
    const pool = {
      query: async () => {
        throw new Error("connection reset");
      },
    };

    await expect(
      resolveAgentTurnAuthorId(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID }),
    ).resolves.toBeNull();
  });
});

describe("resolveAgentTurnContext", () => {
  test("returns the author and the well-formed apps mentioned on the message", async () => {
    const pool = poolWithRow({
      task_created_by: TASK_CREATOR_ID,
      message_content: {
        type: "message",
        role: "user",
        author: { id: AUTHOR_ID },
        apps: [
          { installationId: "22222222-2222-4222-8222-222222222222", slug: "docs", displayName: "Docs" },
          { installationId: "not-a-uuid", slug: "bad", displayName: "Bad" },
          { slug: "missing-id", displayName: "Missing" },
          "garbage",
        ],
      },
    });

    await expect(resolveAgentTurnContext(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID })).resolves.toEqual({
      authorId: AUTHOR_ID,
      mentionedApps: [{ installationId: "22222222-2222-4222-8222-222222222222", slug: "docs", displayName: "Docs" }],
    });
  });

  test("returns no apps when the envelope has none", async () => {
    const pool = poolWithRow({
      task_created_by: TASK_CREATOR_ID,
      message_content: { type: "message", role: "user", author: { id: AUTHOR_ID } },
    });

    await expect(resolveAgentTurnContext(pool as never, { taskId: TASK_ID, messageId: MESSAGE_ID })).resolves.toEqual({
      authorId: AUTHOR_ID,
      mentionedApps: [],
    });
  });
});
