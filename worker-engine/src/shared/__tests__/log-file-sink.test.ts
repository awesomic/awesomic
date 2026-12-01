import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogFileSink, LOG_FILE_RETENTION_DAYS_DEFAULT, logFileSinkFromEnv } from "../log-file-sink.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "log-file-sink-"));
});

afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

function clock(start: string) {
  let current = new Date(start);
  return {
    now: () => current,
    set(next: string) {
      current = new Date(next);
    },
  };
}

function lines(file: string): string[] {
  return readFileSync(file, "utf8").trimEnd().split("\n");
}

describe("log file sink", () => {
  test("appends lines to the UTC day's file and rolls to a new file when the date changes", () => {
    const time = clock("2026-10-15T23:59:59.000Z");
    const sink = createLogFileSink({ dir: root, retentionDays: 14, now: time.now, warn: () => {} });
    sink.appendLine('{"msg":"one"}');
    sink.appendLine('{"msg":"two"}');
    time.set("2026-10-16T00:00:01.000Z");
    sink.appendLine('{"msg":"three"}');

    expect(lines(join(root, "worker-2026-10-15.jsonl"))).toEqual(['{"msg":"one"}', '{"msg":"two"}']);
    expect(lines(join(root, "worker-2026-10-16.jsonl"))).toEqual(['{"msg":"three"}']);
  });

  test("keeps appending to a file that already exists after a restart", () => {
    const time = clock("2026-10-15T10:00:00.000Z");
    createLogFileSink({ dir: root, retentionDays: 14, now: time.now }).appendLine("a");
    createLogFileSink({ dir: root, retentionDays: 14, now: time.now }).appendLine("b");
    expect(lines(join(root, "worker-2026-10-15.jsonl"))).toEqual(["a", "b"]);
  });

  test("retention deletes only worker log files older than the retention window", () => {
    for (const name of [
      "worker-2026-09-30.jsonl",
      "worker-2026-10-01.jsonl",
      "worker-2026-10-02.jsonl",
      "other-2026-09-01.jsonl",
      "worker-2026-09-01.jsonl.bak",
      "notes.txt",
    ]) {
      writeFileSync(join(root, name), "x\n");
    }
    const time = clock("2026-10-15T08:00:00.000Z");
    createLogFileSink({ dir: root, retentionDays: 14, now: time.now, warn: () => {} }).appendLine("today");

    expect(readdirSync(root).sort()).toEqual([
      "notes.txt",
      "other-2026-09-01.jsonl",
      "worker-2026-09-01.jsonl.bak",
      "worker-2026-10-01.jsonl",
      "worker-2026-10-02.jsonl",
      "worker-2026-10-15.jsonl",
    ]);
  });

  test("retention runs again on the date roll", () => {
    writeFileSync(join(root, "worker-2026-10-01.jsonl"), "x\n");
    const time = clock("2026-10-15T08:00:00.000Z");
    const sink = createLogFileSink({ dir: root, retentionDays: 14, now: time.now, warn: () => {} });
    sink.appendLine("a");
    expect(existsSync(join(root, "worker-2026-10-01.jsonl"))).toBe(true);
    time.set("2026-10-16T00:00:00.000Z");
    sink.appendLine("b");
    expect(existsSync(join(root, "worker-2026-10-01.jsonl"))).toBe(false);
  });

  test("the size cap stops the day's file from growing and warns once; the next day writes again", () => {
    const warnings: string[] = [];
    const time = clock("2026-10-15T08:00:00.000Z");
    const sink = createLogFileSink({
      dir: root,
      retentionDays: 14,
      maxFileBytes: 9,
      now: time.now,
      warn: (m) => warnings.push(m),
    });
    sink.appendLine("1234");
    sink.appendLine("5678");
    sink.appendLine("9");
    sink.appendLine("0");

    expect(lines(join(root, "worker-2026-10-15.jsonl"))).toEqual(["1234"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("reached 9 bytes");

    time.set("2026-10-16T00:00:00.000Z");
    sink.appendLine("next");
    expect(lines(join(root, "worker-2026-10-16.jsonl"))).toEqual(["next"]);
  });

  test("an unwritable directory warns once and never throws", () => {
    if (process.getuid?.() === 0) return; // root ignores directory permissions
    chmodSync(root, 0o500);
    const warnings: string[] = [];
    const sink = createLogFileSink({
      dir: join(root, "logs"),
      retentionDays: 14,
      now: () => new Date("2026-10-15T08:00:00.000Z"),
      warn: (m) => warnings.push(m),
    });
    expect(() => {
      sink.appendLine("a");
      sink.appendLine("b");
    }).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("stdout logging continues");
  });

  test("LOG_DIR unset or blank means no sink; LOG_RETENTION_DAYS falls back to the default", () => {
    expect(logFileSinkFromEnv({})).toBeNull();
    expect(logFileSinkFromEnv({ LOG_DIR: "  " })).toBeNull();
    expect(LOG_FILE_RETENTION_DAYS_DEFAULT).toBe(14);

    writeFileSync(join(root, "worker-2000-01-01.jsonl"), "x\n");
    logFileSinkFromEnv({ LOG_DIR: root, LOG_RETENTION_DAYS: "not-a-number" })?.appendLine("a");
    expect(existsSync(join(root, "worker-2000-01-01.jsonl"))).toBe(false);
  });
});

describe("logger with LOG_DIR", () => {
  async function runLogger(env: Record<string, string>): Promise<void> {
    const script = [
      'import { createLogger } from "@/shared/logger.ts";',
      'createLogger("probe").info("hello file", { n: 1 });',
      'createLogger("probe").error("bad thing", { n: 2 });',
    ].join("\n");
    const child = Bun.spawn(["bun", "-e", script], {
      cwd: join(import.meta.dir, "../../.."),
      env: { PATH: Bun.env.PATH ?? "", HOME: root, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
  }

  test("writes the same JSON lines it prints, info and error alike", async () => {
    const dir = join(root, "logs");
    await runLogger({ LOG_DIR: dir });
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^worker-\d{4}-\d{2}-\d{2}\.jsonl$/);
    const entries = lines(join(dir, files[0] as string)).map((l) => JSON.parse(l));
    expect(entries.map((e) => [e.level, e.msg, e.component, e.n])).toEqual([
      ["info", "hello file", "probe", 1],
      ["error", "bad thing", "probe", 2],
    ]);
  });

  test("writes no file when LOG_DIR is unset", async () => {
    await runLogger({});
    expect(readdirSync(root).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  });
});
