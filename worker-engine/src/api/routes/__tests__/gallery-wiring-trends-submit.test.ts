/**
 * Trends submission writes are gated on the caller's team `trends_submit` flag;
 * reads and withdraw stay open. The pool is stubbed: it answers the flag read
 * and records every other query, so "reached the handler" means a query past
 * the flag check.
 */
import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { PgPool } from "@/db/pool.ts";
import { TRENDS_SUBMIT_FORBIDDEN_MESSAGE } from "@/gallery-publish/trends-submit-team-flag.ts";
import { createGalleryRouteHandlers } from "../gallery-wiring.ts";

const ITEM_ID = "44444444-4444-4444-8444-444444444444";

const ctx: AuthContext = {
  userId: "22222222-2222-4222-8222-222222222222",
  email: "member@example.test",
  name: "Member",
  userRole: "user",
  sessionToken: "session",
  teamId: "11111111-1111-4111-8111-111111111111",
  teamName: "T",
  teamRole: "member",
};

function setup(flagOn: boolean) {
  const handlerQueries: string[] = [];
  const pool = {
    async query(sql: string) {
      if (sql.includes("'trends_submit'")) return { rows: [{ enabled: flagOn }], rowCount: 1 };
      handlerQueries.push(sql);
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return { query: pool.query, release() {} };
    },
  };
  const handlers = createGalleryRouteHandlers({
    pool: pool as unknown as PgPool,
    agentCwd: null,
    withAuth: (handler) => (req) => handler(req, ctx),
    withOptionalAuth: (handler) => (req) => handler(req, ctx),
    withErrorHandler,
  });
  return { handlers, handlerQueries };
}

const json = (method: string, path: string, body: unknown = {}) =>
  new Request(`http://test${path}`, {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

const GATED = [
  ["wrappedSubmitGeneration", () => json("POST", "/trends/submit")],
  ["wrappedUploadAsset", () => json("POST", "/trends/upload")],
  ["wrappedUpdateMySubmission", () => json("PATCH", `/me/submissions/${ITEM_ID}`, { title: "x" })],
  ["wrappedReplaceUploadedAsset", () => json("PUT", `/me/submissions/${ITEM_ID}/upload`)],
  ["wrappedReplaceSubmissionCover", () => json("PUT", `/me/submissions/${ITEM_ID}/cover`)],
  ["wrappedReplaceSubmissionMotion", () => json("PUT", `/me/submissions/${ITEM_ID}/motion`)],
] as const;

describe("Trends submission gate", () => {
  for (const [name, request] of GATED) {
    test(`${name} answers 403 without the team flag and never reaches the handler`, async () => {
      const { handlers, handlerQueries } = setup(false);
      const res = await handlers[name](request());
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).toContain(TRENDS_SUBMIT_FORBIDDEN_MESSAGE);
      expect(handlerQueries).toHaveLength(0);
    });

    test(`${name} passes the gate with the team flag on`, async () => {
      const { handlers } = setup(true);
      const res = await handlers[name](request());
      // The stub has no rows, so the handler answers its own 4xx — never the gate's 403.
      expect(JSON.stringify(await res.json())).not.toContain(TRENDS_SUBMIT_FORBIDDEN_MESSAGE);
    });
  }

  test("listing, reading and withdrawing submissions stay open without the flag", async () => {
    const { handlers, handlerQueries } = setup(false);
    const list = await handlers.wrappedListMySubmissions(new Request("http://test/me/submissions"));
    expect(list.status).toBe(200);
    const get = await handlers.wrappedGetMySubmission(new Request(`http://test/me/submissions/${ITEM_ID}`));
    expect(JSON.stringify(await get.json())).not.toContain(TRENDS_SUBMIT_FORBIDDEN_MESSAGE);
    const withdraw = await handlers.wrappedWithdrawMySubmission(
      new Request(`http://test/me/submissions/${ITEM_ID}`, { method: "DELETE" }),
    );
    // The stub user has no account row, so withdraw answers its own refusal — never the gate's.
    expect(JSON.stringify(await withdraw.json())).not.toContain(TRENDS_SUBMIT_FORBIDDEN_MESSAGE);
    expect(handlerQueries.length).toBeGreaterThanOrEqual(3);
  });
});
