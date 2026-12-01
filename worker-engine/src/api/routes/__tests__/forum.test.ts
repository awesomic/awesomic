import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchAdapter } from "@/__tests__/in-process-fetch.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createServer } from "@/api/server.ts";
import { resetProjectsConfigForTesting } from "@/config/projects-config.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, ValidationError } from "@/shared/index.ts";
import { resetStorageDriverForTesting } from "@/storage/index.ts";
import { createForumHandlers } from "../forum.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

interface FakePost {
  id: string;
  title: string;
  body: string;
  kind: "issue" | "request" | "showcase" | "question";
  status: "open" | "planned" | "done";
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface FakeComment {
  id: string;
  post_id: string;
  body: string;
  created_by: string | null;
  created_at: string;
}

interface FakeAttachment {
  id: string;
  post_id: string | null;
  comment_id: string | null;
  uploaded_by: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  created_at: string;
}

function ctx(userId = USER_ID): AuthContext {
  return {
    userId,
    email: "u@example.com",
    name: "Ada",
    userRole: "user",
    sessionToken: "token",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function jsonReq(body: unknown, path = "http://test/forum/posts") {
  return new Request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makePool(seed?: {
  posts?: FakePost[];
  comments?: FakeComment[];
  votes?: Array<[string, string]>;
  commentVotes?: Array<[string, string]>;
  attachments?: FakeAttachment[];
}) {
  const posts = [...(seed?.posts ?? [])];
  const comments = [...(seed?.comments ?? [])];
  const attachments = [...(seed?.attachments ?? [])];
  const votes = new Set((seed?.votes ?? []).map(([postId, userId]) => `${postId}:${userId}`));
  const commentVotes = new Set((seed?.commentVotes ?? []).map(([commentId, userId]) => `${commentId}:${userId}`));
  const calls: { sql: string; params: unknown[] }[] = [];
  const userName = (userId: string | null) => (userId === OTHER_ID ? "Grace" : userId === USER_ID ? "Ada" : null);

  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });

      if (sql.includes("INSERT INTO forum_posts")) {
        const id = `33333333-3333-4333-8333-${String(posts.length + 1).padStart(12, "0")}`;
        posts.push({
          id,
          title: params[0] as string,
          body: params[1] as string,
          kind: params[2] as "issue" | "request" | "showcase" | "question",
          status: "open",
          created_by: params[3] as string,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        });
        return { rows: [{ id }] };
      }

      if (sql.includes("FROM sessions s")) {
        return {
          rows: [
            {
              user_id: USER_ID,
              email: "u@example.com",
              name: "Ada",
              avatar_url: null,
              user_role: "user",
              team_id: null,
              team_name: null,
              team_role: null,
            },
          ],
        };
      }

      if (sql.includes("INSERT INTO forum_comments")) {
        comments.push({
          id: `44444444-4444-4444-8444-${String(comments.length + 1).padStart(12, "0")}`,
          post_id: params[0] as string,
          body: params[1] as string,
          created_by: params[2] as string,
          created_at: "2026-06-05T12:01:00Z",
        });
        return { rows: [] };
      }

      if (sql.includes("SELECT created_by") && sql.includes("FROM forum_posts")) {
        return { rows: posts.filter((post) => post.id === params[0]).map((post) => ({ created_by: post.created_by })) };
      }

      if (sql.includes("SELECT created_by, post_id") && sql.includes("FROM forum_comments")) {
        return {
          rows: comments
            .filter((comment) => comment.id === params[0])
            .map((comment) => ({ created_by: comment.created_by, post_id: comment.post_id })),
        };
      }

      if (sql.includes("UPDATE forum_posts") && sql.includes("SET status")) {
        const post = posts.find((candidate) => candidate.id === params[1]);
        if (post) post.status = params[0] as "open" | "planned" | "done";
        return { rows: [], rowCount: post ? 1 : 0 };
      }

      if (sql.includes("UPDATE forum_posts")) {
        const post = posts.find((candidate) => candidate.id === params[3]);
        if (post) {
          post.title = params[0] as string;
          post.body = params[1] as string;
          post.kind = params[2] as "issue" | "request" | "showcase" | "question";
          post.updated_at = "2026-06-05T12:03:00Z";
        }
        return { rows: [] };
      }

      if (sql.includes("SELECT storage_key") && sql.includes("FROM forum_attachments")) {
        return {
          rows: attachments
            .filter((attachment) => attachment.post_id === params[0])
            .map((attachment) => ({ storage_key: attachment.storage_key })),
        };
      }

      if (sql.includes("DELETE FROM forum_posts")) {
        const postIndex = posts.findIndex((post) => post.id === params[0]);
        if (postIndex >= 0) posts.splice(postIndex, 1);
        for (let index = comments.length - 1; index >= 0; index -= 1) {
          if (comments[index]?.post_id === params[0]) comments.splice(index, 1);
        }
        for (let index = attachments.length - 1; index >= 0; index -= 1) {
          if (attachments[index]?.post_id === params[0]) attachments.splice(index, 1);
        }
        return { rows: [] };
      }

      if (sql.includes("INSERT INTO forum_post_votes")) {
        votes.add(`${params[0]}:${params[1]}`);
        return { rows: [] };
      }

      if (sql.includes("INSERT INTO forum_comment_votes")) {
        commentVotes.add(`${params[0]}:${params[1]}`);
        return { rows: [] };
      }

      if (sql.includes("SELECT post_id") && sql.includes("FROM forum_comments")) {
        return {
          rows: comments.filter((comment) => comment.id === params[0]).map((comment) => ({ post_id: comment.post_id })),
        };
      }

      if (sql.includes("SELECT COUNT(*) AS count FROM forum_attachments WHERE comment_id")) {
        return { rows: [{ count: attachments.filter((attachment) => attachment.comment_id === params[0]).length }] };
      }

      if (sql.includes("SELECT COUNT(*) AS count FROM forum_attachments")) {
        return { rows: [{ count: attachments.filter((attachment) => attachment.post_id === params[0]).length }] };
      }

      if (sql.includes("INSERT INTO forum_attachments") && sql.includes("comment_id")) {
        attachments.push({
          id: params[0] as string,
          post_id: null,
          comment_id: params[1] as string,
          uploaded_by: params[2] as string,
          file_name: params[3] as string,
          mime_type: params[4] as string,
          size_bytes: params[5] as number,
          storage_key: params[6] as string,
          created_at: "2026-06-05T12:02:00Z",
        });
        return { rows: [] };
      }

      if (sql.includes("INSERT INTO forum_attachments")) {
        attachments.push({
          id: params[0] as string,
          post_id: params[1] as string,
          comment_id: null,
          uploaded_by: params[2] as string,
          file_name: params[3] as string,
          mime_type: params[4] as string,
          size_bytes: params[5] as number,
          storage_key: params[6] as string,
          created_at: "2026-06-05T12:02:00Z",
        });
        return { rows: [] };
      }

      if (sql.includes("DELETE FROM forum_post_votes")) {
        votes.delete(`${params[0]}:${params[1]}`);
        return { rows: [] };
      }

      if (sql.includes("DELETE FROM forum_comment_votes")) {
        commentVotes.delete(`${params[0]}:${params[1]}`);
        return { rows: [] };
      }

      if (sql.includes("FROM forum_posts p")) {
        const currentUserId = params[0] as string;
        const onlyPostId = params[1] as string | undefined;
        const rows = posts
          .filter((post) => (onlyPostId ? post.id === onlyPostId : true))
          .map((post) => {
            const postComments = comments.filter((comment) => comment.post_id === post.id);
            const postVotes = [...votes].filter((vote) => vote.startsWith(`${post.id}:`));
            return {
              ...post,
              author_name: userName(post.created_by),
              author_avatar_url: post.created_by ? `/api/users/${post.created_by}/avatar` : null,
              upvote_count: postVotes.length,
              comment_count: postComments.length,
              upvoted_by_me: votes.has(`${post.id}:${currentUserId}`),
              latest_comment_at: postComments.at(-1)?.created_at ?? null,
            };
          });
        return { rows };
      }

      if (sql.includes("FROM forum_comments c")) {
        const ids = params[0] as string[];
        const currentUserId = params[1] as string;
        return {
          rows: comments
            .filter((comment) => ids.includes(comment.post_id))
            .map((comment) => {
              const votesForComment = [...commentVotes].filter((vote) => vote.startsWith(`${comment.id}:`));
              return {
                ...comment,
                author_name: userName(comment.created_by),
                author_avatar_url: comment.created_by ? `/api/users/${comment.created_by}/avatar` : null,
                upvote_count: votesForComment.length,
                upvoted_by_me: commentVotes.has(`${comment.id}:${currentUserId}`),
              };
            }),
        };
      }

      if (sql.includes("FROM forum_attachments") && sql.includes("post_id = ANY")) {
        const ids = params[0] as string[];
        return {
          rows: attachments.filter((attachment) => attachment.post_id !== null && ids.includes(attachment.post_id)),
        };
      }

      if (sql.includes("FROM forum_attachments") && sql.includes("comment_id = ANY")) {
        const ids = params[0] as string[];
        return {
          rows: attachments.filter(
            (attachment) => attachment.comment_id !== null && ids.includes(attachment.comment_id),
          ),
        };
      }

      if (sql.includes("FROM forum_attachments") && sql.includes("WHERE id = $1")) {
        return { rows: attachments.filter((attachment) => attachment.id === params[0]) };
      }

      return { rows: [] };
    },
  } as unknown as PgPool;

