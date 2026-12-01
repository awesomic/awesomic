import { describe, expect, test } from "bun:test";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createServerMemoryHandlers } from "../server-memory-handlers.ts";

const ctx = { userId: "11111111-1111-4111-8111-111111111111" } as AuthContext;

describe("server Memory handlers", () => {
  test("puts every Memory endpoint behind auth", () => {
    const wrapped: AuthHandler[] = [];
    const handlers = createServerMemoryHandlers({
      pool: {} as PgPool,
      withAuth: (handler: AuthHandler) => {
        wrapped.push(handler);
        return async () => new Response(null, { status: 401 });
      },
    });
    expect(Object.keys(handlers).sort()).toEqual([
      "wrappedMemoryCreate",
      "wrappedMemoryDelete",
      "wrappedMemoryList",
      "wrappedMemoryRefreshSettings",
      "wrappedMemoryRefreshSettingsUpdate",
      "wrappedMemoryTransfer",
      "wrappedMemoryUpdate",
    ]);
    expect(wrapped).toHaveLength(7);
  });

  test("an edit reads the Memory id from the last path segment", async () => {
    const { wrappedMemoryUpdate } = createServerMemoryHandlers({
      pool: {} as PgPool,
      withAuth: (handler: AuthHandler) => (req: Request) => handler(req, ctx),
    });
    const response = await wrappedMemoryUpdate(
      new Request("http://x/memory/not-a-uuid", { method: "PATCH", body: "{}" }),
    );
    // A non-UUID id never reaches the database: the handler saw the id from the path.
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "memory_not_found" });
  });
});
