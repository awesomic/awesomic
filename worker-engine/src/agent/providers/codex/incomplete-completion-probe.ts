/**
 * One report per Codex turn that ends without a final assistant message.
 *
 * Such a turn fails although its tool work finished, and in production its
 * transcript misses command results far more often than other turns do (9.4%
 * vs 0.4% of command calls, 2026-10-05). Two causes fit: the sandbox log
 * stream lost events on the way to the worker, or the Codex CLI itself ended
 * the turn without them. This report separates them by putting three views of
 * the same turn side by side — what the stream transport did, what our parser
 * received, and what Codex wrote to its own rollout log in the sandbox. It
 * carries event types and counts only, never provider text.
 */
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ProviderCliRunDiagnostic } from "../provider-cli-run-diagnostics.ts";
import type { ThinCodexStreamProbe } from "./thin-stream-parser.ts";

const log = createLogger("codex-incomplete-completion");

export const CODEX_INCOMPLETE_COMPLETION_PROBE_EVENT = "codex_incomplete_completion_probe";
const ROLLOUT_SUMMARY_TIMEOUT_MS = 10_000;
const ROLLOUT_SUMMARY_MAX_CHARS = 2_000;
/** A long session's rollout grows without bound; the turn's end is all the report needs. */
export const CODEX_ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Summarises the newest rollout under `<codexHome>/sessions` from its last user
 * message on: a count per record kind, the last kinds, and whether an
 * assistant message follows the last tool output. Reads types only, and only
 * the file's last `tailBytes` (argv: tailBytes, codexHome), so a huge session
 * cannot exhaust the sandbox; `truncated` says when the window cut the file.
 * A type that is not a short identifier is reported as `other`, so text a
 * provider put in a type field never reaches the log.
 */
export const CODEX_ROLLOUT_SUMMARY_SCRIPT = `
const fs = require("fs"), path = require("path");
let best = null;
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/^rollout-.*\\.jsonl$/.test(entry.name)) {
      const mtime = fs.statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { file, mtime };
    }
  }
};
const [tailArg, home] = process.argv.slice(-2);
try { walk(path.join(home, "sessions")); } catch {}
if (!best) { console.log(JSON.stringify({ rollout: "missing" })); process.exit(0); }
const size = fs.statSync(best.file).size;
const length = Math.min(size, Number(tailArg));
const buffer = Buffer.alloc(length);
const fd = fs.openSync(best.file, "r");
fs.readSync(fd, buffer, 0, length, size - length);
fs.closeSync(fd);
const truncated = length < size;
const lines = buffer.toString("utf8").split("\\n");
if (truncated) lines.shift();
const safe = (value) => (typeof value === "string" && /^[a-z0-9_.]{1,40}$/.test(value) ? value : value ? "other" : "");
const kinds = [];
let turnStart = 0;
for (const line of lines) {
  if (!line.trim()) continue;
  let record;
  try { record = JSON.parse(line); } catch { kinds.push("unparsed"); continue; }
  const payload = record && typeof record.payload === "object" && record.payload ? record.payload : {};
  const role = payload.role ? ":" + safe(payload.role) : "";
  const kind = safe(record.type) + ":" + safe(payload.type) + role;
  if (kind === "response_item:message:user" || kind === "event_msg:user_message") turnStart = kinds.length + 1;
  kinds.push(kind);
}
const turn = kinds.slice(turnStart);
const counts = {};
for (const kind of turn) counts[kind] = (counts[kind] || 0) + 1;
const lastIndex = (test) => { for (let i = turn.length - 1; i >= 0; i--) if (test(turn[i])) return i; return -1; };
const lastAssistant = lastIndex((k) => k === "response_item:message:assistant" || k === "event_msg:agent_message");
const lastToolOutput = lastIndex((k) => /_output$|exec_command_end/.test(k));
console.log(JSON.stringify({
  rollout: "found",
  truncated,
  records: turn.length,
  counts,
  last_kinds: turn.slice(-8),
  assistant_after_last_tool_output: lastAssistant > lastToolOutput,
}));
`;

export async function summarizeCodexRollout(input: {
  sandbox: Pick<SandboxHandle, "runCommand">;
  codexHome: string;
  cwd: string;
  filesystemPolicy: AgentFilesystemPolicy;
}): Promise<unknown> {
  try {
    const result = await input.sandbox.runCommand(
      "bun",
      ["-e", CODEX_ROLLOUT_SUMMARY_SCRIPT, String(CODEX_ROLLOUT_TAIL_BYTES), input.codexHome],
      {
        cwd: input.cwd,
        filesystemPolicy: input.filesystemPolicy,
        timeoutMs: ROLLOUT_SUMMARY_TIMEOUT_MS,
      },
    );
    if (result.exitCode !== 0) return { rollout: "unreadable", exit_code: result.exitCode };
    return JSON.parse(result.stdout.trim().slice(0, ROLLOUT_SUMMARY_MAX_CHARS)) as unknown;
  } catch (error) {
    return { rollout: "unreadable", error: error instanceof Error ? error.name : typeof error };
  }
}

/** Never throws: the turn's own failure must reach the user unchanged. */
export async function reportCodexIncompleteCompletion(input: {
  diagnostic: ProviderCliRunDiagnostic;
  stream: ThinCodexStreamProbe;
  transport: { followerRestarts: number };
  summarizeRollout: () => Promise<unknown>;
}): Promise<void> {
  try {
    log.warn("codex turn ended without a final response", {
      event: CODEX_INCOMPLETE_COMPLETION_PROBE_EVENT,
      sandbox_name: input.diagnostic.sandbox_name,
      cmd_id: input.diagnostic.cmd_id,
      exit_code: input.diagnostic.exit_code,
      terminal_event: input.diagnostic.terminal_event,
      stdout_bytes: input.diagnostic.stdout_bytes,
      follower_restarts: input.transport.followerRestarts,
      parser_events: input.stream.eventsParsed,
      parser_items_started: input.stream.itemsStarted,
      parser_items_completed: input.stream.itemsCompleted,
      parser_last_events: input.stream.lastEventTypes.join(","),
      rollout: JSON.stringify(await input.summarizeRollout()),
    });
  } catch (error) {
    log.warn("codex incomplete completion probe failed", {
      event: CODEX_INCOMPLETE_COMPLETION_PROBE_EVENT,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}
