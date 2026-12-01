/**
 * Tests for the projects API wrapper — specifically that
 * `listProjectTasks()` round-trips the response shape through
 * TaskListSchema and raises `ApiError` on HTTP errors.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const {
  addProjectCollaborator,
  createProject,
  createProjectMessage,
  listAllProjectMessages,
  listProjectMessages,
  listProjectTasks,
  listProjects,
  updateProject,
} = await import("../projects");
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

function mockFetchSequence(responseBodies: unknown[]): {
  captures: CapturedRequest[];
  fetchMock: typeof fetch;
} {
  const captures: CapturedRequest[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    captures.push({ url, method: init?.method, body: init?.body });
    const body = responseBodies[Math.min(captures.length - 1, responseBodies.length - 1)];
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    } as unknown as Response);
  }) as unknown as typeof fetch;

  return { captures, fetchMock: fn };
}

const PROJECT_ID = "00000000-0000-0000-0000-000000000aaa";

describe("listProjects", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns the projects array", async () => {
    const h = mockFetch({
      projects: [
        {
          id: PROJECT_ID,
          team_id: "00000000-0000-0000-0000-000000000001",
          name: "Demo",
          slug: "demo",
          description: null,
          visibility: "team",
          default_access: "view",
          kind: "standard",
          status: "active",
          cover_image_path: null,
          workspace_model_enabled: false,
          created_by: null,
          created_by_name: null,
          created_at: "2026-04-22T10:00:00Z",
          updated_at: "2026-04-22T10:00:00Z",
          archived_at: null,
          current_user_role: "owner",
          current_user_can_edit: true,
          is_favorite: true,
          collaborators: [],
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    const projects = await listProjects();

    expect(projects).toHaveLength(1);
    expect(projects[0]?.name).toBe("Demo");
    expect(projects[0]?.currentUserRole).toBe("owner");
    expect(projects[0]?.isFavorite).toBe(true);
  });

  it("raises ApiError on 403", async () => {
    const h = mockFetch({ error: "forbidden" }, 403);
    globalThis.fetch = h.fetchMock;

    await expect(listProjects()).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects projects that omit the required per-user favorite state", async () => {
    const h = mockFetch({
      projects: [
        {
          id: PROJECT_ID,
          team_id: "00000000-0000-0000-0000-000000000001",
          name: "Malformed",
          slug: "malformed",
          description: null,
          visibility: "team",
          default_access: "view",
          kind: "standard",
          status: "active",
          cover_image_path: null,
          created_by: null,
          created_by_name: null,
          created_at: "2026-04-22T10:00:00Z",
          updated_at: "2026-04-22T10:00:00Z",
          archived_at: null,
          current_user_role: "owner",
          current_user_can_edit: true,
          collaborators: [],
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    await expect(listProjects()).rejects.toBeInstanceOf(ApiError);
  });
});

describe("createProject", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends explicit visibility through the API boundary", async () => {
    const h = mockFetch(
      {
        project: {
          id: PROJECT_ID,
          team_id: "00000000-0000-0000-0000-000000000001",
          name: "Private Demo",
          slug: "private-demo",
          description: null,
          visibility: "private",
          default_access: "edit",
          kind: "standard",
          status: "active",
          cover_image_path: null,
          workspace_model_enabled: false,
          created_by: "00000000-0000-0000-0000-000000000002",
          created_by_name: "Creator",
          created_at: "2026-04-27T10:00:00Z",
          updated_at: "2026-04-27T10:00:00Z",
          archived_at: null,
          current_user_role: "owner",
          current_user_can_edit: true,
          is_favorite: false,
          collaborators: [],
        },
      },
      201,
    );
    globalThis.fetch = h.fetchMock;

    const project = await createProject({ name: "Private Demo", visibility: "private" });

    expect(project.visibility).toBe("private");
    expect(h.capture?.method).toBe("POST");
    expect(JSON.parse(String(h.capture?.body))).toMatchObject({
      name: "Private Demo",
      visibility: "private",
    });
  });
});

describe("updateProject", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("round-trips the project-scoped workspace model flag", async () => {
    const h = mockFetch({
      project: {
        id: PROJECT_ID,
        team_id: "00000000-0000-0000-0000-000000000001",
        name: "Demo",
        slug: "demo",
        description: null,
        visibility: "team",
        default_access: "edit",
        kind: "standard",
        status: "active",
        cover_image_path: null,
        workspace_model_enabled: true,
        created_by: null,
        created_by_name: null,
        created_at: "2026-04-27T10:00:00Z",
        updated_at: "2026-04-27T10:00:00Z",
        archived_at: null,
        current_user_role: "owner",
        current_user_can_edit: true,
        is_favorite: false,
        collaborators: [],
      },
    });
    globalThis.fetch = h.fetchMock;

    const project = await updateProject(PROJECT_ID, { workspaceModelEnabled: true });

    expect(project.workspaceModelEnabled).toBe(true);
    expect(h.capture?.method).toBe("PATCH");
    expect(JSON.parse(String(h.capture?.body))).toEqual({ workspace_model_enabled: true });
  });
});

describe("listProjectTasks", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    /* storage shim always returns null */
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("requests /projects/:id/tasks and returns the tasks array", async () => {
    const h = mockFetch({
      tasks: [
        {
          id: "00000000-0000-0000-0000-000000000001",
          title: "My task",
          brief: "Build a deck",
          status: "completed",
          created_at: "2026-04-22T10:00:00Z",
          updated_at: "2026-04-22T11:00:00Z",
          project_id: "00000000-0000-0000-0000-000000000aaa",
        },
      ],
    });
    globalThis.fetch = h.fetchMock;

    const tasks = await listProjectTasks("00000000-0000-0000-0000-000000000aaa");

    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.projectId).toBe("00000000-0000-0000-0000-000000000aaa");
    expect(h.capture?.url).toContain("/projects/00000000-0000-0000-0000-000000000aaa/tasks");
  });

  it("passes ?limit= query param", async () => {
    const h = mockFetch({ tasks: [] });
    globalThis.fetch = h.fetchMock;

    await listProjectTasks("00000000-0000-0000-0000-000000000aaa", { limit: 25 });

    expect(h.capture?.url).toContain("limit=25");
  });

  it("raises ApiError on 404 (deleted / cross-team project)", async () => {
    const h = mockFetch({ error: "not_found" }, 404);
    globalThis.fetch = h.fetchMock;

    await expect(listProjectTasks("00000000-0000-0000-0000-000000000aaa")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("addProjectCollaborator", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to /projects/:id/collaborators with collaborator payload", async () => {
    const h = mockFetch({ collaborators: [] }, 200);
    globalThis.fetch = h.fetchMock;

    await addProjectCollaborator("00000000-0000-0000-0000-000000000aaa", {
      userId: "00000000-0000-0000-0000-000000000bbb",
      role: "editor",
    });

    expect(h.capture?.url).toContain("/projects/00000000-0000-0000-0000-000000000aaa/collaborators");
    expect(h.capture?.method).toBe("POST");
  });
});

