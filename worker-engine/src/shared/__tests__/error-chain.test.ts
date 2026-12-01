import { describe, expect, test } from "bun:test";
import { formatErrorChain } from "../logger.ts";

describe("formatErrorChain", () => {
  test("renders the full cause chain, which String() drops", () => {
    const docker = new Error("Vercel native provider command failed before execution");
    const wrapped = new Error("AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE: Vercel provider command unavailable", {
      cause: docker,
    });
    expect(String(wrapped)).not.toContain("before execution");
    const chain = formatErrorChain(wrapped);
    expect(chain).toContain("provider command unavailable");
    expect(chain).toContain("caused by: Error: Vercel native provider command failed before execution");
  });

  test("bounds depth on a self-referencing chain and length on a huge message", () => {
    const loop = new Error("a");
    loop.cause = loop;
    expect(formatErrorChain(loop)).toBe("Error: a");
    const huge = new Error("x".repeat(10_000));
    expect(formatErrorChain(huge).length).toBeLessThanOrEqual(4_001);
  });

  test("redacts each link before bounding, so a secret across the length bound is never half-kept", () => {
    const secret = "sk-live-0123456789abcdefghijklmnopqrstuvwxyz";
    const error = new Error(`${"x".repeat(3_980)}${secret}`);
    const plain = formatErrorChain(error);
    expect(plain).toContain(secret.slice(0, 10));
    const redacted = formatErrorChain(error, (text) => text.replaceAll(secret, "[redacted]"));
    expect(redacted).not.toContain(secret.slice(0, 10));
    expect(redacted).toContain("[redacted]");
  });

  test("handles non-Error values", () => {
    expect(formatErrorChain("plain failure")).toBe("plain failure");
  });
});

describe("SandboxUnavailableError shape (dev 2026-08-02 probe)", () => {
  test("exposes the acquire trigger the crash log used to drop", () => {
    const vercel = new Error("Status code 404 is not ok");
    const unavailable = new Error("Isolated sandbox unavailable: Status code 404 is not ok", { cause: vercel });
    unavailable.name = "SandboxUnavailableError";
    expect(formatErrorChain(unavailable)).toContain("caused by: Error: Status code 404 is not ok");
  });
});
