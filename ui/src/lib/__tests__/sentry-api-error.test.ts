import { describe, expect, test } from "bun:test";

import { ApiError } from "../../api/client";
import { shouldReportApiError } from "../sentry-api-error";

function apiError(status: number, message: string, code?: string): ApiError {
  return new ApiError({ status, body: { message, ...(code ? { code } : {}) } });
}

describe("shouldReportApiError", () => {
  test("files HTTP 500, 502, and 503 ApiErrors", () => {
    for (const status of [500, 502, 503]) {
      expect(shouldReportApiError(apiError(status, "generic service failure"))).toBe(true);
    }
  });

  test("files the production database timeout shape", () => {
    expect(shouldReportApiError(apiError(503, "timeout exceeded when trying to connect", "upstream_down"))).toBe(true);
  });

  test("drops routine 4xx ApiErrors", () => {
    const routineErrors: Array<[number, string, string?]> = [
      [401, "Invalid credentials"],
      [404, "project not found: not_found", "not_found"],
      [404, "Task not found", "not_found"],
      [403, "You do not have access to this task", "forbidden"],
      [409, "Username is already taken", "conflict"],
    ];

    for (const [status, message, code] of routineErrors) {
      expect(shouldReportApiError(apiError(status, message, code))).toBe(false);
    }
  });

  test("fails open when status is missing", () => {
    const error = apiError(404, "generic client failure");
    (error as unknown as { status?: unknown }).status = undefined;

    expect(shouldReportApiError(error)).toBe(true);
  });

  test("fails open when status is non-numeric", () => {
    const error = apiError(404, "generic client failure");
    (error as unknown as { status: unknown }).status = "404";

    expect(shouldReportApiError(error)).toBe(true);
  });

  test("files a schema mismatch even at HTTP 200", () => {
    const error = new ApiError({ kind: "schema_mismatch", status: 200, issues: [], received: {} });

    expect(shouldReportApiError(error)).toBe(true);
  });

  test("leaves non-ApiError failures outside this predicate", () => {
    expect(shouldReportApiError(new Error("generic failure"))).toBeUndefined();
    expect(shouldReportApiError("generic failure")).toBeUndefined();
  });

  test("reports a synthetic status-0 transport failure (api/files.ts XHR onerror)", () => {
    expect(shouldReportApiError(new ApiError({ status: 0, body: "network" }))).toBe(true);
  });

  test("reports a status outside the 4xx band that is not a 5xx", () => {
    expect(shouldReportApiError(new ApiError({ status: 302, body: {} }))).toBe(true);
  });
});
