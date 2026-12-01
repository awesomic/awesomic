import { describe, expect, test } from "bun:test";
import { ApiError } from "../../api/client";
import { runHandledAuthAction, shouldReportHandledAuthFailure } from "../handled-auth-action";

describe("runHandledAuthAction", () => {
  test("returns the value when the action succeeds", async () => {
    expect(await runHandledAuthAction(async () => 42)).toEqual({ ok: true, value: 42 });
  });

  test("consumes a rejection so it never becomes an unhandled rejection, and hands it back", async () => {
    const error = new ApiError({ status: 401, body: { message: "Invalid credentials" } });
    expect(
      await runHandledAuthAction(async () => {
        throw error;
      }),
    ).toEqual({ ok: false, error });
  });
});

describe("shouldReportHandledAuthFailure", () => {
  test("does not report a routine 4xx the store already rendered", () => {
    expect(
      shouldReportHandledAuthFailure(new ApiError({ status: 401, body: { message: "Invalid credentials" } })),
    ).toBe(false);
    expect(
      shouldReportHandledAuthFailure(new ApiError({ status: 409, body: { message: "Username is already taken" } })),
    ).toBe(false);
  });

  test("reports a 5xx login failure — consuming it must not hide a real outage", () => {
    expect(
      shouldReportHandledAuthFailure(
        new ApiError({ status: 503, body: { message: "timeout exceeded when trying to connect" } }),
      ),
    ).toBe(true);
  });

  test("reports a schema mismatch even at HTTP 200", () => {
    expect(
      shouldReportHandledAuthFailure(new ApiError({ kind: "schema_mismatch", status: 200, issues: [], received: {} })),
    ).toBe(true);
  });

  test("reports a synthetic status-0 transport failure", () => {
    expect(shouldReportHandledAuthFailure(new ApiError({ status: 0, body: "network" }))).toBe(true);
  });

  test("reports a non-ApiError bug thrown from the store", () => {
    expect(shouldReportHandledAuthFailure(new TypeError("store bug"))).toBe(true);
  });
});
