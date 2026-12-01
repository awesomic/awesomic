import { describe, expect, test } from "bun:test";
import { emitStartupConfigWarnings } from "../startup-warnings.ts";

function collectWarnings(config: Parameters<typeof emitStartupConfigWarnings>[0]) {
  const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
  emitStartupConfigWarnings(config, {
    warn(message, context) {
      warnings.push({ message, context });
    },
  });
  return warnings;
}

describe("startup config warnings", () => {
  test("emits no warning for valid fraction and a non-positive legacy cap", () => {
    for (const legacyCap of [0, -1]) {
      expect(
        collectWarnings({
          agentAutoCompactTokens: legacyCap,
          agentAutoCompactWindowFraction: 0.9,
          agentAutoCompactWindowFractionInvalid: false,
        }),
      ).toEqual([]);
    }
  });

  test("emits the invalid-fraction warning exactly once", () => {
    const warnings = collectWarnings({
      agentAutoCompactTokens: 0,
      agentAutoCompactWindowFraction: 0.9,
      agentAutoCompactWindowFractionInvalid: true,
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("Invalid AGENT_AUTO_COMPACT_WINDOW_FRACTION");
    expect(warnings[0]?.context).toEqual({ fraction: 0.9 });
  });

  test("emits the retired legacy-cap warning exactly once", () => {
    const warnings = collectWarnings({
      agentAutoCompactTokens: 40_000,
      agentAutoCompactWindowFraction: 0.9,
      agentAutoCompactWindowFractionInvalid: false,
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("AGENT_AUTO_COMPACT_TOKENS is set but no longer honored");
    expect(warnings[0]?.context).toEqual({ legacy_absolute_tokens: 40_000 });
  });

  test("emits each warning once when both conditions coexist", () => {
    const warnings = collectWarnings({
      agentAutoCompactTokens: 40_000,
      agentAutoCompactWindowFraction: 0.9,
      agentAutoCompactWindowFractionInvalid: true,
    });

    expect(warnings).toHaveLength(2);
    expect(warnings.map(({ message }) => message)).toEqual([
      "Invalid AGENT_AUTO_COMPACT_WINDOW_FRACTION; using default",
      "AGENT_AUTO_COMPACT_TOKENS is set but no longer honored; auto-compaction thresholds derive from the model context window — delete the env var",
    ]);
  });

  test("emits one identifier-safe OneSignal warning without configuration material", () => {
    const secret = "private-key-sentinel";
    const warnings = collectWarnings({
      agentAutoCompactTokens: 0,
      agentAutoCompactWindowFraction: 0.9,
      agentAutoCompactWindowFractionInvalid: false,
      oneSignal: { enabled: false },
    });
    expect(warnings).toEqual([
      {
        message: "OneSignal is unconfigured; native push delivery is disabled",
        context: { event: "onesignal_unconfigured" },
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain(secret);
  });
});
