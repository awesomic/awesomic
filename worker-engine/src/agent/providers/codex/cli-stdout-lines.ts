/**
 * Reads the stdout lines of `codex exec --json` for every Codex CLI reader — the
 * classic lanes (Vercel Sandbox and host) and the thin core — so all of them
 * treat a line they cannot read the same way.
 *
 * A trimmed stdout line is either a JSON event or something Studio cannot read:
 * a `{` line that does not parse (a record cut short on its way out) or plain
 * text. Neither may end a turn the CLI otherwise finished, and neither is kept
 * here: a cut record carries project paths and command output, so only line
 * counts and byte totals leave this module. The turn's own terminal record still
 * decides the outcome — when the cut record WAS that record, the lane's
 * no-terminal-event fence reports the turn as unconfirmed instead of complete.
 */
import { createLogger } from "@/shared/logger.ts";
import type { CodexCliTerminalEvent } from "./cli-terminal-state.ts";

const log = createLogger("codex-cli-stdout");

export type CodexCliStdoutLine = { kind: "event"; raw: unknown } | { kind: "unparseable" } | { kind: "text" };

/** Counts only — never the lines themselves. */
export interface CodexCliUnreadStdout {
  unparseable_lines: number;
  unparseable_bytes: number;
  non_json_lines: number;
  non_json_bytes: number;
}

export interface CodexCliStdoutLines {
  /** Classifies one trimmed, non-empty stdout line and counts it when it is not an event. */
  read(trimmed: string): CodexCliStdoutLine;
  /** What this stream could not read, or null when every line was an event. */
  unread(): CodexCliUnreadStdout | null;
}

export function createCodexCliStdoutLines(): CodexCliStdoutLines {
  const counts: CodexCliUnreadStdout = {
    unparseable_lines: 0,
    unparseable_bytes: 0,
    non_json_lines: 0,
    non_json_bytes: 0,
  };
  return {
    read(trimmed) {
      if (!trimmed.startsWith("{")) {
        counts.non_json_lines += 1;
        counts.non_json_bytes += Buffer.byteLength(trimmed, "utf8");
        return { kind: "text" };
      }
      try {
        return { kind: "event", raw: JSON.parse(trimmed) as unknown };
      } catch {
        counts.unparseable_lines += 1;
        counts.unparseable_bytes += Buffer.byteLength(trimmed, "utf8");
        return { kind: "unparseable" };
      }
    },
    unread() {
      return counts.unparseable_lines > 0 || counts.non_json_lines > 0 ? { ...counts } : null;
    },
  };
}

export interface CodexCliUnreadStdoutReport extends CodexCliUnreadStdout {
  core: "classic" | "thin";
  runtime: "sandbox" | "local";
  exit_code: number;
  model: string;
  codex_terminal_event: CodexCliTerminalEvent | null;
}

const logUnreadStdout = (report: CodexCliUnreadStdoutReport): void =>
  log.warn("codex CLI stdout had lines Studio could not read", { ...report });
let unreadStdoutLogger: (report: CodexCliUnreadStdoutReport) => void = logUnreadStdout;

export function setCodexUnreadStdoutLoggerForTest(logger: ((report: CodexCliUnreadStdoutReport) => void) | null): void {
  unreadStdoutLogger = logger ?? logUnreadStdout;
}

/**
 * One operator line per CLI exit whose stdout held lines Studio could not read,
 * whatever the exit — a clean exit used to discard them without a trace.
 */
export function reportCodexUnreadStdout(
  lines: Pick<CodexCliStdoutLines, "unread">,
  context: Omit<CodexCliUnreadStdoutReport, keyof CodexCliUnreadStdout>,
): void {
  const unread = lines.unread();
  if (unread) unreadStdoutLogger({ ...context, ...unread });
}
