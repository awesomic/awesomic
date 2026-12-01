import { describe, expect, test } from "bun:test";
import { ApiError } from "../client";
import { classifyStartHeldTaskError } from "../task-start";

const http = (status: number, body: Record<string, unknown>) => new ApiError({ status, body });

describe("classifyStartHeldTaskError", () => {
  test("402, and the plan guard's 403, mean the account still has no plan", () => {
    expect(classifyStartHeldTaskError(http(402, { code: "BILLING_QUOTA_EXCEEDED", message: "x" }))).toEqual({
      kind: "no_plan",
    });
    expect(classifyStartHeldTaskError(http(403, { code: "plan_required", message: "view only" }))).toEqual({
      kind: "no_plan",
    });
  });

  test("any other 403 is the creator-only rule, in the server's words", () => {
    expect(
      classifyStartHeldTaskError(
        http(403, { code: "FORBIDDEN", message: "Only the person who created this task can start it." }),
      ),
    ).toEqual({ kind: "not_creator", message: "Only the person who created this task can start it." });
  });

  test("400 and 409 mean the task changed under the click: reload it and say why", () => {
    expect(
      classifyStartHeldTaskError(http(409, { code: "CONFLICT", message: "This task is still being saved." })),
    ).toEqual({ kind: "changed", message: "This task is still being saved." });
    expect(classifyStartHeldTaskError(http(400, { code: "VALIDATION_ERROR", message: "model gone" })).kind).toBe(
      "changed",
    );
  });

  test("anything else is a plain failure", () => {
    expect(classifyStartHeldTaskError(http(500, { message: "boom" }))).toEqual({ kind: "failed" });
    expect(classifyStartHeldTaskError(new Error("offline"))).toEqual({ kind: "failed" });
  });
});
