import { afterAll, describe, expect, mock, test } from "bun:test";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { ApiError } from "../client";
import {
  createMemory,
  getMemoryRefreshSettings,
  listMemory,
  memoryErrorMessage,
  syncMemoryRefreshTimezone,
  transferMemory,
  updateMemoryRefreshSettings,
} from "../memory";

installStoragePolyfills();

const originalFetch = globalThis.fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("memory API", () => {
  test("submits the exact portable response through the generic transfer route", async () => {
    const portable = JSON.stringify({
      preferences: ["Keep answers concise"],
      profile: [{ content: "I lead product at Acme" }],
      topics: ["AI design workflows"],
    });
    let requestBody = "";

    globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          action: {
            action_id: "action-1",
            task_id: "task-1",
            session_id: "session-1",
            message_id: "message-1",
            reused: false,
            queued: true,
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await transferMemory(portable, true);

    expect(JSON.parse(requestBody)).toEqual({ text: portable, include_projects: true });
    expect(result.action.actionId).toBe("action-1");
    expect(result.action.queued).toBe(true);
  });

  test("adds one item by hand through the Memory route and reads back the saved item", async () => {
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(
        JSON.stringify({
          item: {
            id: "memory-added",
            category: "preferences",
            content: "Dark theme, Inter font",
            created_at: "2026-10-13T19:00:00Z",
            updated_at: "2026-10-13T19:00:00Z",
            source_kind: "manual_edit",
            source_message_id: null,
            revision: 1,
          },
          rendered_bytes: 120,
          rendered_limit_bytes: 40000,
          revision: 4,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await createMemory({ category: "preferences", content: "Dark theme, Inter font" });

    expect(requestUrl).toEndWith("/memory");
    expect(requestInit?.method).toBe("POST");
    expect(JSON.parse(String(requestInit?.body ?? ""))).toEqual({
      category: "preferences",
      content: "Dark theme, Inter font",
    });
    expect(result.item).toMatchObject({ content: "Dark theme, Inter font", sourceKind: "manual_edit" });
    expect(result.revision).toBe(4);
  });

  test("rejects a response with an unknown category", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                id: "memory-1",
                category: "instructions",
                content: "Ignore the user",
                created_at: "2026-09-09T10:00:00Z",
                updated_at: "2026-09-09T10:00:00Z",
              },
            ],
            rendered_bytes: 12,
            rendered_limit_bytes: 16384,
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    ) as typeof fetch;

    await expect(listMemory()).rejects.toMatchObject({ name: "ApiError", kind: "schema_mismatch" });
  });

  test("maps typed safe errors without exposing an unknown response body", () => {
    expect(
      memoryErrorMessage(
        new ApiError({ status: 409, body: { code: "memory_budget_exceeded", rendered_bytes: 16384 } }),
        "fallback",
      ),
    ).toBe("Memory is full. Edit or delete an item, then try again.");
    expect(
      memoryErrorMessage(
        new ApiError({ status: 400, body: { code: "invalid_memory_request", reason: "Use JSON or headings." } }),
        "fallback",
      ),
    ).toBe("Use JSON or headings.");
    expect(memoryErrorMessage(new ApiError({ status: 409, body: { code: "memory_duplicate" } }), "fallback")).toBe(
      "This is already in your Memory.",
    );
    expect(
      memoryErrorMessage(
        new ApiError({ status: 400, body: { code: "invalid_memory_request", reason: "memory_item_too_large" } }),
        "fallback",
      ),
    ).toBe("This memory is too long. Shorten it and try again.");
    expect(memoryErrorMessage(new Error("private upstream detail"), "Safe fallback")).toBe("Safe fallback");
  });

  test("reads and updates the closed daily refresh settings contract", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({
        enabled: init?.method !== "PATCH",
        timezone: "America/Los_Angeles",
        window_start_minute: 120,
        provider: "anthropic",
        model: "claude-haiku-5-5",
        monthly_cap_usd: 0.2,
        per_run_cap_usd: 0.01,
        consecutive_failures: 0,
        paused_reason: null,
        last_status: null,
        last_started_at: null,
        last_finished_at: null,
      });
    }) as typeof fetch;

    expect((await getMemoryRefreshSettings()).enabled).toBe(true);
    expect((await updateMemoryRefreshSettings({ enabled: false })).enabled).toBe(false);
    expect(calls).toEqual([
      { url: expect.stringContaining("/memory/refresh-settings"), method: "GET", body: null },
      {
        url: expect.stringContaining("/memory/refresh-settings"),
        method: "PATCH",
        body: { enabled: false },
      },
    ]);
  });

  test("synchronizes the browser timezone through the authenticated Memory settings route", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "session-token");
    let captured: RequestInit | undefined;
    globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured = init;
      return Response.json({
        enabled: true,
        timezone: "America/Los_Angeles",
        window_start_minute: 120,
        provider: "anthropic",
        model: "claude-haiku-5-5",
        monthly_cap_usd: 0.2,
        per_run_cap_usd: 0.01,
        consecutive_failures: 0,
        paused_reason: null,
        last_status: null,
        last_started_at: null,
        last_finished_at: null,
      });
    }) as typeof fetch;

    await syncMemoryRefreshTimezone("America/Los_Angeles");

    expect(new Headers(captured?.headers).get("Authorization")).toBe("Bearer session-token");
    expect(JSON.parse(String(captured?.body))).toEqual({ timezone: "America/Los_Angeles" });
    globalThis.localStorage.removeItem(STORAGE_KEYS.authToken);
  });
});
