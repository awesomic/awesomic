import { describe, expect, test } from "bun:test";
import { bypassesGlobalMutationRateLimit } from "../task-read-receipt-rate-limit.ts";

const TASK_ID = "22222222-2222-4222-8222-222222222222";

describe("task read receipt global mutation limiter bypass", () => {
  test("bypasses only the exact authenticated receipt write path", () => {
    expect(bypassesGlobalMutationRateLimit("POST", `/tasks/${TASK_ID}/read`)).toBe(true);
  });

  test("keeps near-miss and other writes in the shared mutation bucket", () => {
    expect(bypassesGlobalMutationRateLimit("PATCH", `/tasks/${TASK_ID}/read`)).toBe(false);
    expect(bypassesGlobalMutationRateLimit("POST", `/tasks/${TASK_ID}/read/`)).toBe(false);
    expect(bypassesGlobalMutationRateLimit("POST", "/tasks/not-a-uuid/read")).toBe(false);
    expect(bypassesGlobalMutationRateLimit("POST", `/tasks/${TASK_ID}/duplicate`)).toBe(false);
  });
});
