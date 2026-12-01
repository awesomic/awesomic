import { afterEach, describe, expect, test } from "bun:test";
import type { ApiError } from "../client";
import {
  listSidebarNavigation,
  SIDEBAR_NAVIGATION_CANDIDATE_LIMIT,
  SIDEBAR_NAVIGATION_SEARCH_LIMIT,
} from "../sidebar-navigation";

const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const TASK_ID = "44444444-4444-4444-8444-444444444444";
const originalFetch = globalThis.fetch;

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function validBody() {
  return {
    projects: [
      {
        id: PROJECT_ID,
        name: "Personal",
        is_favorite: true,
        can_rename: true,
        activity_at: "2026-07-27T12:00:00.000Z",
        has_running_activity: false,
        chats: [
          {
            id: TASK_ID,
            project_id: PROJECT_ID,
            title: "Chat",
            status: "completed",
            activity_at: "2026-07-27T12:00:00.000Z",
            provider: null,
            session_status: null,
          },
        ],
        chats_next_cursor: null,
        chats_has_more: false,
      },
    ],
    active_project_id: PROJECT_ID,
    next_cursor: null,
    has_more: false,
  };
}

describe("sidebar navigation API", () => {
  test("pins candidate and search bounds to the server contract", () => {
    expect({
      candidates: SIDEBAR_NAVIGATION_CANDIDATE_LIMIT,
      search: SIDEBAR_NAVIGATION_SEARCH_LIMIT,
    }).toEqual({ candidates: 20, search: 20 });
  });

  test("encodes bounded expanded and active ids at the authenticated boundary", async () => {
    let requestedUrl = "";
    globalThis.fetch = (async (input) => {
      requestedUrl = String(input);
      return response(validBody());
    }) as typeof fetch;

    const result = await listSidebarNavigation({
      expandedProjectIds: [PROJECT_ID],
      activeProjectId: PROJECT_ID,
      activeTaskId: TASK_ID,
    });

    const url = new URL(requestedUrl, "http://localhost");
    expect(url.pathname).toBe("/api/sidebar-navigation");
    expect(url.searchParams.get("expanded_project_ids")).toBe(PROJECT_ID);
    expect(url.searchParams.get("active_project_id")).toBe(PROJECT_ID);
    expect(url.searchParams.get("active_task_id")).toBe(TASK_ID);
    expect(result.activeProjectId).toBe(PROJECT_ID);
    expect(result.projects[0]?.chats[0]?.projectId).toBe(PROJECT_ID);
  });

  test("rejects unexpected nested fields instead of accepting a widened DTO", async () => {
    const body = validBody();
    Object.assign(body.projects[0]?.chats[0] ?? {}, { collaborator_email: "private@example.test" });
    globalThis.fetch = (async () => response(body)) as typeof fetch;

    await expect(listSidebarNavigation()).rejects.toMatchObject({
      kind: "schema_mismatch",
    } satisfies Partial<ApiError>);
  });
});
