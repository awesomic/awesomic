import { describe, expect, test } from "bun:test";
import { ApiError } from "@/api/client";
import { renameFailureMessage } from "../rename-failure-message";

describe("renameFailureMessage", () => {
  test("a refusal the server explains reaches the person in its own words", () => {
    const refusal = "Renaming a Talent task after it's sent isn't available yet.";
    expect(renameFailureMessage(new ApiError({ status: 409, body: { error: refusal } }), "Try again.")).toBe(refusal);
  });

  test("a server fault or a network error gets the fallback, never an internal message", () => {
    expect(renameFailureMessage(new ApiError({ status: 500, body: { error: "pg: deadlock" } }), "Try again.")).toBe(
      "Try again.",
    );
    expect(renameFailureMessage(new TypeError("Failed to fetch"), "Try again.")).toBe("Try again.");
  });
});
