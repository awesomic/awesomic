import { afterEach, describe, expect, test } from "bun:test";
import {
  compactCliRunDiagnosticSummary,
  formatProviderCliExitError,
  ProviderCliRunCollector,
  type ProviderCliRunDiagnostic,
  setProviderCliRunDiagnosticLoggerForTest,
} from "../provider-cli-run-diagnostics.ts";

afterEach(() => {
  setProviderCliRunDiagnosticLoggerForTest(null);
});

describe("ProviderCliRunCollector", () => {
  test("finalizes exit 1 with empty stderr (stderr_bytes: 0) and emits once", () => {
    const emitted: ProviderCliRunDiagnostic[] = [];
    setProviderCliRunDiagnosticLoggerForTest((entry) => {
      emitted.push(entry);
    });
    const durable: ProviderCliRunDiagnostic[] = [];
    const collector = new ProviderCliRunCollector({
      provider: "codex",
      runtime: "sandbox",
      model: "gpt-test",
      sandboxName: "sbx-test",
    });

    const entry = collector.finalizeAndEmit(
      {
        exit_code: 1,
        outcome: "fail",
        terminal_event: "process_exit",
        diagnostics: "",
        cmd_id: "cmd-1",
      },
      (d) => durable.push(d),
    );

    expect(entry).not.toBeNull();
    expect(entry!.exit_code).toBe(1);
    expect(entry!.stderr_bytes).toBe(0);
    expect(entry!.stdout_bytes).toBe(0);
    expect(entry!.diagnostics).toBe("");
    expect(entry!.outcome).toBe("fail");
    expect(entry!.provider).toBe("codex");
    expect(emitted).toHaveLength(1);
    expect(durable).toHaveLength(1);
    // Second finalize is a no-op.
    expect(collector.finalizeAndEmit({ exit_code: 1, outcome: "fail", terminal_event: "process_exit" })).toBeNull();
    expect(emitted).toHaveLength(1);
  });

  test("redacts secrets in diagnostics and error summary", () => {
    const collector = new ProviderCliRunCollector({
      provider: "claude",
      runtime: "sandbox",
      model: "claude-test",
    });
    collector.addStderrBytes(40);
    const entry = collector.finalize({
      exit_code: 2,
      outcome: "fail",
      terminal_event: "process_exit",
      diagnostics: "auth Bearer abc.def token=sk-secret-value sbx_tok_abc failed",
    });
    expect(entry.diagnostics).toContain("Bearer [REDACTED]");
    expect(entry.diagnostics).toContain("[REDACTED_SK]");
    expect(entry.diagnostics).toContain("[REDACTED_SBX]");
    expect(entry.diagnostics).not.toContain("sk-secret-value");
    expect(entry.diagnostics).not.toContain("sbx_tok_abc");
    expect(entry.diagnostics).not.toContain("abc.def");

    const message = formatProviderCliExitError("claude CLI (sandbox)", entry);
    expect(message).toContain("exited 2");
    expect(message).toContain("stderr_bytes=40");
    expect(message).toContain("outcome=fail");
    expect(message).not.toContain("sk-secret-value");
    expect(message).not.toContain("sbx_tok_abc");
    expect(message).not.toContain("diagnostics=");
    expect(message).not.toContain("Bearer");
    expect(message).not.toContain("failed");
  });

  test("compact summary exposes operator fields without diagnostics body", () => {
    const collector = new ProviderCliRunCollector({
      provider: "opencode",
      runtime: "sandbox",
      model: "oc-test",
    });
    collector.addStderrBytes(12);
    const entry = collector.finalize({
      exit_code: 1,
      outcome: "fail",
      terminal_event: "process_exit",
      diagnostics: "boom",
    });
    expect(compactCliRunDiagnosticSummary(entry)).toEqual({
      provider: "opencode",
      runtime: "sandbox",
      exit_code: 1,
      stderr_bytes: 12,
      outcome: "fail",
      terminal_event: "process_exit",
    });
  });
});
