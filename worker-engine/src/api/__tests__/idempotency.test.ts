/**
 * Tests for the idempotency middleware.
 * Tests header extraction, DB lookup, and conflict handling.
 */

import { describe, expect, test } from "bun:test";
import type { Run } from "@/shared/index.ts";
import { IdempotencyConflictError, ValidationError } from "@/shared/index.ts";
import {
  assertNewRun,
  checkIdempotency,
  extractIdempotencyKey,
  validateIdempotency,
} from "../middleware/idempotency.ts";

// --- Helpers ---

function makeRequest(headers?: Record<string, string>): Request {
  return new Request("http://localhost:3000/agent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify({}),
  });
}

function createMockPool(existingRun?: Record<string, unknown>) {
  return {
    async query<T>(_text: string, values?: unknown[]): Promise<{ rows: T[] }> {
      const key = values?.[0] as string;
      if (existingRun && existingRun.idempotency_key === key) {
        return { rows: [existingRun as T] };
      }
      return { rows: [] as T[] };
    },
  };
}

// --- Tests ---

describe("extractIdempotencyKey", () => {
  test("extracts key from Idempotency-Key header", () => {
    const req = makeRequest({ "Idempotency-Key": "my-key-123" });
    const key = extractIdempotencyKey(req);
    expect(key).toBe("my-key-123");
  });

  test("trims whitespace from key", () => {
    const req = makeRequest({ "Idempotency-Key": "  key-with-spaces  " });
    const key = extractIdempotencyKey(req);
    expect(key).toBe("key-with-spaces");
  });

  test("throws ValidationError when header is missing", () => {
    const req = makeRequest();
    expect(() => extractIdempotencyKey(req)).toThrow(ValidationError);
  });

  test("throws ValidationError when header is empty", () => {
    const req = makeRequest({ "Idempotency-Key": "" });
    expect(() => extractIdempotencyKey(req)).toThrow(ValidationError);
  });

  test("throws ValidationError when header is only whitespace", () => {
    const req = makeRequest({ "Idempotency-Key": "   " });
    expect(() => extractIdempotencyKey(req)).toThrow(ValidationError);
  });
});

describe("checkIdempotency", () => {
  test("returns null when no existing run found", async () => {
    const pool = createMockPool();
    const result = await checkIdempotency(pool as never, "new-key");
    expect(result).toBeNull();
  });

  test("returns existing run when found", async () => {
    const existingRun = {
      id: "run-existing",
      task_id: "task-1",
      status: "accepted",
      current_step_id: null,
      idempotency_key: "existing-key",
      session_id: "session-1",
      role: "researcher",
      started_at: new Date(),
      ended_at: null,
      error: null,
    };
    const pool = createMockPool(existingRun);

    const result = await checkIdempotency(pool as never, "existing-key");
    expect(result).not.toBeNull();
    expect(result?.id).toBe("run-existing");
    expect(result?.status).toBe("accepted");
  });
});

describe("validateIdempotency", () => {
  test("returns key and null existingRun for new key", async () => {
    const pool = createMockPool();
    const req = makeRequest({ "Idempotency-Key": "new-key-1" });

    const result = await validateIdempotency(req, pool as never);

    expect(result.key).toBe("new-key-1");
    expect(result.existingRun).toBeNull();
  });

  test("returns key and existing run for duplicate key", async () => {
    const existingRun = {
      id: "run-dup",
      task_id: "task-1",
      status: "running",
      current_step_id: null,
      idempotency_key: "dup-key",
      session_id: "session-1",
      role: "ui_designer",
      started_at: new Date(),
      ended_at: null,
      error: null,
    };
    const pool = createMockPool(existingRun);
    const req = makeRequest({ "Idempotency-Key": "dup-key" });

    const result = await validateIdempotency(req, pool as never);

    expect(result.key).toBe("dup-key");
    expect(result.existingRun).not.toBeNull();
    expect(result.existingRun?.id).toBe("run-dup");
  });
});

describe("assertNewRun", () => {
  test("does nothing when existingRun is null", () => {
    const check = { key: "new-key", existingRun: null };
    expect(() => assertNewRun(check)).not.toThrow();
  });

  test("throws IdempotencyConflictError when existingRun is present", () => {
    const existingRun: Run = {
      id: "run-conflict",
      task_id: "task-1",
      status: "accepted",
      current_step_id: null,
      idempotency_key: "conflict-key",
      session_id: "session-1",
      role: "researcher",
      started_at: new Date(),
      ended_at: null,
      error: null,
      parent_run_id: null,
      revision_feedback: null,
    };
    const check = { key: "conflict-key", existingRun };

    expect(() => assertNewRun(check)).toThrow(IdempotencyConflictError);
  });
});
