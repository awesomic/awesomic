import { afterEach, describe, expect, it, mock } from "bun:test";
import * as v from "valibot";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { snakeToCamel } from "../case";
import { ApiError } from "../client";
import {
  buildForumPostsPath,
  createForumComment,
  createForumPost,
  deleteForumComment,
  deleteForumPost,
  ForumAttachmentSchema,
  ForumPostSchema,
  listForumPosts,
  removeForumCommentUpvote,
  updateForumComment,
  updateForumPost,
  updateForumPostStatus,
  uploadForumAttachment,
  uploadForumCommentAttachment,
  upvoteForumComment,
  upvoteForumPost,
} from "../forum";

installStoragePolyfills();

function rawPost(overrides: Record<string, unknown> = {}) {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    title: "Feature voting",
    body: "Let users vote on feature requests.",
    kind: "request",
    status: "open",
    created_by: "11111111-1111-4111-8111-111111111111",
    author_name: "Ada",
    author_avatar_url: null,
    created_at: "2026-06-05T12:00:00Z",
    updated_at: "2026-06-05T12:00:00Z",
    upvote_count: 3,
    comment_count: 1,
    upvoted_by_me: false,
    latest_comment_at: "2026-06-05T12:01:00Z",
    attachments: [],
    comments: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        post_id: "33333333-3333-4333-8333-333333333333",
        body: "Same need here.",
        created_by: "22222222-2222-4222-8222-222222222222",
        author_name: "Grace",
        author_avatar_url: null,
        created_at: "2026-06-05T12:01:00Z",
        upvote_count: 4,
        upvoted_by_me: true,
        attachments: [],
      },
    ],
    ...overrides,
  };
}

