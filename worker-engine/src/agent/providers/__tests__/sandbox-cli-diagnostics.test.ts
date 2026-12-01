import { describe, expect, test } from "bun:test";
import {
  appendSandboxCliDiagnostic,
  MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS,
  redactSandboxCliDiagnostics,
} from "../sandbox-cli-diagnostics.ts";

describe("redactSandboxCliDiagnostics", () => {
  test("scrubs every credential shape that can ride a sandbox turn", () => {
    const input =
      "auth: Bearer abc.def-123 sandbox=sbx_tok_1 runtime=rt_do_token_2 upstream=sk-live-xyz plain text stays";
    const out = redactSandboxCliDiagnostics(input);
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).toContain("[REDACTED_SBX]");
    expect(out).toContain("[REDACTED_RT]");
    expect(out).toContain("[REDACTED_SK]");
    expect(out).toContain("plain text stays");
    expect(out).not.toContain("abc.def-123");
    expect(out).not.toContain("sbx_tok_1");
    expect(out).not.toContain("rt_do_token_2");
    expect(out).not.toContain("sk-live-xyz");
  });

  test("leaves non-credential rt/sk lookalikes without the token shape intact", () => {
    // Word-boundary guard: "start_" or "cart_" must not be mangled.
    expect(redactSandboxCliDiagnostics("restart_count=3")).toBe("restart_count=3");
  });
});

describe("appendSandboxCliDiagnostic", () => {
  test("joins chunks, skips empties, and keeps only the newest tail over the cap", () => {
    expect(appendSandboxCliDiagnostic("", "   ")).toBe("");
    const joined = appendSandboxCliDiagnostic("first", "second");
    expect(joined).toBe("first\nsecond");
    const long = appendSandboxCliDiagnostic("head-marker", "x".repeat(MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS + 50));
    expect(long.length).toBe(MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS);
    expect(long).not.toContain("head-marker");
  });

  test("redacts before joining so secrets never enter the buffer", () => {
    expect(appendSandboxCliDiagnostic("", "token rt_abc123")).toBe("token [REDACTED_RT]");
  });
});
