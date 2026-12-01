/**
 * Tests for the tasks API wrapper — specifically that:
 *
 *  1. `fetchTasks()` decodes the Valibot schema so `projectId` (nullable,
 *     optional at the wire because legacy backends may omit it) round-trips
 *     camelCase through the client.
 *  2. A malformed server response (wrong enum, missing required field)
 *     raises `ApiError({ kind: "schema_mismatch" })` rather than silently
 *     producing `undefined` deep in the store (AGENTS.md § Conditional gotchas).
 */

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

const { fetchWorkItemTaskPage, fetchTaskPage, fetchTasks, setTaskNotificationFollowing, TASK_LIST_PROJECT_PARAM } =
  await import("../tasks");
const { ApiError } = await import("../client");

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: BodyInit | null | undefined;
}

function mockFetch(
  responseBody: unknown,
  status = 200,
): {
  capture: CapturedRequest | null;
  fetchMock: typeof fetch;
} {
  const capture: { value: CapturedRequest | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    capture.value = { url, method: init?.method, body: init?.body };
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

describe("fetchTasks", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    /* storage shim always returns null — no reset needed */
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("round-trips project_id from the wire into projectId on the client", async () => {
    const h = mockFetch({
      tasks: [
        {
          id: "00000000-0000-0000-0000-000000000001",
          title: null,
          brief: "Build a landing page",
          status: "draft",
          source: "human",
          created_at: "2026-04-22T10:00:00Z",
          updated_at: "2026-04-22T10:00:00Z",
          last_activity_at: "2026-04-22T10:30:00Z",
          project_id: "00000000-0000-0000-0000-000000000aaa",
          external_origin: { client_label: "Desktop helper" },
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    const tasks = await fetchTasks();

    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.projectId).toBe("00000000-0000-0000-0000-000000000aaa");
    expect(tasks[0]?.source).toBe("human");
    expect(tasks[0]?.lastActivityAt).toBe("2026-04-22T10:30:00Z");
    expect(tasks[0]?.externalOrigin).toEqual({ clientLabel: "Desktop helper" });
    expect(tasks[0]).not.toHaveProperty("external_origin");
    expect(h.capture?.url).toContain("/tasks");
  });

  it("sends scope=mine for user-specific inbox requests", async () => {
    const h = mockFetch({ tasks: [] });
    globalThis.fetch = h.fetchMock;

    await fetchTasks({ scope: "mine" });

    expect(h.capture?.url).toContain("/tasks?scope=mine");
  });

  it("sends limit and cursor for paginated inbox requests", async () => {
    const h = mockFetch({ tasks: [], next_cursor: "cursor-2" });
    globalThis.fetch = h.fetchMock;

    const page = await fetchTaskPage({ scope: "mine", limit: 42, cursor: "cursor-1" });

    expect(page.nextCursor).toBe("cursor-2");
    expect(h.capture?.url).toContain("scope=mine");
    expect(h.capture?.url).toContain("limit=42");
    expect(h.capture?.url).toContain("cursor=cursor-1");
  });

  it("uses the explicit Tasks projection without changing default Chats", async () => {
    const h = mockFetch({ tasks: [] });
    globalThis.fetch = h.fetchMock;
    await fetchWorkItemTaskPage({ project: "project-1", limit: 24 });
    expect(h.capture?.url).toContain("view=tasks");
    expect(h.capture?.url).toContain("project=project-1");
    await fetchTaskPage({ project: "project-1" });
    expect(h.capture?.url).not.toContain("view=");
  });

  it("sends project for one project's chats", async () => {
    const h = mockFetch({ tasks: [] });
    globalThis.fetch = h.fetchMock;

    await fetchTaskPage({ project: "project-1", limit: 200 });

    expect(h.capture?.url).toContain(`${TASK_LIST_PROJECT_PARAM}=project-1`);
    expect(h.capture?.url).toContain("limit=200");
  });

  it("names the project key exactly as the server reads it", async () => {
    // Read the server's literal from its source: the packages share no module,
    // and a rename on one side would turn a project refresh into a team list.
    const serverSource = await Bun.file(
      new URL("../../../../worker-engine/src/api/routes/tasks.ts", import.meta.url).pathname,
    ).text();
    const serverKey = serverSource.match(/export const TASK_LIST_PROJECT_PARAM = "([^"]+)";/)?.[1];
    if (!serverKey) throw new Error("TASK_LIST_PROJECT_PARAM literal not found — did the route module move?");
    expect(TASK_LIST_PROJECT_PARAM).toBe(serverKey);
  });

  it("normalizes missing next_cursor to null", async () => {
    const h = mockFetch({ tasks: [] });
    globalThis.fetch = h.fetchMock;

    const page = await fetchTaskPage({ limit: 42 });

    expect(page.nextCursor).toBeNull();
    expect(page.previewBackfillScheduled).toBe(0);
  });

  it("returns scheduled preview backfill count for the one-shot settle refetch", async () => {
    const h = mockFetch({ tasks: [], preview_backfill_scheduled: 3 });
    globalThis.fetch = h.fetchMock;

    expect((await fetchTaskPage()).previewBackfillScheduled).toBe(3);
  });

  it("updates only the current user's task follow preference over the exact PUT route", async () => {
    const h = mockFetch({ following: false });
    globalThis.fetch = h.fetchMock;

    expect(await setTaskNotificationFollowing("task-a", false)).toEqual({ following: false });
    expect(h.capture).toMatchObject({
      url: expect.stringContaining("/tasks/task-a/notification-follow"),
      method: "PUT",
      body: JSON.stringify({ following: false }),
    });
  });

  it("accepts a null project_id (orphan legacy task pre-052)", async () => {
    const h = mockFetch({
      tasks: [
        {
          id: "00000000-0000-0000-0000-000000000002",
          title: null,
          brief: "Legacy task",
          status: "completed",
          created_at: "2025-01-01T00:00:00Z",
          updated_at: "2025-01-01T00:00:00Z",
          project_id: null,
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    const tasks = await fetchTasks();

    expect(tasks[0]?.projectId).toBeNull();
  });

  it("accepts tasks from multi-page projects", async () => {
    const h = mockFetch({
      tasks: [
        {
          id: "00000000-0000-0000-0000-000000000004",
          title: "Multi-page site",
          brief: "Build a multi-page marketing site",
          status: "completed",
          created_at: "2026-04-22T10:00:00Z",
          updated_at: "2026-04-22T10:00:00Z",
          project_id: "00000000-0000-0000-0000-000000000aaa",
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    const tasks = await fetchTasks();

    expect(tasks[0]?.projectId).toBe("00000000-0000-0000-0000-000000000aaa");
  });

  it("rejects a malformed task (unknown status enum)", async () => {
    const h = mockFetch({
      tasks: [
        {
          id: "00000000-0000-0000-0000-000000000003",
          title: null,
          brief: "Broken status",
          status: "invented_status",
          created_at: "2026-04-22T10:00:00Z",
          updated_at: "2026-04-22T10:00:00Z",
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    await expect(fetchTasks()).rejects.toBeInstanceOf(ApiError);
  });
});
