/**
 * Tests for forum comment edit/delete endpoints.
 * Uses a mock DB pool to assert ownership authorization and SQL wiring.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "../middleware/auth.ts";
import { createForumHandlers } from "../routes/forum.ts";

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const POST_ID = "33333333-3333-4333-8333-333333333333";
const COMMENT_ID = "44444444-4444-4444-8444-444444444444";

function ctxFor(userId: string, userRole: "user" | "admin" = "user"): AuthContext {
  return {
    userId,
    email: `${userId}@test.com`,
    name: "Tester",
    userRole,
    sessionToken: "tok",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function postRow() {
  return {
    id: POST_ID,
    title: "Feature voting",
    body: "Let users vote.",
    kind: "request",
    status: "open",
    created_by: OWNER_ID,
    author_name: "Owner",
    author_avatar_url: null,
    created_at: "2026-06-05T12:00:00Z",
    updated_at: "2026-06-05T12:00:00Z",
    upvote_count: 0,
    comment_count: 0,
    upvoted_by_me: false,
    latest_comment_at: null,
  };
}

function createMockPool(commentOwner: string | null | undefined) {
  const calls: { text: string; values?: unknown[] }[] = [];
  return {
    calls,
    async query<T>(text: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
      calls.push({ text, values });
      // Ownership lookup for a comment.
      if (text.includes("SELECT created_by, post_id")) {
        if (commentOwner === undefined) return { rows: [], rowCount: 0 };
        return { rows: [{ created_by: commentOwner, post_id: POST_ID } as T], rowCount: 1 };
      }
      // loadPosts: parent post row.
      if (text.includes("FROM forum_posts p")) {
        return { rows: [postRow() as T], rowCount: 1 };
      }
      // loadPosts: comment + attachment fan-out.
      if (text.includes("FROM forum_comments c") || text.includes("FROM forum_attachments")) {
        return { rows: [], rowCount: 0 };
      }
      // UPDATE / DELETE no-ops.
      return { rows: [], rowCount: 0 };
    },
  };
}

function jsonRequest(method: string, body?: unknown): Request {
  return new Request("http://test/api/forum/comments/x", {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("forum comment edit/delete", () => {
  test("owner can update their comment", async () => {
    const pool = createMockPool(OWNER_ID);
    const handlers = createForumHandlers(pool as never);
    const res = await handlers.handleUpdateComment(
      jsonRequest("PATCH", { body: "Edited" }),
      ctxFor(OWNER_ID),
      COMMENT_ID,
    );
    expect(res.status).toBe(200);
    const update = pool.calls.find((c) => c.text.includes("UPDATE forum_comments SET body"));
    expect(update?.values).toEqual(["Edited", COMMENT_ID]);
  });

  test("admin can update another user's comment", async () => {
    const pool = createMockPool(OTHER_ID);
    const handlers = createForumHandlers(pool as never);
    const res = await handlers.handleUpdateComment(
      jsonRequest("PATCH", { body: "Moderated" }),
      ctxFor(OWNER_ID, "admin"),
      COMMENT_ID,
    );
    expect(res.status).toBe(200);
  });

  test("non-owner non-admin cannot update", async () => {
    const pool = createMockPool(OTHER_ID);
    const handlers = createForumHandlers(pool as never);
    await expect(
      handlers.handleUpdateComment(jsonRequest("PATCH", { body: "Hijack" }), ctxFor(OWNER_ID), COMMENT_ID),
    ).rejects.toThrow(/owner/i);
    expect(pool.calls.some((c) => c.text.includes("UPDATE forum_comments"))).toBe(false);
  });

  test("missing comment throws not found", async () => {
    const pool = createMockPool(undefined);
    const handlers = createForumHandlers(pool as never);
    await expect(handlers.handleDeleteComment(jsonRequest("DELETE"), ctxFor(OWNER_ID), COMMENT_ID)).rejects.toThrow();
  });

  test("owner can delete their comment", async () => {
    const pool = createMockPool(OWNER_ID);
    const handlers = createForumHandlers(pool as never);
    const res = await handlers.handleDeleteComment(jsonRequest("DELETE"), ctxFor(OWNER_ID), COMMENT_ID);
    expect(res.status).toBe(200);
    const del = pool.calls.find((c) => c.text.includes("DELETE FROM forum_comments WHERE id"));
    expect(del?.values).toEqual([COMMENT_ID]);
  });

  test("empty body is rejected", async () => {
    const pool = createMockPool(OWNER_ID);
    const handlers = createForumHandlers(pool as never);
    await expect(
      handlers.handleUpdateComment(jsonRequest("PATCH", { body: "   " }), ctxFor(OWNER_ID), COMMENT_ID),
    ).rejects.toThrow();
  });
});
