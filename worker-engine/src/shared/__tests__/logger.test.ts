/**
 * Tests for the structured JSON logger.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as sentry from "@/monitoring/sentry.ts";
import { createLogger, getLogLevel, overrideLogLevelForTest } from "../logger.ts";
import { createTurnSecretMask, REDACTED_KEYCHAIN_VALUE, registerActiveTurnSecretMask } from "../turn-secret-mask.ts";

describe("Logger", () => {
  let stdoutLines: string[];
  let stderrLines: string[];
  let origStdoutWrite: typeof process.stdout.write;
  let origStderrWrite: typeof process.stderr.write;
  let restoreLogLevel: () => void;

  beforeEach(() => {
    // These assertions read info lines and expect debug to be filtered: pin
    // the default level whatever LOG_LEVEL the test process started with.
    restoreLogLevel = overrideLogLevelForTest("info");
    stdoutLines = [];
    stderrLines = [];
    origStdoutWrite = process.stdout.write;
    origStderrWrite = process.stderr.write;

    process.stdout.write = ((chunk: string) => {
      stdoutLines.push(chunk.trim());
      return true;
    }) as typeof process.stdout.write;

    process.stderr.write = ((chunk: string) => {
      stderrLines.push(chunk.trim());
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    restoreLogLevel();
  });

  test("info writes JSON to stdout", () => {
    const log = createLogger("main");
    log.info("Server started");

    expect(stdoutLines).toHaveLength(1);
    const entry = JSON.parse(stdoutLines[0]!);
    expect(entry.level).toBe("info");
    expect(entry.msg).toBe("Server started");
    expect(entry.component).toBe("main");
    expect(entry.ts).toBeDefined();
  });

  test("error writes JSON to stderr", () => {
    const log = createLogger("db");
    log.error("Connection failed", { code: "ECONNREFUSED" });

    expect(stderrLines).toHaveLength(1);
    const entry = JSON.parse(stderrLines[0]!);
    expect(entry.level).toBe("error");
    expect(entry.msg).toBe("Connection failed");
    expect(entry.component).toBe("db");
    expect(entry.code).toBe("ECONNREFUSED");
  });

  test("warn writes to stderr", () => {
    const log = createLogger("queue");
    log.warn("Queue depth high", { depth: 100 });

    expect(stderrLines).toHaveLength(1);
    const entry = JSON.parse(stderrLines[0]!);
    expect(entry.level).toBe("warn");
    expect(entry.depth).toBe(100);
  });

  test("debug is filtered when LOG_LEVEL defaults to info", () => {
    const log = createLogger("worker");
    log.debug("Processing job");

    // Default LOG_LEVEL is "info", so debug messages are filtered out
    expect(stdoutLines).toHaveLength(0);
  });

  test("child creates namespaced logger", () => {
    const log = createLogger("main");
    const child = log.child("redis");
    child.info("Connected");

    expect(stdoutLines).toHaveLength(1);
    const entry = JSON.parse(stdoutLines[0]!);
    expect(entry.component).toBe("main:redis");
  });

  test("extra fields are merged into entry", () => {
    const log = createLogger("api");
    log.info("Request handled", { method: "POST", path: "/agent", status: 200 });

    const entry = JSON.parse(stdoutLines[0]!);
    expect(entry.method).toBe("POST");
    expect(entry.path).toBe("/agent");
    expect(entry.status).toBe(200);
  });

  test("ts is valid ISO 8601", () => {
    const log = createLogger("test");
    log.info("check timestamp");

    const entry = JSON.parse(stdoutLines[0]!);
    const date = new Date(entry.ts);
    expect(date.toISOString()).toBe(entry.ts);
  });

  test("a running turn's keychain value is masked in the Sentry log message and attributes", () => {
    const value = "fake-keychain-value-for-logs-01";
    const emit = spyOn(sentry, "emitSentryLog").mockImplementation(() => {});
    const release = registerActiveTurnSecretMask(
      createTurnSecretMask([{ value, replacement: REDACTED_KEYCHAIN_VALUE }]),
    );
    let calls: typeof emit.mock.calls;
    try {
      createLogger("main").warn(`login failed with ${value}`, { stderr: [`KEY=${value}`] });
      calls = [...emit.mock.calls];
    } finally {
      release();
      emit.mockRestore();
    }
    const [, message, attributes] = calls[0] ?? [];
    expect(message).toBe(`login failed with ${REDACTED_KEYCHAIN_VALUE}`);
    expect(JSON.stringify(attributes)).not.toContain(value);
    expect(attributes?.stderr).toEqual([`KEY=${REDACTED_KEYCHAIN_VALUE}`]);
    expect(stderrLines.join("\n")).not.toContain(value);
    expect(JSON.parse(stderrLines[0]!).stderr).toEqual([`KEY=${REDACTED_KEYCHAIN_VALUE}`]);
  });

  test("a running turn's keychain value never reaches the worker's stdout log line", () => {
    const value = "fake-keychain-value-for-logs-02";
    const release = registerActiveTurnSecretMask(
      createTurnSecretMask([{ value, replacement: REDACTED_KEYCHAIN_VALUE }]),
    );
    try {
      createLogger("main").info(`calling the API with ${value}`, { header: `Bearer ${value}` });
    } finally {
      release();
    }
    expect(stdoutLines.join("\n")).not.toContain(value);
    const entry = JSON.parse(stdoutLines[0]!);
    expect(entry.msg).toBe(`calling the API with ${REDACTED_KEYCHAIN_VALUE}`);
    expect(entry.header).toBe(`Bearer ${REDACTED_KEYCHAIN_VALUE}`);
  });
});

describe("log level", () => {
  test("defaults to info when LOG_LEVEL is unset, and reads it once at import", () => {
    const levelIn = (logLevel?: string) => {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
      if (logLevel !== undefined) env.LOG_LEVEL = logLevel;
      const result = Bun.spawnSync(
        [
          process.execPath,
          // bun loads worker-engine/.env for -e too; a developer's LOG_LEVEL there must not decide this.
          "--no-env-file",
          "-e",
          `import { getLogLevel } from "${import.meta.dir}/../logger.ts"; console.log(getLogLevel());`,
        ],
        { env, cwd: `${import.meta.dir}/../../..` },
      );
      return result.stdout.toString().trim();
    };
    expect(levelIn()).toBe("info");
    expect(levelIn("ERROR")).toBe("error");
    expect(levelIn("verbose")).toBe("info");
  });

  test("a test override applies until its restore runs, then the previous level returns", () => {
    const before = getLogLevel();
    const restoreOuter = overrideLogLevelForTest("debug");
    const restoreInner = overrideLogLevelForTest("error");
    expect(getLogLevel()).toBe("error");
    restoreInner();
    expect(getLogLevel()).toBe("debug");
    restoreOuter();
    expect(getLogLevel()).toBe(before);
  });
});