function mockFetch(responseBody: unknown, status = 200) {
  const capture: {
    value: {
      url: string;
      method?: string;
      body: BodyInit | Record<string, unknown> | null;
      headers?: HeadersInit;
    } | null;
  } = {
    value: null,
  };
  const fn = mock((url: string, init?: RequestInit) => {
    const rawBody = init?.body ?? null;
    capture.value = {
      url,
      method: init?.method,
      body: typeof rawBody === "string" ? (JSON.parse(rawBody) as Record<string, unknown>) : rawBody,
      headers: init?.headers,
    };
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(responseBody),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return {
    get capture() {
      return capture.value;
    },
    fetchMock: fn,
  };
}

describe("forum API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
  });

  it("builds sort query with snake-free public params", () => {
    expect(buildForumPostsPath({ sort: "popular" })).toBe("/forum/posts?sort=popular");
    expect(buildForumPostsPath()).toBe("/forum/posts");
  });

  it("validates post rows after API case conversion", () => {
    expect(v.safeParse(ForumPostSchema, snakeToCamel(rawPost())).success).toBe(true);
    expect(v.safeParse(ForumPostSchema, snakeToCamel(rawPost({ kind: "showcase" }))).success).toBe(true);
    expect(v.safeParse(ForumPostSchema, snakeToCamel(rawPost({ kind: "question" }))).success).toBe(true);
    expect(v.safeParse(ForumPostSchema, snakeToCamel(rawPost({ kind: "idea" }))).success).toBe(false);
    expect(
      v.safeParse(
        ForumAttachmentSchema,
        snakeToCamel({
          id: "55555555-5555-4555-8555-555555555555",
          post_id: "33333333-3333-4333-8333-333333333333",
          comment_id: null,
          uploaded_by: "11111111-1111-4111-8111-111111111111",
          file_name: "screen.png",
          mime_type: "image/png",
          size_bytes: 123,
          created_at: "2026-06-05T12:02:00Z",
          url: "/api/forum/attachments/55555555-5555-4555-8555-555555555555/download",
        }),
      ).success,
    ).toBe(true);
    expect(
      v.safeParse(
        ForumAttachmentSchema,
        snakeToCamel({
          id: "66666666-6666-4666-8666-666666666666",
          post_id: null,
          comment_id: "44444444-4444-4444-8444-444444444444",
          uploaded_by: "11111111-1111-4111-8111-111111111111",
          file_name: "reply.png",
          mime_type: "image/png",
          size_bytes: 321,
          created_at: "2026-06-05T12:03:00Z",
          url: "/api/forum/attachments/66666666-6666-4666-8666-666666666666/download",
        }),
      ).success,
    ).toBe(true);
  });

  it("lists posts through the forum endpoint", async () => {
    const h = mockFetch({ posts: [rawPost()] });
    globalThis.fetch = h.fetchMock;

    const result = await listForumPosts({ sort: "popular" });

    expect(result.posts[0]?.upvoteCount).toBe(3);
    expect(result.posts[0]?.comments[0]?.authorName).toBe("Grace");
    expect(result.posts[0]?.comments[0]?.upvoteCount).toBe(4);
    expect(h.capture?.url).toBe("/api/forum/posts?sort=popular");
  });

  it("creates posts and comments with camelCase body converted at the boundary", async () => {
    const create = mockFetch({ post: rawPost({ title: "Bug", kind: "issue" }) });
    globalThis.fetch = create.fetchMock;
    const post = await createForumPost({ title: "Bug", body: "Broken flow", kind: "issue" });
    expect(post.kind).toBe("issue");
    expect(create.capture?.method).toBe("POST");
    expect(create.capture?.body).toMatchObject({ title: "Bug", body: "Broken flow", kind: "issue" });

    const comment = mockFetch({ post: rawPost({ comment_count: 2 }) });
    globalThis.fetch = comment.fetchMock;
    await createForumComment("33333333-3333-4333-8333-333333333333", { body: "Confirmed" });
    expect(comment.capture?.url).toBe("/api/forum/posts/33333333-3333-4333-8333-333333333333/comments");
    expect(comment.capture?.body).toEqual({ body: "Confirmed" });
  });

  it("updates and deletes posts through post item endpoints", async () => {
    const update = mockFetch({ post: rawPost({ title: "Shared hero", kind: "showcase" }) });
    globalThis.fetch = update.fetchMock;
    const post = await updateForumPost("33333333-3333-4333-8333-333333333333", {
      title: "Shared hero",
      body: "Preview this file",
      kind: "showcase",
    });
    expect(post.title).toBe("Shared hero");
    expect(update.capture?.url).toBe("/api/forum/posts/33333333-3333-4333-8333-333333333333");
    expect(update.capture?.method).toBe("PATCH");
    expect(update.capture?.body).toEqual({ title: "Shared hero", body: "Preview this file", kind: "showcase" });

    const remove = mockFetch({ deleted: true, post_id: "33333333-3333-4333-8333-333333333333" });
    globalThis.fetch = remove.fetchMock;
    const deleted = await deleteForumPost("33333333-3333-4333-8333-333333333333");
    expect(deleted).toEqual({ deleted: true, postId: "33333333-3333-4333-8333-333333333333" });
    expect(remove.capture?.url).toBe("/api/forum/posts/33333333-3333-4333-8333-333333333333");
    expect(remove.capture?.method).toBe("DELETE");
  });

  it("uploads attachment files as raw body with file metadata headers", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "screen.png", { type: "image/png" });
    const upload = mockFetch({
      post: rawPost({
        attachments: [
          {
            id: "55555555-5555-4555-8555-555555555555",
            post_id: "33333333-3333-4333-8333-333333333333",
            comment_id: null,
            uploaded_by: "11111111-1111-4111-8111-111111111111",
            file_name: "screen.png",
            mime_type: "image/png",
            size_bytes: 3,
            created_at: "2026-06-05T12:02:00Z",
            url: "/api/forum/attachments/55555555-5555-4555-8555-555555555555/download",
          },
        ],
      }),
    });
    globalThis.fetch = upload.fetchMock;

    const post = await uploadForumAttachment("33333333-3333-4333-8333-333333333333", file);

    expect(post.attachments[0]?.fileName).toBe("screen.png");
    expect(upload.capture?.url).toBe("/api/forum/posts/33333333-3333-4333-8333-333333333333/attachments");
    expect(upload.capture?.body).toBe(file);
    expect(upload.capture?.headers).toMatchObject({ "Content-Type": "image/png", "X-File-Name": "screen.png" });
  });

  it("throws on malformed upvote response", async () => {
    const h = mockFetch({ post: rawPost({ upvote_count: "many" }) });
    globalThis.fetch = h.fetchMock;

    await expect(upvoteForumPost("33333333-3333-4333-8333-333333333333")).rejects.toBeInstanceOf(ApiError);
  });

  it("updates and deletes comments through comment item endpoints", async () => {
    const update = mockFetch({ post: rawPost() });
    globalThis.fetch = update.fetchMock;
    const post = await updateForumComment("44444444-4444-4444-8444-444444444444", { body: "Edited reply" });
    expect(post.comments[0]?.body).toBe("Same need here.");
    expect(update.capture?.url).toBe("/api/forum/comments/44444444-4444-4444-8444-444444444444");
    expect(update.capture?.method).toBe("PATCH");
    expect(update.capture?.body).toEqual({ body: "Edited reply" });

    const remove = mockFetch({ post: rawPost({ comment_count: 0, comments: [] }) });
    globalThis.fetch = remove.fetchMock;
    const after = await deleteForumComment("44444444-4444-4444-8444-444444444444");
    expect(after.comments).toHaveLength(0);
    expect(remove.capture?.url).toBe("/api/forum/comments/44444444-4444-4444-8444-444444444444");
    expect(remove.capture?.method).toBe("DELETE");
  });

  it("throws on malformed comment update response", async () => {
    const h = mockFetch({ post: rawPost({ upvote_count: "many" }) });
    globalThis.fetch = h.fetchMock;

    await expect(updateForumComment("44444444-4444-4444-8444-444444444444", { body: "x" })).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it("updates post status through the admin status endpoint", async () => {
    const update = mockFetch({ post: rawPost({ status: "done" }) });
    globalThis.fetch = update.fetchMock;
    const post = await updateForumPostStatus("33333333-3333-4333-8333-333333333333", "done");
    expect(post.status).toBe("done");
    expect(update.capture?.url).toBe("/api/forum/posts/33333333-3333-4333-8333-333333333333/status");
    expect(update.capture?.method).toBe("PATCH");
    expect(update.capture?.body).toEqual({ status: "done" });
  });

  it("throws on malformed status update response", async () => {
    const h = mockFetch({ post: rawPost({ status: "resolved" }) });
    globalThis.fetch = h.fetchMock;
    await expect(updateForumPostStatus("33333333-3333-4333-8333-333333333333", "done")).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it("uploads comment attachment files as raw body with file metadata headers", async () => {
    const file = new File([new Uint8Array([4, 5, 6])], "reply.png", { type: "image/png" });
    const upload = mockFetch({
      post: rawPost({
        comments: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            post_id: "33333333-3333-4333-8333-333333333333",
            body: "See screenshot.",
            created_by: "22222222-2222-4222-8222-222222222222",
            author_name: "Grace",
            author_avatar_url: null,
            created_at: "2026-06-05T12:01:00Z",
            upvote_count: 0,
            upvoted_by_me: false,
            attachments: [
              {
                id: "66666666-6666-4666-8666-666666666666",
                post_id: null,
                comment_id: "44444444-4444-4444-8444-444444444444",
                uploaded_by: "11111111-1111-4111-8111-111111111111",
                file_name: "reply.png",
                mime_type: "image/png",
                size_bytes: 3,
                created_at: "2026-06-05T12:02:00Z",
                url: "/api/forum/attachments/66666666-6666-4666-8666-666666666666/download",
              },
            ],
          },
        ],
      }),
    });
    globalThis.fetch = upload.fetchMock;

    const post = await uploadForumCommentAttachment("44444444-4444-4444-8444-444444444444", file);

    expect(post.comments[0]?.attachments[0]?.fileName).toBe("reply.png");
    expect(upload.capture?.url).toBe("/api/forum/comments/44444444-4444-4444-8444-444444444444/attachments");
    expect(upload.capture?.body).toBe(file);
    expect(upload.capture?.headers).toMatchObject({ "Content-Type": "image/png", "X-File-Name": "reply.png" });
  });

  it("updates comment upvotes through comment vote endpoints", async () => {
    const upvote = mockFetch({ post: rawPost() });
    globalThis.fetch = upvote.fetchMock;
    await upvoteForumComment("44444444-4444-4444-8444-444444444444");
    expect(upvote.capture?.url).toBe("/api/forum/comments/44444444-4444-4444-8444-444444444444/upvote");
    expect(upvote.capture?.method).toBe("POST");

    const remove = mockFetch({ post: rawPost() });
    globalThis.fetch = remove.fetchMock;
    await removeForumCommentUpvote("44444444-4444-4444-8444-444444444444");
    expect(remove.capture?.url).toBe("/api/forum/comments/44444444-4444-4444-8444-444444444444/upvote");
    expect(remove.capture?.method).toBe("DELETE");
  });
});
