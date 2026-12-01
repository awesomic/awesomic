import { describe, expect, test } from "bun:test";
import { failureMetadataFromPayload, fallbackFailureMetadata } from "../tool-failure-identity.ts";

describe("tool failure identity", () => {
  test("derives stable identities for equivalent failures and separates classes", () => {
    const timeoutA = failureMetadataFromPayload({
      error: "Request to https://redacted.invalid/a timed out after 10 seconds",
    });
    const timeoutB = failureMetadataFromPayload({
      failure: "Request to https://redacted.invalid/b timed out after 30 seconds",
    });
    const dns = failureMetadataFromPayload({ failure: "getaddrinfo ENOTFOUND redacted.invalid" });

    expect(timeoutA).toEqual(timeoutB);
    expect(timeoutA).toEqual({ failureClass: "timeout", identity: "tool-failure:v1:timeout" });
    expect(dns).toEqual({ failureClass: "dns", identity: "tool-failure:v1:dns" });
    expect(dns?.identity).not.toBe(timeoutA?.identity);
  });

  test("finds structural exit failures after oversized stdout", () => {
    const failure = failureMetadataFromPayload({
      output: {
        stdout: "x".repeat(100_000),
        exitCode: 9,
      },
    });
    expect(failure).toEqual({ failureClass: "process_exit", identity: "tool-failure:v1:process_exit" });
  });

  test("classifies a missing workspace file separately from opaque provider failures", () => {
    expect(
      failureMetadataFromPayload({ error: { errorMessage: "File not found" } }, { toolName: "readToolCall" }),
    ).toEqual({
      failureClass: "missing_file",
      identity: "tool-failure:v1:missing_file",
    });
    expect(failureMetadataFromPayload({ error: { errorMessage: "File not found" } })).toEqual({
      failureClass: "process_exit",
      identity: "tool-failure:v1:process_exit",
    });
    expect(
      failureMetadataFromPayload({ failure: "ENOENT: no such file or directory" }, { toolName: "readToolCall" }),
    ).toEqual({
      failureClass: "process_exit",
      identity: "tool-failure:v1:process_exit",
    });
  });

  test("returns bounded opaque metadata for unclassified and malformed failures", () => {
    const privateFailureText = "synthetic-private-payload-that-must-not-survive";
    const unknown = fallbackFailureMetadata({ detail: privateFailureText });
    const malformed = fallbackFailureMetadata(
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("synthetic malformed payload");
          },
        },
      ),
    );

    expect(unknown.identity.length).toBeLessThanOrEqual(64);
    expect(unknown.identity).not.toContain(privateFailureText);
    expect(malformed).toEqual({
      failureClass: "unknown",
      identity: expect.stringMatching(/^tool-failure:v1:unknown:[0-9a-f]{16}$/),
    });
  });
});
