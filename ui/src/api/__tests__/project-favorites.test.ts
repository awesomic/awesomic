import { afterEach, describe, expect, mock, test } from "bun:test";
import { ApiError } from "../client";
import { favoriteProject, importProjectFavorites, unfavoriteProject } from "../project-favorites";

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
  clear: () => undefined,
  key: () => null,
  length: 0,
} as Storage;

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: BodyInit | null | undefined;
}

function mockFetch(responseBody: unknown) {
  const captures: CapturedRequest[] = [];
  return {
    captures,
    fetchMock: mock((url: string, init?: RequestInit) => {
      captures.push({ url, method: init?.method, body: init?.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(responseBody),
      } as Response);
    }) as unknown as typeof fetch,
  };
}

describe("project favorites API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("favorite and unfavorite use explicit idempotent routes", async () => {
    const h = mockFetch({ project_id: PROJECT_ID, is_favorite: true });
    globalThis.fetch = h.fetchMock;

    expect(await favoriteProject(PROJECT_ID)).toEqual({ projectId: PROJECT_ID, isFavorite: true });
    expect(h.captures[0]?.method).toBe("POST");
    expect(h.captures[0]?.url).toContain(`/projects/${PROJECT_ID}/favorite`);

    h.fetchMock = mockFetch({ project_id: PROJECT_ID, is_favorite: false }).fetchMock;
    globalThis.fetch = h.fetchMock;
    expect(await unfavoriteProject(PROJECT_ID)).toEqual({ projectId: PROJECT_ID, isFavorite: false });
  });

  test("import converts camelCase body to snake_case once at the boundary", async () => {
    const h = mockFetch({ favorite_project_ids: [PROJECT_ID], import_claimed: true });
    globalThis.fetch = h.fetchMock;

    expect(await importProjectFavorites([PROJECT_ID])).toEqual({
      favoriteProjectIds: [PROJECT_ID],
      importClaimed: true,
    });
    expect(h.captures[0]?.method).toBe("POST");
    expect(JSON.parse(String(h.captures[0]?.body))).toEqual({ project_ids: [PROJECT_ID] });
  });

  test("closed schema rejects missing, malformed, and extra response fields", async () => {
    for (const body of [
      { project_id: PROJECT_ID },
      { project_id: "not-a-uuid", is_favorite: true },
      { project_id: PROJECT_ID, is_favorite: true, project_name: "secret" },
    ]) {
      globalThis.fetch = mockFetch(body).fetchMock;
      await expect(favoriteProject(PROJECT_ID)).rejects.toBeInstanceOf(ApiError);
    }
  });
});
