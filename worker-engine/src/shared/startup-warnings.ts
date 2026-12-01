import type { WorkerConfig } from "./config.ts";

export interface StartupWarningLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

/** Emit configuration warnings once from the process bootstrap. */
export function emitStartupConfigWarnings(
  config: Pick<
    WorkerConfig,
    "agentAutoCompactTokens" | "agentAutoCompactWindowFraction" | "agentAutoCompactWindowFractionInvalid"
  > & {
    oneSignal?: WorkerConfig["oneSignal"];
  },
  logger: StartupWarningLogger,
): void {
  if (config.agentAutoCompactWindowFractionInvalid) {
    logger.warn("Invalid AGENT_AUTO_COMPACT_WINDOW_FRACTION; using default", {
      fraction: config.agentAutoCompactWindowFraction,
    });
  }

  if (config.agentAutoCompactTokens > 0) {
    logger.warn(
      "AGENT_AUTO_COMPACT_TOKENS is set but no longer honored; auto-compaction thresholds derive from the model context window — delete the env var",
      { legacy_absolute_tokens: config.agentAutoCompactTokens },
    );
  }
  if (config.oneSignal && !config.oneSignal.enabled)
    logger.warn("OneSignal is unconfigured; native push delivery is disabled", { event: "onesignal_unconfigured" });
}
