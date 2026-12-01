import { describe, expect, test } from "bun:test";
import { ApiError } from "@/api/client";
import { hasPromptSubmitPayload, isTurnNotStartedConflict } from "../prompt-submit";

describe("hasPromptSubmitPayload", () => {
  test("requires text when there are no prompt attachments", () => {
    expect(hasPromptSubmitPayload("   ", 0)).toBe(false);
    expect(hasPromptSubmitPayload("update the banner", 0)).toBe(true);
  });

  test("allows attachment-only prompt sends", () => {
    expect(hasPromptSubmitPayload("", 1)).toBe(true);
    expect(hasPromptSubmitPayload("   ", 2)).toBe(true);
  });
});

describe("isTurnNotStartedConflict", () => {
  test("recognises the worker's busy-chat conflict", () => {
    const error = new ApiError({
      status: 409,
      body: {
        error: "IdempotencyConflictError",
        code: "IDEMPOTENCY_CONFLICT",
        message: 'Run with idempotency key "agent_busy:task-1" already exists: session-1',
        statusCode: 409,
      },
    });
    expect(isTurnNotStartedConflict(error)).toBe(true);
  });

  test("leaves every other failure to the normal error path", () => {
    expect(isTurnNotStartedConflict(new ApiError({ status: 409, body: { code: "CONFLICT" } }))).toBe(false);
    expect(isTurnNotStartedConflict(new ApiError({ status: 500, body: { code: "IDEMPOTENCY_CONFLICT" } }))).toBe(false);
    expect(isTurnNotStartedConflict(new ApiError({ status: 409 }))).toBe(false);
    expect(isTurnNotStartedConflict(new Error("IDEMPOTENCY_CONFLICT"))).toBe(false);
    expect(isTurnNotStartedConflict(null)).toBe(false);
  });
});
