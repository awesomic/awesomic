import { afterEach, describe, expect, test } from "bun:test";
import {
  formatProviderCliExitError,
  ProviderCliRunCollector,
  type ProviderCliRunDiagnostic,
  setProviderCliRunDiagnosticLoggerForTest,
} from "../provider-cli-run-diagnostics.ts";

const PROVIDERS = ["claude", "codex", "opencode", "cursor"] as const;

afterEach(() => {
  setProviderCliRunDiagnosticLoggerForTest(null);
});

describe("empty-stderr exit 1 matrix (all providers)", () => {
  for (const provider of PROVIDERS) {
    test(`${provider}: exit 1 with empty stderr emits structured diagnostic`, () => {
      const emitted: ProviderCliRunDiagnostic[] = [];
      const durable: ProviderCliRunDiagnostic[] = [];
      setProviderCliRunDiagnosticLoggerForTest((entry) => {
        emitted.push(entry);
      });

      const collector = new ProviderCliRunCollector({
        provider,
        runtime: "sandbox",
        model: `${provider}-model`,
        sandboxName: `${provider}-sbx`,
      });
      const entry = collector.finalizeAndEmit(
        {
          exit_code: 1,
          outcome: "fail",
          terminal_event: "process_exit",
          diagnostics: "",
          cmd_id: "cmd-empty",
        },
        (d) => durable.push(d),
      );

      expect(entry).not.toBeNull();
      expect(entry!.exit_code).toBe(1);
      expect(entry!.stderr_bytes).toBe(0);
      expect(entry!.diagnostics).toBe("");
      expect(entry!.outcome).toBe("fail");
      expect(entry!.provider).toBe(provider);
      expect(emitted).toHaveLength(1);
      expect(durable).toHaveLength(1);

      const message = formatProviderCliExitError(`${provider} CLI (sandbox)`, entry!);
      expect(message).toContain("exited 1");
      expect(message).toContain("stderr_bytes=0");
      expect(message).toContain("outcome=fail");
      expect(message).not.toContain("diagnostics=");
      expect(message).not.toMatch(/^.*exited 1$/);
    });
  }
});
