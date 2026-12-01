/**
 * Daily JSONL log files for a self-hosted Studio: the logger's own lines, one file per UTC day
 * (`worker-YYYY-MM-DD.jsonl` under `LOG_DIR`). Off unless `LOG_DIR` is set; Production leaves it
 * unset. Old days are deleted after `LOG_RETENTION_DAYS` (default 14), and one fixed size cap
 * stops a day's file from growing past it. A file problem never breaks logging: the sink warns
 * once on stderr and stdout logging carries on.
 */

import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";

export const LOG_FILE_RETENTION_DAYS_DEFAULT = 14;
/** One fixed per-day cap. Past it the day's file stops growing until the next day. */
export const LOG_FILE_MAX_BYTES = 100 * 1024 * 1024;

const LOG_FILE_RE = /^worker-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LogFileSinkOptions {
  dir: string;
  retentionDays: number;
  maxFileBytes?: number;
  now?: () => Date;
  /** Receives the sink's own warnings; must not log through the logger (that would recurse). */
  warn?: (message: string) => void;
}

export interface LogFileSink {
  appendLine(line: string): void;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function stderrWarn(message: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: "warn", msg: message, ts: new Date().toISOString(), component: "log-file-sink" })}\n`,
  );
}

export function createLogFileSink(options: LogFileSinkOptions): LogFileSink {
  const dir = resolve(options.dir);
  const maxBytes = options.maxFileBytes ?? LOG_FILE_MAX_BYTES;
  const now = options.now ?? (() => new Date());
  const warn = options.warn ?? stderrWarn;
  let day: string | null = null;
  let fd: number | null = null;
  let bytes = 0;
  // Per day: a failed or capped day is skipped until the date changes, with one warning.
  let skipDay: string | null = null;

  function closeFile(): void {
    if (fd === null) return;
    try {
      closeSync(fd);
    } catch {
      // Already unusable; nothing more to do.
    }
    fd = null;
  }

  function deleteExpired(today: string): void {
    const cutoff = utcDay(new Date(Date.parse(`${today}T00:00:00Z`) - options.retentionDays * DAY_MS));
    for (const name of readdirSync(dir)) {
      const match = LOG_FILE_RE.exec(name);
      if (match?.[1] && match[1] < cutoff) unlinkSync(join(dir, name));
    }
  }

  function openDay(today: string): void {
    closeFile();
    day = today;
    mkdirSync(dir, { recursive: true });
    fd = openSync(join(dir, `worker-${today}.jsonl`), "a", 0o640);
    bytes = fstatSync(fd).size;
    try {
      deleteExpired(today);
    } catch (err) {
      warn(`old log files could not be deleted: ${String(err)}`);
    }
  }

  function fail(today: string, message: string): void {
    closeFile();
    skipDay = today;
    warn(message);
  }

  return {
    appendLine(line: string): void {
      const today = utcDay(now());
      if (skipDay === today) return;
      try {
        if (day !== today || fd === null) openDay(today);
        const data = `${line}\n`;
        const size = Buffer.byteLength(data);
        if (bytes + size > maxBytes) {
          fail(today, `log file for ${today} reached ${maxBytes} bytes; file logging resumes tomorrow`);
          return;
        }
        writeSync(fd as number, data);
        bytes += size;
      } catch (err) {
        fail(today, `log file write failed under LOG_DIR; stdout logging continues: ${String(err)}`);
      }
    },
  };
}

/** The sink `LOG_DIR` asks for, or `null` when file logging is off. */
export function logFileSinkFromEnv(env: Record<string, string | undefined> = process.env): LogFileSink | null {
  const dir = env.LOG_DIR?.trim();
  if (!dir) return null;
  const parsed = Number(env.LOG_RETENTION_DAYS);
  const retentionDays = Number.isInteger(parsed) && parsed >= 1 ? parsed : LOG_FILE_RETENTION_DAYS_DEFAULT;
  return createLogFileSink({ dir, retentionDays });
}
