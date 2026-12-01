import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

// The `request` helper reads localStorage for the auth token. Bun's default
// test env has no DOM, so stub a minimal in-memory shim BEFORE importing the
// API modules.
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const { buildAgentCommentPath, buildTaskCommentsPath, createComment, sendCommentAsMessage, sendCommentsToAI } =
  await import("../comments");

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: Record<string, unknown>;
}

function mockFetch(): { capture: CapturedRequest | null; fetchMock: typeof fetch } {
  const capture: { value: CapturedRequest | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    capture.value = {
      url,
      method: init?.method,
      body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {},
    };
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          id: "c-123",
          task_id: "task-123",
          run_id: null,
          step_id: "index",
          text: "Tighten hero",
          status: "open",
          node_id: null,
          x: 10,
          y: 20,
          viewport: "desktop",
          artifact_version: 1,
          author: null,
          author_detached_reason: null,
          created_at: "2026-05-03T12:00:00.000Z",
          updated_at: "2026-05-03T12:00:00.000Z",
          target_path: "index.html",
          target_artifact_run_id: null,
          target_artifact_phase: null,
        }),
    } as unknown as Response);
  }) as unknown as typeof fetch;

  return {
    get capture() {
      return capture.value;
    },
    fetchMock: fn,
  };
}

describe("sendCommentAsMessage", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    // Nothing to reset — localStorage shim always returns null.
  });

  it("posts provider to /agent/comments/:id/send-as-message", async () => {
    const h = mockFetch();
    globalThis.fetch = h.fetchMock;

    await sendCommentAsMessage("c-123", "codex");

    expect(h.capture?.url).toContain("/agent/comments/c-123/send-as-message");
    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.body).toEqual({ provider: "codex" });
  });
});

describe("sendCommentsToAI", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("posts comment_ids to the task-scoped send-to-ai route", async () => {
    const h = mockFetch();
    globalThis.fetch = h.fetchMock;

    await sendCommentsToAI("task-123", ["c-1", "c-2"]);

    expect(h.capture?.url).toContain("/agent/tasks/task-123/comments/send-to-ai");
    expect(h.capture?.method).toBe("POST");
    // camelCase commentIds is converted to snake_case at the client boundary.
    expect(h.capture?.body).toEqual({ comment_ids: ["c-1", "c-2"] });
  });

  it("includes provider only when supplied", async () => {
    const h = mockFetch();
    globalThis.fetch = h.fetchMock;

    await sendCommentsToAI("task-123", ["c-1"], { provider: "codex" });

    expect(h.capture?.body).toEqual({ comment_ids: ["c-1"], provider: "codex" });
  });

  it("includes the composer message only when supplied", async () => {
    const h = mockFetch();
    globalThis.fetch = h.fetchMock;

    await sendCommentsToAI("task-123", ["c-1"], { message: "make them all blue" });

    expect(h.capture?.body).toEqual({ comment_ids: ["c-1"], message: "make them all blue" });
  });
});

describe("task comment routes", () => {
  it("builds task-scoped comments paths", () => {
    expect(buildTaskCommentsPath("task-123")).toBe("/agent/tasks/task-123/comments");
    expect(buildAgentCommentPath("comment-123")).toBe("/agent/comments/comment-123");
  });

  it("creates comments against the task endpoint with targetPath payload", async () => {
    const h = mockFetch();
    globalThis.fetch = h.fetchMock;

    await createComment("task-123", {
      stepId: "index",
      text: "Tighten hero",
      x: 10,
      y: 20,
      targetPath: "index.html",
    });

    expect(h.capture?.url).toContain("/agent/tasks/task-123/comments");
    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.body).toMatchObject({
      step_id: "index",
      text: "Tighten hero",
      target_path: "index.html",
    });
  });
});
