/**
 * Codex's context observation: the prompt size of the thread's latest request.
 *
 * `codex exec --json` reports only `total_token_usage` — the thread's running
 * sum over every request (codex-rs `TokenUsageInfo::append_last_usage`) — which
 * is a spend total, never a context size. Codex does record the per-request
 * number in its own rollout log: every request appends an `event_msg`
 * `token_count` record whose `info.last_token_usage.input_tokens` is that
 * request's whole input (OpenAI semantics: cached and cache-write tokens are
 * subsets of it). After a completed turn every Codex path reads the newest such
 * record from the thread's rollout and reports it as `context.observed`.
 */
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { contextObservedEvent, type NormalizedEvent } from "../normalized-event.ts";

const ROLLOUT_CONTEXT_TIMEOUT_MS = 10_000;
/** Codex writes a `token_count` after every request, so the newest one sits near the end. */
export const CODEX_ROLLOUT_CONTEXT_TAIL_BYTES = 1024 * 1024;

/**
 * Prints `{"context_tokens": <n|null>}` for the newest rollout of the thread
 * (argv: tailBytes, codexHome, threadId — an empty threadId takes the newest
 * rollout). Filtering by thread keeps a spawned sub-agent's own rollout out.
 * Reads only the file's last `tailBytes` and prints only the number, so no
 * provider text leaves the runtime.
 */
export const CODEX_ROLLOUT_CONTEXT_SCRIPT = `
const fs = require("fs"), path = require("path");
const [tailArg, home, threadId] = process.argv.slice(-3);
let best = null;
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/^rollout-.*\\.jsonl$/.test(entry.name) && (!threadId || entry.name.endsWith(threadId + ".jsonl"))) {
      const mtime = fs.statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { file, mtime };
    }
  }
};
try { walk(path.join(home, "sessions")); } catch {}
let tokens = null;
if (best) {
  const size = fs.statSync(best.file).size;
  const length = Math.min(size, Number(tailArg));
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(best.file, "r");
  fs.readSync(fd, buffer, 0, length, size - length);
  fs.closeSync(fd);
  const lines = buffer.toString("utf8").split("\\n");
  for (let i = lines.length - 1; i >= 0 && tokens === null; i--) {
    if (!lines[i].includes("token_count")) continue;
    let record;
    try { record = JSON.parse(lines[i]); } catch { continue; }
    const payload = record && record.type === "event_msg" ? record.payload : null;
    const last = payload && payload.type === "token_count" && payload.info ? payload.info.last_token_usage : null;
    if (last && Number.isSafeInteger(last.input_tokens) && last.input_tokens > 0) tokens = last.input_tokens;
  }
}
console.log(JSON.stringify({ context_tokens: tokens }));
`;

/** Runs `bun -e <script> ...args` where the thread's CODEX_HOME lives: a sandbox or the worker host. */
export type CodexRolloutScriptRunner = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ exitCode: number; stdout: string }>;

/** The thread's CODEX_HOME is inside the turn sandbox. */
export function sandboxCodexRolloutScriptRunner(
  sandbox: Pick<SandboxHandle, "runCommand">,
  options: { cwd: string; filesystemPolicy?: AgentFilesystemPolicy },
): CodexRolloutScriptRunner {
  return async (args, timeoutMs) => {
    const result = await sandbox.runCommand("bun", ["-e", CODEX_ROLLOUT_CONTEXT_SCRIPT, ...args], {
      cwd: options.cwd,
      ...(options.filesystemPolicy ? { filesystemPolicy: options.filesystemPolicy } : {}),
      timeoutMs,
    });
    return { exitCode: result.exitCode, stdout: result.stdout };
  };
}

/** The thread's CODEX_HOME is on the worker host. The script reads one file and needs no environment. */
export const hostCodexRolloutScriptRunner: CodexRolloutScriptRunner = async (args, timeoutMs) => {
  const child = Bun.spawn([process.execPath, "-e", CODEX_ROLLOUT_CONTEXT_SCRIPT, ...args], {
    env: {},
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: timeoutMs,
  });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exitCode, stdout };
};

export function parseCodexRolloutContextOutput(stdout: string): number | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as { context_tokens?: unknown };
    const tokens = parsed?.context_tokens;
    return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
  } catch {
    return null;
  }
}

/** Never throws: a missing measurement leaves the trigger on its transcript estimate. */
export async function readCodexRolloutContextTokens(input: {
  run: CodexRolloutScriptRunner;
  codexHome: string;
  threadId: string | null;
}): Promise<number | null> {
  try {
    const result = await input.run(
      [String(CODEX_ROLLOUT_CONTEXT_TAIL_BYTES), input.codexHome, input.threadId ?? ""],
      ROLLOUT_CONTEXT_TIMEOUT_MS,
    );
    return result.exitCode === 0 ? parseCodexRolloutContextOutput(result.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * Passes a Codex turn's events through and, once the turn completed, appends
 * the thread's context observation. The thread id comes from the turn's own
 * `session.started`; a failed or interrupted turn reports nothing.
 */
export async function* withCodexContextObservation(
  events: AsyncIterable<NormalizedEvent>,
  read: (threadId: string | null) => Promise<number | null>,
): AsyncGenerator<NormalizedEvent> {
  let threadId: string | null = null;
  let completed = false;
  for await (const event of events) {
    if (event.type === "session.started" && event.providerSessionId) threadId = event.providerSessionId;
    if (event.type === "session.completed") completed = true;
    yield event;
  }
  if (completed) yield* contextObservedEvent((await read(threadId)) ?? 0);
}
