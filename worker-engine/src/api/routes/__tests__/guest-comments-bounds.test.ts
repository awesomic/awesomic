/**
 * Anonymous guest comments are bounded before the handler parses, looks up,
 * or stores anything. No database is needed: every case here must be decided
 * at the request boundary, and the harness fails loudly if it is not.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import { createGuestCommentsHandler } from "../guest-comments.ts";

function guestCtx(): AuthContext {
  return {
    userId: "",
    email: "",
    name: "",
    userRole: "user",
    sessionToken: "",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function req(path: string, method: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("guest comment input bounds", () => {
  const sessionId = randomUUID();
  const commentId = randomUUID();
  // Bounds are enforced before the handler touches the database or the file
  // gate, so an anonymous caller cannot make the server parse, look up, or
  // store anything with an oversized payload. The gate answers 403 and the
  // database 404, so a test can tell "passed every bound" apart from a bounds
  // rejection (413/400).
  const untouchedPool = {
    query: async () => {
      throw new NotFoundError("Session", "reached the database");
    },
  } as unknown as PgPool;
  const refusingGate = {
    assertReadableFile: async (): Promise<never> => {
      throw new ForbiddenError("reached the file gate");
    },
  };
  const call = withErrorHandler((request: Request) =>
    createGuestCommentsHandler(untouchedPool, refusingGate).handle(request, guestCtx()),
  );
  const validComment = { file: "index.html", text: "hello", name: "Sam Guest", guest_id: "guest-aaa" };

  test("rejects an oversized create body with 413", async () => {
    const res = await call(
      req(`/agent/sessions/${sessionId}/guest-comments`, "POST", { ...validComment, padding: "x".repeat(100_000) }),
    );
    expect(res.status).toBe(413);
  });

  test("rejects an oversized edit body with 413", async () => {
    const res = await call(
      req(`/agent/sessions/${sessionId}/guest-comments/${commentId}`, "PATCH", {
        guest_id: "guest-aaa",
        text: "hi",
        padding: "x".repeat(100_000),
      }),
    );
    expect(res.status).toBe(413);
  });

  test("rejects an over-long node_id before storing anything", async () => {
    const res = await call(
      req(`/agent/sessions/${sessionId}/guest-comments`, "POST", { ...validComment, node_id: "a".repeat(2_001) }),
    );
    expect(res.status).toBe(400);
  });

  test("a maximum-length comment in a three-byte script still fits the body cap", async () => {
    const res = await call(
      req(`/agent/sessions/${sessionId}/guest-comments`, "POST", {
        ...validComment,
        text: "語".repeat(10_000),
        node_id: "a".repeat(2_000),
      }),
    );
    expect(res.status).toBe(403);
  });

  test("a long comment written in emoji with a non-Latin name still fits", async () => {
    const res = await call(
      req(`/agent/sessions/${sessionId}/guest-comments`, "POST", {
        ...validComment,
        name: "Олена 李".repeat(10),
        text: "Looks great 👍🏽 — 改一下标题\n".repeat(400),
        node_id: 'section.hero > div.cta > a#signup | text:"Почати безкоштовно 🚀"',
        x: 120,
        y: 480,
        viewport: "mobile",
      }),
    );
    expect(res.status).toBe(403);
  });

  test("a maximum-length edit in a three-byte script still fits", async () => {
    const res = await call(
      req(`/agent/sessions/${sessionId}/guest-comments/${commentId}`, "PATCH", {
        guestId: "guest-aaa",
        text: "語".repeat(10_000),
      }),
    );
    expect(res.status).toBe(404);
  });
});
