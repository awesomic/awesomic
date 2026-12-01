import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { OSS_EDITION_HEADER, OSS_EDITION_NOT_INSTALLED } from "@/ee/not-installed.ts";
import { withErrorHandler } from "../middleware/error-handler.ts";
import { createWaitlistHandler } from "../server-request-helpers.ts";

describe("POST /waitlist in the open-source edition", () => {
  test("answers the not-installed 404 and never touches the database", async () => {
    const queries: string[] = [];
    const pool = { query: async (sql: string) => queries.push(sql) } as unknown as PgPool;
    const res = await withErrorHandler(createWaitlistHandler(pool))(
      new Request("http://test/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "ada@example.test", name: "Ada" }),
      }),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get(OSS_EDITION_HEADER)).toBe(OSS_EDITION_NOT_INSTALLED);
    expect(queries).toEqual([]);
  });
});