describe("project messages", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("lists project messages and converts response keys to camelCase", async () => {
    const h = mockFetch({
      messages: [
        {
          id: "00000000-0000-0000-0000-000000000111",
          project_id: PROJECT_ID,
          author_id: "00000000-0000-0000-0000-000000000222",
          body: "Make a pricing page",
          task_id: "00000000-0000-0000-0000-000000000333",
          parent_message_id: null,
          metadata: {},
          created_at: "2026-04-25T10:00:00Z",
          updated_at: "2026-04-25T10:00:00Z",
        },
      ],
      next_cursor: "2026-04-25T10:00:00Z",
    });
    globalThis.fetch = h.fetchMock;

    const res = await listProjectMessages(PROJECT_ID, { limit: 25, before: "2026-04-25T11:00:00Z" });

    expect(res.messages[0]?.projectId).toBe(PROJECT_ID);
    expect(res.messages[0]?.taskId).toBe("00000000-0000-0000-0000-000000000333");
    expect(res.nextCursor).toBe("2026-04-25T10:00:00Z");
    expect(h.capture?.url).toContain(`/projects/${PROJECT_ID}/messages`);
    expect(h.capture?.url).toContain("limit=25");
    expect(h.capture?.url).toContain("before=2026-04-25T11%3A00%3A00Z");
  });

  it("creates a linked project message with snake-case request body at the API boundary", async () => {
    const h = mockFetch(
      {
        message: {
          id: "00000000-0000-0000-0000-000000000111",
          project_id: PROJECT_ID,
          author_id: null,
          body: "Build hero concepts",
          task_id: "00000000-0000-0000-0000-000000000333",
          parent_message_id: null,
          metadata: {},
          created_at: "2026-04-25T10:00:00Z",
          updated_at: "2026-04-25T10:00:00Z",
        },
      },
      201,
    );
    globalThis.fetch = h.fetchMock;

    const message = await createProjectMessage(PROJECT_ID, {
      body: "Build hero concepts",
      taskId: "00000000-0000-0000-0000-000000000333",
    });

    expect(message.taskId).toBe("00000000-0000-0000-0000-000000000333");
    expect(h.capture?.method).toBe("POST");
    expect(JSON.parse(String(h.capture?.body))).toMatchObject({
      body: "Build hero concepts",
      task_id: "00000000-0000-0000-0000-000000000333",
    });
  });

  it("follows message pagination so older generation chats still show their prompt", async () => {
    const h = mockFetchSequence([
      {
        messages: [
          {
            id: "00000000-0000-0000-0000-000000000111",
            project_id: PROJECT_ID,
            author_id: null,
            body: "Newest prompt",
            task_id: null,
            parent_message_id: null,
            metadata: {},
            created_at: "2026-04-25T11:00:00Z",
            updated_at: "2026-04-25T11:00:00Z",
          },
        ],
        next_cursor: "2026-04-25T11:00:00Z|00000000-0000-0000-0000-000000000111",
      },
      {
        messages: [
          {
            id: "00000000-0000-0000-0000-000000000222",
            project_id: PROJECT_ID,
            author_id: null,
            body: "Older prompt",
            task_id: "00000000-0000-0000-0000-000000000333",
            parent_message_id: null,
            metadata: {},
            created_at: "2026-04-25T10:00:00Z",
            updated_at: "2026-04-25T10:00:00Z",
          },
        ],
        next_cursor: null,
      },
    ]);
    globalThis.fetch = h.fetchMock;

    const messages = await listAllProjectMessages(PROJECT_ID);

    expect(messages.map((message) => message.body)).toEqual(["Newest prompt", "Older prompt"]);
    expect(h.captures).toHaveLength(2);
    expect(h.captures[0]?.url).toContain("limit=200");
    expect(h.captures[1]?.url).toContain("before=2026-04-25T11%3A00%3A00Z");
  });

  it("raises ApiError on malformed project message response", async () => {
    const h = mockFetch({ messages: [{ id: "missing nested fields" }], next_cursor: null });
    globalThis.fetch = h.fetchMock;

    await expect(listProjectMessages(PROJECT_ID)).rejects.toBeInstanceOf(ApiError);
  });
});
