/**
 * Messages routes — Sprint 3 §5.
 *
 * Validators are pure and exported for unit cover. The wrapped route
 * handlers go through `withProjectAccess` middleware which needs a real
 * auth context — that path lives in the broader server-wiring suite +
 * end-to-end smoke. AGENTS.md: happy path + 1 error/edge case per
 * helper, mirrors `folders.test.ts`'s pure-helper pattern.
 */

import { describe, expect, mock, test } from "bun:test";
import {
  createMessagesRoutes,
  encodeMessageCursor,
  MAX_BODY_LENGTH,
  parseBeforeCursor,
  parseLimit,
  parseMessageCursor,
  validateBody,
  validateOptionalUuid,
} from "../messages.ts";

describe("validateBody", () => {
  test("trims and returns valid string", () => {
    expect(validateBody("  hello  ")).toBe("hello");
  });

  test("rejects non-string input", () => {
    expect(() => validateBody(42)).toThrow(/string/);
    expect(() => validateBody(null)).toThrow(/string/);
    expect(() => validateBody(undefined)).toThrow(/string/);
  });

  test("rejects empty / whitespace-only", () => {
    expect(() => validateBody("")).toThrow(/non-empty/);
    expect(() => validateBody("   \n\t  ")).toThrow(/non-empty/);
  });

  test(`rejects bodies over ${MAX_BODY_LENGTH} chars`, () => {
    expect(() => validateBody("x".repeat(MAX_BODY_LENGTH + 1))).toThrow(/≤10000/);
    // Exactly at the cap should pass.
    expect(validateBody("x".repeat(MAX_BODY_LENGTH))).toBe("x".repeat(MAX_BODY_LENGTH));
  });
});

describe("validateOptionalUuid", () => {
  test("null/undefined → null", () => {
    expect(validateOptionalUuid(null, "task_id")).toBe(null);
    expect(validateOptionalUuid(undefined, "task_id")).toBe(null);
  });

  test("valid UUID passes through", () => {
    const uuid = "11111111-2222-3333-4444-555555555555";
    expect(validateOptionalUuid(uuid, "task_id")).toBe(uuid);
  });

  test("non-string rejects with field name", () => {
    expect(() => validateOptionalUuid(42, "task_id")).toThrow(/task_id/);
  });

  test("malformed string rejects with field name", () => {
    expect(() => validateOptionalUuid("not-a-uuid", "parent_message_id")).toThrow(/parent_message_id/);
    expect(() => validateOptionalUuid("../../../etc/passwd", "task_id")).toThrow(/task_id/);
  });
});

describe("parseLimit", () => {
  test("absent → default 50", () => {
    expect(parseLimit(null)).toBe(50);
    expect(parseLimit("")).toBe(50);
  });

  test("valid integer in range", () => {
    expect(parseLimit("25")).toBe(25);
  });

  test("clamps to 200 max", () => {
    expect(parseLimit("9999")).toBe(200);
  });

  test("invalid input → default 50 (no throw)", () => {
    // Pagination should never crash on a malformed query param — fall
    // back to default rather than 500.
    expect(parseLimit("not-a-number")).toBe(50);
    expect(parseLimit("0")).toBe(50);
    expect(parseLimit("-5")).toBe(50);
  });
});

describe("parseBeforeCursor", () => {
  test("absent → null", () => {
    expect(parseBeforeCursor(null)).toBe(null);
    expect(parseBeforeCursor("")).toBe(null);
  });

  test("ISO 8601 timestamp passes through", () => {
    const ts = "2026-04-25T17:00:00.000Z";
    expect(parseBeforeCursor(ts)).toBe(ts);
  });

  test("rejects non-ISO garbage", () => {
    expect(() => parseBeforeCursor("yesterday")).toThrow(/ISO 8601/);
    expect(() => parseBeforeCursor("'; DROP TABLE messages--")).toThrow(/ISO 8601/);
  });
});

describe("message pagination cursor", () => {
  test("encodes created_at + id so duplicate timestamp siblings remain reachable", () => {
    const cursor = encodeMessageCursor({
      created_at: "2026-04-25T17:00:00.000Z",
      id: "11111111-2222-3333-4444-555555555555",
    });
    expect(cursor).toBe("2026-04-25T17:00:00.000Z|11111111-2222-3333-4444-555555555555");
    expect(parseMessageCursor(cursor)).toEqual({
      createdAt: "2026-04-25T17:00:00.000Z",
      id: "11111111-2222-3333-4444-555555555555",
    });
  });

  test("keeps accepting old timestamp-only cursors", () => {
    expect(parseMessageCursor("2026-04-25T17:00:00.000Z")).toEqual({
      createdAt: "2026-04-25T17:00:00.000Z",
      id: null,
    });
  });

  test("rejects malformed tuple cursor ids", () => {
    expect(() => parseMessageCursor("2026-04-25T17:00:00.000Z|not-a-uuid")).toThrow(/UUID/);
  });
});

describe("createMessagesRoutes", () => {
  test("factory returns both handlers", () => {
    const fakePool = {
      query: mock(async () => ({ rows: [] })),
    } as unknown as Parameters<typeof createMessagesRoutes>[0];
    const routes = createMessagesRoutes(fakePool);
    expect(typeof routes.listMessages).toBe("function");
    expect(typeof routes.createMessage).toBe("function");
  });
});
