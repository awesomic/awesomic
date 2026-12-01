/**
 * The user-facing message extracted from an API error body.
 *
 * The client used to read `body.message` alone. The worker's canonical error
 * shape does carry it, but most routes build their `Response` by hand and send
 * only `{error: "..."}` — so those failures all reached the user as
 * "API error 413" with the real reason sitting unread in the body.
 *
 * The hard part is that the hand-built `error` field holds two different kinds
 * of value: human sentences ("User not found") and machine identifiers
 * ("payload_too_large", "InvalidAction"). Showing the first is the fix; showing
 * the second would be a regression in the other direction.
 *
 * The route-derived test below is the one that matters: instead of restating a
 * list of codes this file already knows, it reads the worker's real route
 * sources and asserts the rule holds for every error value they actually send.
 * A route adding a 26th code is covered without editing this test.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { apiErrorMessage } from "../error-message";

describe("apiErrorMessage", () => {
  test("prefers the canonical message field", () => {
    expect(apiErrorMessage({ error: "conflict", message: "That name is taken" })).toBe("That name is taken");
  });

  test("shows a human sentence sent as the error field", () => {
    expect(apiErrorMessage({ error: "User not found" })).toBe("User not found");
    expect(apiErrorMessage({ error: "Missing stripe-signature header" })).toBe("Missing stripe-signature header");
  });

  test("makes a machine code readable rather than showing the identifier", () => {
    expect(apiErrorMessage({ error: "payload_too_large" })).toBe("Payload too large");
    expect(apiErrorMessage({ error: "unsupported_media_type" })).toBe("Unsupported media type");
    expect(apiErrorMessage({ error: "conflict" })).toBe("Conflict");
  });

  test("never leaks an internal identifier to the user", () => {
    // Error class names come from WorkerError.toJSON(); those bodies carry a
    // message, so reaching here means there was none to show.
    expect(apiErrorMessage({ error: "WorkerError" })).toBeNull();
    expect(apiErrorMessage({ error: "InternalError" })).toBeNull();
    // A PascalCase identifier has no readable form at all.
    expect(apiErrorMessage({ error: "InvalidAction" })).toBeNull();
  });

  test("uses the canonical body's message rather than its error class name", () => {
    // Exactly what errorToResponse and WorkerError.toJSON() produce.
    expect(
      apiErrorMessage({ error: "WorkerError", code: "TASK_NOT_FOUND", message: "Task not found", statusCode: 404 }),
    ).toBe("Task not found");
    expect(apiErrorMessage({ error: "InternalError", code: "INTERNAL_ERROR", message: "boom", statusCode: 500 })).toBe(
      "boom",
    );
  });

  test("returns null when there is nothing readable, so the caller can use the status", () => {
    expect(apiErrorMessage({})).toBeNull();
    expect(apiErrorMessage(null)).toBeNull();
    expect(apiErrorMessage("nope")).toBeNull();
    expect(apiErrorMessage({ error: "" })).toBeNull();
    expect(apiErrorMessage({ error: "   " })).toBeNull();
    expect(apiErrorMessage({ message: 42 })).toBeNull();
  });
});

/** Every distinct string literal the worker's routes send as `error`. */
function routeErrorValues(): string[] {
  const dir = join(import.meta.dir, "../../../../worker-engine/src/api/routes");
  const values = new Set<string>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name.includes(".test.")) continue;
    const source = readFileSync(join(dir, name), "utf8");
    for (const match of source.matchAll(/\berror:\s*"([^"\\]{1,80})"/g)) values.add(match[1] as string);
  }
  return [...values].sort();
}

describe("apiErrorMessage against the worker's real route bodies", () => {
  test("the derivation finds route error values to check", () => {
    // Without this, a broken path would make every assertion below vacuous.
    expect(routeErrorValues().length).toBeGreaterThan(20);
  });

  test("no route's error value reaches the user as a raw identifier", () => {
    for (const value of routeErrorValues()) {
      const shown = apiErrorMessage({ error: value });
      if (shown === null) continue;
      // The property that matters: a snake_case identifier must not survive
      // into what the user reads. Prose is passed through untouched — product
      // names like "DigitalOcean" and single words like "Conflict" are fine —
      // so the check is specifically that no `lower_snake_case` token remains.
      const snakeToken = shown.split(/\s+/).find((token) => /^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(token));
      expect(snakeToken, `"${value}" is shown as "${shown}", still carrying an identifier`).toBeUndefined();
    }
  });

  test("a machine code is turned into words rather than dropped", () => {
    const snakeCase = routeErrorValues().filter((v) => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(v));
    expect(snakeCase.length).toBeGreaterThan(10);
    for (const value of snakeCase) {
      // Dropping these is what the old client did; every one must now surface.
      expect(apiErrorMessage({ error: value }), `"${value}" must be shown`).not.toBeNull();
    }
  });
});
