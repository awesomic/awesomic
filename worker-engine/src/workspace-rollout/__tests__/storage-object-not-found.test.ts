import { describe, expect, test } from "bun:test";
import { isStorageObjectNotFoundError } from "../storage-object-not-found.ts";

/**
 * The predicate decides whether a real user file may be dropped from a
 * migrated project. Every case below is written from that angle: the "true"
 * cases must be genuinely absent objects, and the "false" cases are failures
 * where skipping would lose data.
 */
describe("storage object not-found classification", () => {
  test("treats a LocalDisk ENOENT from the stream read as a missing object", () => {
    // Exact shape Bun raises on the first read() of Bun.file(missing).stream().
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/srv/files/gone.bin'"), {
      code: "ENOENT",
      errno: -2,
      syscall: "open",
      path: "/srv/files/gone.bin",
    });
    expect(isStorageObjectNotFoundError(enoent)).toBe(true);
  });

  test("treats the object-store not-found vocabulary as a missing object", () => {
    const noSuchKey = Object.assign(new Error("NoSuchKey"), { name: "S3Error", code: "NoSuchKey" });
    const notFound = Object.assign(new Error("NotFound"), { name: "S3Error", code: "NotFound" });
    const status404 = Object.assign(new Error("not found"), { name: "S3Error", status: 404 });
    const statusCode404 = Object.assign(new Error("not found"), { name: "S3Error", statusCode: 404 });
    for (const error of [noSuchKey, notFound, status404, statusCode404]) {
      expect(isStorageObjectNotFoundError(error)).toBe(true);
    }
  });

  test("never classifies a transient, permission, throttling, or 5xx failure as missing", () => {
    // Skipping any of these would silently drop a file that still exists.
    const cases: Array<[string, unknown]> = [
      ["500", Object.assign(new Error("InternalError"), { name: "S3Error", code: "InternalError", status: 500 })],
      ["503", Object.assign(new Error("ServiceUnavailable"), { name: "S3Error", status: 503 })],
      ["403", Object.assign(new Error("AccessDenied"), { name: "S3Error", code: "AccessDenied", status: 403 })],
      ["throttled", Object.assign(new Error("SlowDown"), { name: "S3Error", code: "SlowDown", status: 503 })],
      ["connection reset", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" })],
      ["dns failure", Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" })],
      ["socket timeout", Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })],
      ["permission denied on disk", Object.assign(new Error("EACCES"), { code: "EACCES", syscall: "open" })],
      ["is a directory", Object.assign(new Error("EISDIR"), { code: "EISDIR" })],
      ["bun missing credentials", Object.assign(new Error("missing creds"), { code: "ERR_S3_MISSING_CREDENTIALS" })],
      ["bun invalid signature", Object.assign(new Error("bad sig"), { code: "ERR_S3_INVALID_SIGNATURE" })],
    ];
    for (const [label, error] of cases) {
      expect(isStorageObjectNotFoundError(error), label).toBe(false);
    }
  });

  test("never reclassifies the projection's own deadline or bound errors", () => {
    // These are plain Errors raised by the projection itself. A slow or
    // oversized object is present, not absent.
    for (const code of [
      "PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_TIME_EXCEEDED",
      "PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_STEPS_EXCEEDED",
      "PROJECT_WORKSPACE_ROLLOUT_FILE_BYTES_EXCEEDED",
      "PROJECT_WORKSPACE_ROLLOUT_STORAGE_HASH_MISMATCH",
    ]) {
      expect(isStorageObjectNotFoundError(new Error(code)), code).toBe(false);
    }
  });

  test("does not match on message text alone", () => {
    // A 5xx whose message merely mentions a 404-ish key must still abort;
    // this is where the lenient delete()-path predicate would over-match.
    const misleading = Object.assign(new Error("InternalError while reading key files/404/NoSuchKey.bin"), {
      name: "S3Error",
      status: 500,
    });
    expect(isStorageObjectNotFoundError(misleading)).toBe(false);
  });

  test("is safe on non-error inputs", () => {
    for (const value of [null, undefined, "ENOENT", 404, { code: 404 }, {}]) {
      expect(isStorageObjectNotFoundError(value), String(value)).toBe(false);
    }
  });
});