  return { pool, calls };
}

describe("forum route handlers", () => {
  test("creates posts, comments, and idempotent post/comment upvotes", async () => {
    const { pool } = makePool();
    const h = createForumHandlers(pool);

    const created = await h.handleCreatePost(
      jsonReq({ title: " Feature idea ", body: " Add a feedback board ", kind: "request" }),
      ctx(),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { post: { id: string; title: string; upvote_count: number } };
    expect(createdBody.post.title).toBe("Feature idea");
    expect(createdBody.post.upvote_count).toBe(0);

    const postId = createdBody.post.id;
    const commented = await h.handleCreateComment(jsonReq({ body: "I need this too." }), ctx(OTHER_ID), postId);
    const commentedBody = (await commented.json()) as {
      post: { comment_count: number; comments: { id: string; body: string; upvote_count: number }[] };
    };
    expect(commentedBody.post.comment_count).toBe(1);
    expect(commentedBody.post.comments[0]?.body).toBe("I need this too.");
    expect(commentedBody.post.comments[0]?.upvote_count).toBe(0);

    await h.handleUpvote(new Request(`http://test/forum/posts/${postId}/upvote`, { method: "POST" }), ctx(), postId);
    const voted = await h.handleUpvote(
      new Request(`http://test/forum/posts/${postId}/upvote`, { method: "POST" }),
      ctx(),
      postId,
    );
    const votedBody = (await voted.json()) as { post: { upvote_count: number; upvoted_by_me: boolean } };
    expect(votedBody.post.upvote_count).toBe(1);
    expect(votedBody.post.upvoted_by_me).toBe(true);

    const commentId = commentedBody.post.comments[0]?.id ?? "";
    await h.handleUpvoteComment(
      new Request(`http://test/forum/comments/${commentId}/upvote`, { method: "POST" }),
      ctx(),
      commentId,
    );
    const commentVoted = await h.handleUpvoteComment(
      new Request(`http://test/forum/comments/${commentId}/upvote`, { method: "POST" }),
      ctx(),
      commentId,
    );
    const commentVotedBody = (await commentVoted.json()) as {
      post: { comments: Array<{ id: string; upvote_count: number; upvoted_by_me: boolean }> };
    };
    expect(commentVotedBody.post.comments.find((comment) => comment.id === commentId)).toMatchObject({
      upvote_count: 1,
      upvoted_by_me: true,
    });
  });

  test("hydrates post attachments with download URLs", async () => {
    const postId = "33333333-3333-4333-8333-333333333333";
    const attachmentId = "55555555-5555-4555-8555-555555555555";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Screenshot",
          body: "See attached image.",
          kind: "issue",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
      attachments: [
        {
          id: attachmentId,
          post_id: postId,
          comment_id: null,
          uploaded_by: USER_ID,
          file_name: "screen.png",
          mime_type: "image/png",
          size_bytes: 12,
          storage_key: "forum/posts/x/attachments/y/file.png",
          created_at: "2026-06-05T12:02:00Z",
        },
      ],
    });
    const h = createForumHandlers(pool);

    const res = await h.handleListPosts(new Request("http://test/forum/posts"), ctx());
    const body = (await res.json()) as { posts: Array<{ attachments: Array<{ file_name: string; url: string }> }> };

    expect(body.posts[0]?.attachments[0]).toMatchObject({
      file_name: "screen.png",
      url: `/api/forum/attachments/${attachmentId}/download`,
    });
  });

  test("rejects malformed create payload before inserting", async () => {
    const { pool, calls } = makePool();
    const h = createForumHandlers(pool);

    await expect(h.handleCreatePost(jsonReq({ title: "", body: "x", kind: "maybe" }), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(calls.some((call) => call.sql.includes("INSERT INTO forum_posts"))).toBe(false);
  });

  test("accepts showcase and question post kinds", async () => {
    const { pool } = makePool();
    const h = createForumHandlers(pool);

    const showcase = await h.handleCreatePost(
      jsonReq({ title: "Great result", body: "Sharing a generated page.", kind: "showcase" }),
      ctx(),
    );
    const question = await h.handleCreatePost(
      jsonReq({ title: "How does voting work?", body: "Need help understanding the flow.", kind: "question" }),
      ctx(),
    );

    const showcaseBody = (await showcase.json()) as { post: { kind: string } };
    const questionBody = (await question.json()) as { post: { kind: string } };
    expect(showcaseBody.post.kind).toBe("showcase");
    expect(questionBody.post.kind).toBe("question");
  });

  test("lets owners update and delete posts while rejecting other users", async () => {
    const postId = "33333333-3333-4333-8333-333333333333";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Old title",
          body: "Old body",
          kind: "request",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const h = createForumHandlers(pool);

    await expect(
      h.handleUpdatePost(jsonReq({ title: "Nope", body: "Still nope", kind: "issue" }), ctx(OTHER_ID), postId),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const updated = await h.handleUpdatePost(
      jsonReq({ title: " Shared hero ", body: " Look at this file ", kind: "showcase" }),
      ctx(),
      postId,
    );
    const updatedBody = (await updated.json()) as { post: { title: string; body: string; kind: string } };
    expect(updatedBody.post).toMatchObject({ title: "Shared hero", body: "Look at this file", kind: "showcase" });

    const deleted = await h.handleDeletePost(
      new Request(`http://test/forum/posts/${postId}`, { method: "DELETE" }),
      ctx(),
      postId,
    );
    const deletedBody = (await deleted.json()) as { deleted: boolean; post_id: string };
    expect(deletedBody).toEqual({ deleted: true, post_id: postId });

    const listed = await h.handleListPosts(new Request("http://test/forum/posts"), ctx());
    const listedBody = (await listed.json()) as { posts: unknown[] };
    expect(listedBody.posts).toEqual([]);
  });

  test("server mounts GET /forum/posts behind auth", async () => {
    const { pool } = makePool({
      posts: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          title: "Feature voting",
          body: "Let users vote on feature requests.",
          kind: "request",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const srv = createServer({
      pool,
      redis: null as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
    });
    try {
      const fetch = createFetchAdapter(srv);
      const res = await fetch("/forum/posts?sort=popular", {
        headers: { Authorization: "Bearer token" },
      });
      const body = (await res.json()) as { posts: Array<{ title: string }> };
      expect(res.status).toBe(200);
      expect(body.posts[0]?.title).toBe("Feature voting");
    } finally {
      srv.stop();
    }
  });

  test("server mounts PATCH and DELETE /forum/posts/:id behind auth", async () => {
    const postId = "33333333-3333-4333-8333-333333333333";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Draft",
          body: "Before edit.",
          kind: "question",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const srv = createServer({
      pool,
      redis: null as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
    });
    try {
      const fetch = createFetchAdapter(srv);
      const updated = await fetch(`/forum/posts/${postId}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Updated", body: "After edit.", kind: "showcase" }),
      });
      const updatedBody = (await updated.json()) as { post: { title: string; kind: string } };
      expect(updated.status).toBe(200);
      expect(updatedBody.post).toMatchObject({ title: "Updated", kind: "showcase" });

      const deleted = await fetch(`/forum/posts/${postId}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer token" },
      });
      const deletedBody = (await deleted.json()) as { deleted: boolean; post_id: string };
      expect(deleted.status).toBe(200);
      expect(deletedBody).toEqual({ deleted: true, post_id: postId });
    } finally {
      srv.stop();
    }
  });

  test("server mounts POST /forum/posts/:id/attachments behind auth", async () => {
    const oldRoot = process.env.PROJECTS_STORAGE_ROOT;
    const storageRoot = await mkdtemp(join(tmpdir(), "forum-attachments-"));
    process.env.PROJECTS_STORAGE_ROOT = storageRoot;
    resetProjectsConfigForTesting();
    resetStorageDriverForTesting();

    const postId = "33333333-3333-4333-8333-333333333333";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Screenshot",
          body: "See attached image.",
          kind: "issue",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const srv = createServer({
      pool,
      redis: null as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
    });
    try {
      const fetch = createFetchAdapter(srv);
      const res = await fetch(`/forum/posts/${postId}/attachments`, {
        method: "POST",
        headers: { Authorization: "Bearer token", "Content-Type": "image/png", "X-File-Name": "screen.png" },
        body: new Uint8Array([1, 2, 3]),
      });
      const body = (await res.json()) as { post: { attachments: Array<{ file_name: string; mime_type: string }> } };
      expect(res.status).toBe(201);
      expect(body.post.attachments[0]).toMatchObject({ file_name: "screen.png", mime_type: "image/png" });
    } finally {
      srv.stop();
      resetStorageDriverForTesting();
      if (oldRoot === undefined) delete process.env.PROJECTS_STORAGE_ROOT;
      else process.env.PROJECTS_STORAGE_ROOT = oldRoot;
      resetProjectsConfigForTesting();
      await rm(storageRoot, { recursive: true, force: true });
    }
  });

  test("rejects post attachment uploads from anyone but the post owner or an admin", async () => {
    const oldRoot = process.env.PROJECTS_STORAGE_ROOT;
    const storageRoot = await mkdtemp(join(tmpdir(), "forum-attachments-owner-"));
    process.env.PROJECTS_STORAGE_ROOT = storageRoot;
    resetProjectsConfigForTesting();
    resetStorageDriverForTesting();

    const postId = "33333333-3333-4333-8333-333333333333";
    const { pool, calls } = makePool({
      posts: [
        {
          id: postId,
          title: "Someone else's post",
          body: "Mine, not yours.",
          kind: "issue",
          status: "open",
          created_by: OTHER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const h = createForumHandlers(pool);
    const upload = () =>
      new Request(`http://test/forum/posts/${postId}/attachments`, {
        method: "POST",
        headers: { "Content-Type": "image/png", "X-File-Name": "x.png" },
        body: new Uint8Array([1, 2, 3]),
      });
    try {
      await expect(h.handleUploadAttachment(upload(), ctx(USER_ID), postId)).rejects.toBeInstanceOf(ForbiddenError);
      expect(calls.some((call) => call.sql.includes("INSERT INTO forum_attachments"))).toBe(false);

      const adminCtx: AuthContext = { ...ctx(USER_ID), userRole: "admin" };
      const res = await h.handleUploadAttachment(upload(), adminCtx, postId);
      expect(res.status).toBe(201);
    } finally {
      resetStorageDriverForTesting();
      if (oldRoot === undefined) delete process.env.PROJECTS_STORAGE_ROOT;
      else process.env.PROJECTS_STORAGE_ROOT = oldRoot;
      resetProjectsConfigForTesting();
      await rm(storageRoot, { recursive: true, force: true });
    }
  });

  test("lets admins set post status while rejecting non-admins and bad values", async () => {
    const postId = "33333333-3333-4333-8333-333333333333";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Bug report",
          body: "Something is broken.",
          kind: "issue",
          status: "open",
          created_by: OTHER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const h = createForumHandlers(pool);
    const adminCtx: AuthContext = { ...ctx(USER_ID), userRole: "admin" };

    await expect(h.handleUpdatePostStatus(jsonReq({ status: "done" }), ctx(USER_ID), postId)).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    await expect(h.handleUpdatePostStatus(jsonReq({ status: "resolved" }), adminCtx, postId)).rejects.toBeInstanceOf(
      ValidationError,
    );

    const resolved = await h.handleUpdatePostStatus(jsonReq({ status: "done" }), adminCtx, postId);
    const resolvedBody = (await resolved.json()) as { post: { status: string } };
    expect(resolvedBody.post.status).toBe("done");
  });

  test("sinks resolved posts to the bottom in every sort mode", async () => {
    const { pool, calls } = makePool({
      posts: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          title: "Open",
          body: "Still open.",
          kind: "request",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
    });
    const h = createForumHandlers(pool);

    await h.handleListPosts(new Request("http://test/forum/posts?sort=new"), ctx());
    await h.handleListPosts(new Request("http://test/forum/posts?sort=popular"), ctx());

    const listQueries = calls.filter((call) => call.sql.includes("FROM forum_posts p"));
    expect(listQueries.length).toBeGreaterThanOrEqual(2);
    for (const call of listQueries) {
      expect(call.sql).toContain("ORDER BY (p.status = 'done') ASC");
    }
  });

  test("server mounts POST /forum/comments/:id/attachments behind auth (owner only)", async () => {
    const oldRoot = process.env.PROJECTS_STORAGE_ROOT;
    const storageRoot = await mkdtemp(join(tmpdir(), "forum-comment-attachments-"));
    process.env.PROJECTS_STORAGE_ROOT = storageRoot;
    resetProjectsConfigForTesting();
    resetStorageDriverForTesting();

    const postId = "33333333-3333-4333-8333-333333333333";
    const commentId = "44444444-4444-4444-8444-444444444444";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Bug",
          body: "See attached.",
          kind: "issue",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
      comments: [
        {
          id: commentId,
          post_id: postId,
          body: "Here is a screenshot.",
          created_by: USER_ID,
          created_at: "2026-06-05T12:01:00Z",
        },
      ],
    });
    const srv = createServer({
      pool,
      redis: null as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
    });
    try {
      const fetch = createFetchAdapter(srv);
      const res = await fetch(`/forum/comments/${commentId}/attachments`, {
        method: "POST",
        headers: { Authorization: "Bearer token", "Content-Type": "image/png", "X-File-Name": "reply.png" },
        body: new Uint8Array([4, 5, 6]),
      });
      const body = (await res.json()) as {
        post: { comments: Array<{ id: string; attachments: Array<{ file_name: string; mime_type: string }> }> };
      };
      expect(res.status).toBe(201);
      const comment = body.post.comments.find((c) => c.id === commentId);
      expect(comment?.attachments[0]).toMatchObject({ file_name: "reply.png", mime_type: "image/png" });
    } finally {
      srv.stop();
      resetStorageDriverForTesting();
      if (oldRoot === undefined) delete process.env.PROJECTS_STORAGE_ROOT;
      else process.env.PROJECTS_STORAGE_ROOT = oldRoot;
      resetProjectsConfigForTesting();
      await rm(storageRoot, { recursive: true, force: true });
    }
  });

  test("server mounts POST /forum/comments/:id/upvote behind auth", async () => {
    const postId = "33333333-3333-4333-8333-333333333333";
    const commentId = "44444444-4444-4444-8444-444444444444";
    const { pool } = makePool({
      posts: [
        {
          id: postId,
          title: "Feature voting",
          body: "Let users vote on comments.",
          kind: "request",
          status: "open",
          created_by: USER_ID,
          created_at: "2026-06-05T12:00:00Z",
          updated_at: "2026-06-05T12:00:00Z",
        },
      ],
      comments: [
        {
          id: commentId,
          post_id: postId,
          body: "Useful detail.",
          created_by: OTHER_ID,
          created_at: "2026-06-05T12:01:00Z",
        },
      ],
    });
    const srv = createServer({
      pool,
      redis: null as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
    });
    try {
      const fetch = createFetchAdapter(srv);
      const res = await fetch(`/forum/comments/${commentId}/upvote`, {
        method: "POST",
        headers: { Authorization: "Bearer token" },
      });
      const body = (await res.json()) as { post: { comments: Array<{ id: string; upvote_count: number }> } };
      expect(res.status).toBe(200);
      expect(body.post.comments.find((comment) => comment.id === commentId)?.upvote_count).toBe(1);
    } finally {
      srv.stop();
    }
  });
});
