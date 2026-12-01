/**
 * Minimal structured JSON logger.
 * Outputs one JSON object per line for Docker/CloudWatch/ELK ingestion.
 * No external dependencies.
 *
 * Supports:
 * - Bound context (e.g. run_id, step_id) merged into every entry
 * - LOG_LEVEL filtering (debug/info/warn/error, default: info)
 * - request_id correlation via withContext
 * - timer() for duration tracking
 * - daily JSONL files under LOG_DIR (self-host; off when unset), same masked line as stdout
 */

import { emitSentryLog } from "@/monitoring/sentry.ts";
import { logFileSinkFromEnv } from "@/shared/log-file-sink.ts";
import { maskDeepWithActiveTurnSecrets } from "@/shared/turn-secret-mask.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** Parse LOG_LEVEL from env once at import time. */
function parseLogLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL?.toLowerCase();
  if (raw && raw in LEVEL_ORDER) return raw as LogLevel;
  return "info";
}

let currentLevel = parseLogLevel();
const FILE_SINK = logFileSinkFromEnv();

interface LogEntry {
  level: LogLevel;
  msg: string;
  ts: string;
  component: string;
  [key: string]: unknown;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

function write(
  level: LogLevel,
  component: string,
  msg: string,
  ctx?: Record<string, unknown>,
  extra?: Record<string, unknown>,
): void {
  if (!shouldLog(level)) return;

  // Every running turn's GitHub token and keychain values are masked before the line is
  // written or sent: worker logs and Sentry Logs carry no turn identity.
  const entry: LogEntry = maskDeepWithActiveTurnSecrets({
    level,
    msg,
    ts: new Date().toISOString(),
    component,
    ...ctx,
    ...extra,
  });
  const line = JSON.stringify(entry);
  if (level === "error" || level === "warn") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
  FILE_SINK?.appendLine(line);
  emitSentryLog(level, entry.msg, entry);
}

export interface Logger {
  debug(msg: string, extra?: Record<string, unknown>): void;
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
  /** Create a child logger with a sub-component name. Inherits context. */
  child(component: string): Logger;
  /** Create a child logger with additional bound context fields. */
  withContext(ctx: Record<string, unknown>): Logger;
  /**
   * Start a timer. Returns a function that logs the elapsed duration.
   * Usage: const done = log.timer("operation"); ... done();
   */
  timer(msg: string, extra?: Record<string, unknown>): () => void;
}

export function createLogger(component: string, context?: Record<string, unknown>): Logger {
  const ctx = context;
  return {
    debug: (msg, extra) => write("debug", component, msg, ctx, extra),
    info: (msg, extra) => write("info", component, msg, ctx, extra),
    warn: (msg, extra) => write("warn", component, msg, ctx, extra),
    error: (msg, extra) => write("error", component, msg, ctx, extra),
    child: (childComponent) => createLogger(`${component}:${childComponent}`, ctx),
    withContext: (newCtx) => createLogger(component, { ...ctx, ...newCtx }),
    timer(msg, extra) {
      const start = performance.now();
      return () => {
        const duration_ms = Math.round(performance.now() - start);
        write("info", component, msg, ctx, { ...extra, duration_ms });
      };
    },
  };
}

/**
 * Get the current minimum log level.
 */
export function getLogLevel(): LogLevel {
  return currentLevel;
}

/**
 * Render an error together with its full `cause` chain.
 *
 * Confinement and runtime errors deliberately wrap their trigger in `cause`
 * (for example `AgentFilesystemConfinementUnavailableError`, or
 * `SandboxUnavailableError` around a Vercel status), but `String(err)` prints
 * only the outermost message — diagnosing the 2026-07-31 confinement outage
 * took four deploy-and-observe rounds because every log line dropped the docker
 * stderr buried two causes deep. Bounded so a pathological self-referencing
 * chain cannot flood a log line.
 */
const MAX_CHAIN_DEPTH = 8;
const MAX_CHAIN_CHARS = 4_000;

/**
 * `redact` runs on each link's text before the chain is joined and bounded, so a
 * secret that would straddle the length bound is still redacted whole.
 */
export function formatErrorChain(error: unknown, redact: (text: string) => string = (text) => text): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CHAIN_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const text = redact(String(current));
    parts.push(depth === 0 ? text : `caused by: ${text}`);
    current = current instanceof Error ? current.cause : undefined;
  }
  const chain = parts.join(" | ");
  return chain.length > MAX_CHAIN_CHARS ? `${chain.slice(0, MAX_CHAIN_CHARS)}…` : chain;
}

/**
 * Test seam: one `bun test` process shares this module, so a test that reads
 * logger lines cannot pick its level through LOG_LEVEL after import. Sets the
 * level and returns the function that restores the previous one.
 */
export function overrideLogLevelForTest(level: LogLevel): () => void {
  const previous = currentLevel;
  currentLevel = level;
  return () => {
    currentLevel = previous;
  };
}
