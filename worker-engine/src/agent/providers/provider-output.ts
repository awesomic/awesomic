/**
 * The durable record of one provider CLI command's output.
 *
 * A detached command's live log stream cannot be the record: it has no resume
 * position, a reconnect replays it from the first byte, and the Vercel SDK
 * reports a dropped transport as a clean end of stream. Treating it as the
 * record lost the end of real replies — the final agent message and the
 * terminal event are the last lines a turn writes.
 *
 * So the CLI writes stdout and stderr to files instead, in a directory the
 * worker derives per command inside the session's Studio-owned scratch root
 * (`filesystemPolicy.temporaryRoot`), never the project tree. Studio reads them
 * by line position:
 *
 * - While the command runs, a follower (`tail -n +K -F`) streams complete
 *   stdout lines. K is the next unread line, so a dropped follower is simply
 *   started again at K — nothing is replayed and nothing is skipped. Lines, not
 *   bytes, are the position because a newline survives any chunked decoding.
 *   The follower is bound to the CLI's pid, so it ends when the CLI does even
 *   if Studio lost track of it.
 * - Once the command exits, its files are complete. One final read returns
 *   stdout from K plus stderr, each ending with a sentinel the worker picks at
 *   random; a read whose sentinel did not arrive was cut off in transit and is
 *   read again, never accepted. Then the directory is removed.
 *
 * The follower, the reads and the cleanup run in the sandbox under the same
 * authority as the provider command (its filesystem policy, so the same chat
 * user; or a scripted turn's trusted lane) and no more, without preparing the
 * chat again. They never run inside a personal provider generation, which owns
 * exactly one command: the CLI.
 */
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
} from "../../runtime/agent-filesystem-policy.ts";
import { PROVIDER_OUTPUT_DIRECTORY } from "../../runtime/runner-filesystem-policy.ts";
import {
  awaitWithAbortSignal,
  type DetachedCommand,
  type DetachedCommandWaitOptions,
  PrivateFsOperationIndeterminateError,
  type SandboxDetachedCommandOptions,
} from "../../sandbox/backend.ts";
import { createLogger } from "../../shared/logger.ts";
import type { AgentProviderId } from "../../shared/types/events.ts";
import { agentFilesystemEnvironment } from "./filesystem-confinement.ts";

const log = createLogger("provider-output");

/** stderr is diagnostics only; adapters keep a bounded tail of it anyway. */
const STDERR_READ_LIMIT_BYTES = 1024 * 1024;
const FINAL_READ_ATTEMPTS = 3;
const FINAL_READ_BACKOFF_MS = 250;
const FOLLOWER_BACKOFF_MS = 250;
const FOLLOWER_MAX_BACKOFF_MS = 5_000;
/** `tail -F` poll interval when it cannot use inotify; its default is a full second. */
const FOLLOWER_POLL_SECONDS = "0.2";
/** Exit code of a final read that found no output file: nothing to retry. */
const MISSING_OUTPUT_EXIT_CODE = 66;
/**
 * Exit code of a provider command that was started a second time and stood in
 * for its first run until that run ended. It cannot see the first run's own
 * exit status, so the reply in the files decides the turn; this code only
 * marks the case in `provider-cli-run-diagnostic`. A first run that exited 0
 * without a terminal event therefore reads as a non-zero exit here, not as an
 * incomplete completion.
 */
export const RESENT_LAUNCH_EXIT_CODE = 88;
/** A first run writes its pid right after claiming its directory; a stand-in waits this long for it. */
const RESENT_LAUNCH_PID_WAIT_STEPS = 100;
/** Persisted failure rows and the sandbox-stream classifier recognize this exact text. */
const PROVIDER_OUTPUT_FAILURE_MESSAGE = "Sandbox stream was closed before the detached command could be recovered.";
/** Vercel's answers for a sandbox that is gone (410) or was stopped (422): no command survives either. */
const SANDBOX_ENDED_STATUSES: ReadonlySet<number> = new Set([410, 422]);

type OutputChunk = { stream: "stdout" | "stderr"; data: string };

/** The sandbox the output commands run in. */
export interface ProviderCommandSpawner {
  runCommandDetached(cmd: string, args: string[], opts?: SandboxDetachedCommandOptions): Promise<DetachedCommand>;
  /** See `SandboxHandle.runPreparedChatCommandDetached`. */
  runPreparedChatCommandDetached?(
    cmd: string,
    args: string[],
    opts?: SandboxDetachedCommandOptions,
  ): Promise<DetachedCommand>;
}

/** The authority the provider command itself runs under; every output command reuses it. */
export type ProviderCommandAuthority = Pick<SandboxDetachedCommandOptions, "filesystemPolicy" | "trustedControlPlane">;

export interface ProviderOutputStream {
  /** Exactly the command's output, once, in order: live stdout lines, then the rest after exit. */
  logs(): AsyncIterable<OutputChunk>;
  wait(opts?: DetachedCommandWaitOptions): Promise<{ exitCode: number }>;
  /** Times the live follower had to be started again. */
  followerRestarts(): number;
}

export interface ProviderOutputFollowOptions {
  abortSignal?: AbortSignal;
  /** The adapter's own memoized exit wait, when it tracks the exit itself. */
  wait?: () => Promise<{ exitCode: number }>;
}

export interface ProviderOutput {
  /** The `sh -lc` script that runs `shellCommand` with its output in the turn's files. */
  command(shellCommand: string): string;
  follow(command: DetachedCommand, options?: ProviderOutputFollowOptions): ProviderOutputStream;
}

const MIN_TRANSPORT_STATUS = 100;
const MAX_TRANSPORT_STATUS = 599;
const TRANSPORT_STATUS_CAUSE_DEPTH = 4;

function readStatus(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= MIN_TRANSPORT_STATUS && value <= MAX_TRANSPORT_STATUS ? value : null;
}

/**
 * The HTTP status a backend's transport failed with, if it exposed one. Read
 * structurally: the Vercel SDK's `APIError` carries it on `response.status`
 * (410 once the sandbox is gone, 422 when it was stopped) and the DigitalOcean
 * runner shares this helper, so no backend's error class is imported.
 */
export function streamTransportStatus(error: unknown): number | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth <= TRANSPORT_STATUS_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null || seen.has(current)) break;
    seen.add(current);
    const holder = current as { response?: { status?: unknown }; status?: unknown; statusCode?: unknown };
    const status = readStatus(holder.response?.status) ?? readStatus(holder.status) ?? readStatus(holder.statusCode);
    if (status !== null) return status;
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}

/**
 * Sole owner of the operator suffix format. `queue/sandbox-stream-recovery.ts`
 * matches the 410 form to recognize a vanished sandbox; a second copy of this
 * string would silently disable that match.
 */
export function transportStatusSuffix(status: number): string {
  return ` (transport status ${status})`;
}

/**
 * Marks a stream failure whose output file vanished mid-reply (the agent wiped
 * its own scratch folder), so the person is told their reply was interrupted.
 * `agent/public-agent-envelope.ts` matches it; it is the sole owner.
 */
export const PROVIDER_OUTPUT_LOST_SUFFIX = " (provider output lost)";

/** Bounded, secret-free operator suffix; empty when no transport status exists. */
export function formatTransportStatusSuffix(error: unknown): string {
  const status = streamTransportStatus(error);
  const lost = error instanceof Error && error.message.endsWith(PROVIDER_OUTPUT_LOST_SUFFIX);
  return `${status === null ? "" : transportStatusSuffix(status)}${lost ? PROVIDER_OUTPUT_LOST_SUFFIX : ""}`;
}

/** The sandbox could not be reached to finish the command or read its output. */
export class DetachedLogStreamError extends Error {
  readonly transportStatus: number | null;

  constructor(cause: unknown, options: { outputLost?: boolean } = {}) {
    const transportStatus = streamTransportStatus(cause);
    super(
      `${PROVIDER_OUTPUT_FAILURE_MESSAGE}${transportStatus === null ? "" : transportStatusSuffix(transportStatus)}${
        options.outputLost ? PROVIDER_OUTPUT_LOST_SUFFIX : ""
      }`,
      { cause },
    );
    this.name = "DetachedLogStreamError";
    this.transportStatus = transportStatus;
  }
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The follower's line framing: `<n> <bytes>\t<line>`, where n is the line's
 * number in the output file and bytes its length. The number lets the reader
 * drop a replayed line and notice a skipped one; the length lets it reject a
 * line that a transport replay spliced or cut short.
 *
 * A shell read loop, not awk: mawk (Ubuntu's awk, so DigitalOcean's) reads a
 * pipe in blocks and would hold live lines back. `read` hands each line over
 * as it arrives, and a final line without its newline is never framed.
 * `LC_ALL=C` makes `${#l}` count bytes.
 */
function numberLines(firstLine: number): string {
  return `{ export LC_ALL=C; n=${firstLine}; while IFS= read -r l; do printf '%d %d\\t%s\\n' "$n" "\${#l}" "$l"; n=$((n+1)); done; }`;
}

function endsOnceWith(text: string, end: string): boolean {
  return text.indexOf(end) === text.length - end.length && text.length >= end.length;
}

/** `<byte count>\n<base64>` back to the text, or null when the two disagree. */
function decodeCounted(payload: string): string | null {
  const match = /^\s*(\d+)\n([A-Za-z0-9+/]*={0,2})$/.exec(payload);
  if (!match?.[1] || match[2] === undefined) return null;
  const bytes = Buffer.from(match[2], "base64");
  return bytes.length === Number(match[1]) ? bytes.toString("utf8") : null;
}

function parseNumberedLine(record: string): { line: number; text: string } | null {
  const head = /^(\d+) (\d+)\t/.exec(record);
  if (!head?.[1] || !head[2]) return null;
  const text = record.slice(head[0].length);
  return Buffer.byteLength(text, "utf8") === Number(head[2]) ? { line: Number(head[1]), text } : null;
}

type WaitOutcome = { status: "exited"; exitCode: number } | { status: "failed"; error: unknown };

/** Collect a short command's whole output; the caller verifies it with sentinels. */
async function collectOutput(command: DetachedCommand, signal: AbortSignal | undefined) {
  let stdout = "";
  let stderr = "";
  try {
    for await (const chunk of command.logs(signal ? { signal } : undefined)) {
      if (chunk.stream === "stdout") stdout += chunk.data;
      else stderr += chunk.data;
    }
  } catch (error) {
    signal?.throwIfAborted();
    // A cut-off read is caught by its missing sentinel.
    log.warn("provider output read interrupted", { error: error instanceof Error ? error.name : "unknown" });
  }
  const { exitCode } = await command.wait(signal ? { signal } : undefined);
  return { stdout, stderr, exitCode };
}

export function createProviderOutput(input: {
  sandbox: ProviderCommandSpawner;
  /** Names the session's scratch root that holds the output; always server-derived. */
  filesystemPolicy: AgentFilesystemPolicy | undefined;
  /** Defaults to the policy itself; a scripted test turn passes its trusted lane. */
  authority?: ProviderCommandAuthority;
  cwd: string;
  provider: AgentProviderId;
}): ProviderOutput {
  const policy = input.filesystemPolicy;
  if (!policy) {
    throw new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: provider output requires a server-derived filesystem policy`,
    );
  }
  const outputRoot = posix.join(policy.temporaryRoot, PROVIDER_OUTPUT_DIRECTORY);
  const directory = posix.join(outputRoot, randomUUID());
  const stdoutPath = posix.join(directory, "stdout");
  const stderrPath = posix.join(directory, "stderr");
  const pidPath = posix.join(directory, "pid");
  // Every output command runs after the provider command, which already
  // prepared its chat. Preparing again would refuse a nearly full disk and wait
  // on the VM-wide lock behind every other chat: exactly when the reply must
  // still be read. A backend with no preparation runs it the ordinary way.
  const spawn =
    input.sandbox.runPreparedChatCommandDetached?.bind(input.sandbox) ??
    input.sandbox.runCommandDetached.bind(input.sandbox);
  const run = (script: string) =>
    spawn("sh", ["-c", script], {
      cwd: input.cwd,
      env: agentFilesystemEnvironment(policy),
      ...(input.authority ?? { filesystemPolicy: policy }),
    });

  // The session runs one provider command at a time, so anything else in its
  // output root belongs to an earlier one whose cleanup never ran (a worker
  // crash, a vanished sandbox): the command sweeps it. `$$` stays the CLI's
  // pid: the provider command `exec`s into the CLI.
  //
  // The command first claims its own directory with an atomic `mkdir`. The
  // Vercel SDK re-sends a command start whose answer was lost (a gateway 5xx,
  // a dropped connection), and the turn must not run, and bill, a second CLI:
  // a second start of this same command finds the claim and stands in for the
  // first run. It leaves the files alone, so the follower and final read
  // Studio points at it deliver the first run's reply; it waits for that run
  // to end, passes a Stop on to it, and exits `RESENT_LAUNCH_EXIT_CODE`. A
  // SIGKILL reaches only the stand-in; on Vercel, the only backend whose
  // client re-sends a start, the turn end (`endChatTurn`, or a personal
  // provider generation's drain) still kills the first run then. Like the
  // follower's `tail --pid`, the stand-in trusts the pid file: a pid reused
  // after the first run ended keeps it waiting on that process.
  const command = (shellCommand: string) =>
    [
      `if test -L ${quote(outputRoot)} || { test -e ${quote(outputRoot)} && test ! -d ${quote(outputRoot)}; }; then rm -rf -- ${quote(outputRoot)}; fi`,
      `mkdir -p ${quote(outputRoot)} || exit 125`,
      `if ! mkdir ${quote(directory)} 2>/dev/null; then`,
      `  test -d ${quote(directory)} || exit 125`,
      // Armed before the pid is known, so a Stop during the wait still reaches the first run.
      '  first=""; stopped=""',
      `  trap 'stopped=1; test -z "$first" || kill -TERM "$first" 2>/dev/null' TERM INT HUP`,
      "  i=0",
      `  while ! test -s ${quote(pidPath)}; do i=$((i + 1)); test "$i" -lt ${RESENT_LAUNCH_PID_WAIT_STEPS} || exit 125; sleep 0.05; done`,
      `  pid="$(cat ${quote(pidPath)})"`,
      // Only a real process id: "0", "00" or "-1" would signal a whole group or every process of the uid.
      '  case "$pid" in "" | *[!0-9]* | 0* | 1) exit 125 ;; esac',
      '  first="$pid"',
      '  test -z "$stopped" || kill -TERM "$first" 2>/dev/null',
      `  while kill -0 "$first" 2>/dev/null; do sleep 0.2 & wait $!; done`,
      `  exit ${RESENT_LAUNCH_EXIT_CODE}`,
      "fi",
      // The pid comes right after the claim: a re-sent start waits for it, not for the sweep.
      `printf %s "$$" >${quote(pidPath)}`,
      `for stale in ${quote(outputRoot)}/*; do test "$stale" = ${quote(directory)} || rm -rf -- "$stale"; done`,
      `exec >${quote(stdoutPath)} 2>${quote(stderrPath)}`,
      shellCommand,
    ].join("\n");

  const follow = (provider: DetachedCommand, options: ProviderOutputFollowOptions = {}): ProviderOutputStream => {
    const signal = options.abortSignal;
    let exit: Promise<WaitOutcome> | null = null;
    // Never bound by the turn's abort: an interrupted turn still learns its exit.
    const exitOutcome = () => {
      exit ??= (options.wait ? options.wait() : provider.wait()).then(
        (result): WaitOutcome => ({ status: "exited", exitCode: result.exitCode }),
        (error): WaitOutcome => ({ status: "failed", error }),
      );
      return exit;
    };
    let restarts = 0;
    // The line a follower last lost its place on. Losing it twice on the same
    // line means the line itself cannot be framed (bytes that are not UTF-8):
    // live following stops there and the final read delivers the rest.
    let lostAt: number | null = null;
    let liveFollowing = true;

    /**
     * Read stdout from `line` and all stderr, verified complete by sentinels.
     * No output file before any line was read means the CLI never got to write
     * one (its shell could not create the directory): there is nothing to
     * deliver, and the adapter reports the command's own exit. No output file
     * after lines were read means something removed it mid-turn, and the rest
     * of the reply with it: that fails the turn instead of passing as its end.
     */
    const finalRead = async (line: number): Promise<{ stdout: string; stderr: string }> => {
      let lastProblem: unknown = new Error("provider output read never completed");
      for (let attempt = 1; attempt <= FINAL_READ_ATTEMPTS; attempt += 1) {
        if (attempt > 1) await awaitWithAbortSignal(Bun.sleep(FINAL_READ_BACKOFF_MS * (attempt - 1)), signal);
        const end = `\n${randomUUID()}\n`;
        const script = [
          `test -f ${quote(stdoutPath)} || exit ${MISSING_OUTPUT_EXIT_CODE}`,
          // The file is complete once the CLI exited: its size first, then the
          // bytes themselves in base64, so a read that a transport replayed or
          // cut anywhere fails its own check instead of passing as the reply.
          `tail -n +${line} ${quote(stdoutPath)} | wc -c`,
          `tail -n +${line} ${quote(stdoutPath)} | base64 -w0`,
          `printf %s ${quote(end)}`,
          `tail -c ${STDERR_READ_LIMIT_BYTES} ${quote(stderrPath)} >&2 2>/dev/null`,
          `printf %s ${quote(end)} >&2`,
        ].join("\n");
        let read: Awaited<ReturnType<typeof collectOutput>>;
        try {
          read = await collectOutput(await awaitWithAbortSignal(run(script), signal), signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          lastProblem = error;
          continue;
        }
        if (read.exitCode === MISSING_OUTPUT_EXIT_CODE) {
          if (line === 1) return { stdout: "", stderr: "" };
          throw new DetachedLogStreamError(new Error(`provider output file disappeared after line ${line - 1}`), {
            outputLost: true,
          });
        }
        // Exactly one sentinel, at the end: a read whose transport replayed it
        // carries two and is not the file.
        const stdout =
          read.exitCode === 0 && endsOnceWith(read.stdout, end)
            ? decodeCounted(read.stdout.slice(0, -end.length))
            : null;
        if (stdout !== null && endsOnceWith(read.stderr, end)) {
          return { stdout, stderr: read.stderr.slice(0, -end.length) };
        }
        lastProblem = new Error(`provider output read was incomplete (exit ${read.exitCode})`);
      }
      throw new DetachedLogStreamError(lastProblem);
    };

    // Best effort and never awaited: a vanished sandbox must not hold the turn. A personal
    // login's release removes the whole output root itself (`provider-credential-materializer.ts`).
    const removeOutput = () => {
      run(`rm -rf ${quote(directory)}`)
        .then((cleanup) => cleanup.wait())
        .catch((error: unknown) => {
          log.warn("provider output cleanup failed", {
            provider: input.provider,
            error: error instanceof Error ? error.name : "unknown",
          });
        });
    };

    /**
     * A Stop ends this stream quietly: the adapter owns the Stop disposition
     * (terminate, then join the exit), exactly as when the CLI's own log ended.
     * A failed exit wait ends it too, and `wait()` reports that failure where
     * the adapter already handles a vanished command.
     */
    const logs = async function* (): AsyncGenerator<OutputChunk> {
      let line = 1;
      try {
        // Follow stdout live until the command exits.
        while (true) {
          if (signal?.aborted) return;
          const followController = new AbortController();
          const followSignal = signal ? AbortSignal.any([signal, followController.signal]) : followController.signal;
          let exited = false;
          let receivedLine = false;
          let follower: DetachedCommand | null = null;
          let iterator: AsyncIterator<OutputChunk> | null = null;
          try {
            follower = await awaitWithAbortSignal(
              run(
                // Ends with the CLI, so a follower Studio lost track of never
                // outlives it; polls where inotify is unavailable.
                // A kill reaches only this shell, so it takes its pipeline down
                // with it rather than leaving tail running until the CLI ends.
                [
                  `trap 'pkill -TERM -P $$; exit 143' TERM INT HUP`,
                  `tail -n +${line} -F -s ${FOLLOWER_POLL_SECONDS} --pid="$(cat ${quote(pidPath)})" ${quote(stdoutPath)} | ${numberLines(line)} &`,
                  "wait $!",
                ].join("\n"),
              ),
              signal,
            );
            const reader = follower.logs({ signal: followSignal })[Symbol.asyncIterator]();
            iterator = reader;
            // The exit and a Stop each wake the reader once, through one
            // registration per follower: racing them per chunk would pin a
            // reaction for every line on promises that stay pending all turn.
            type Wake =
              | { kind: "log"; result: IteratorResult<OutputChunk> }
              | { kind: "ended" }
              | { kind: "exit" }
              | { kind: "stop" };
            let interrupt: Wake | null = null;
            let wake: ((value: Wake) => void) | null = null;
            const interruptWith = (value: Wake) => {
              interrupt ??= value;
              wake?.(value);
            };
            void exitOutcome().then(() => interruptWith({ kind: "exit" }));
            if (followSignal.aborted) interruptWith({ kind: "stop" });
            else followSignal.addEventListener("abort", () => interruptWith({ kind: "stop" }), { once: true });
            let carry = "";
            while (true) {
              const next: Wake =
                interrupt ??
                (await new Promise<Wake>((resolve) => {
                  wake = resolve;
                  reader.next().then(
                    (result) => resolve({ kind: "log", result }),
                    () => resolve({ kind: "ended" }),
                  );
                }));
              wake = null;
              if (next.kind === "exit") {
                exited = true;
                break;
              }
              if (next.kind === "stop") {
                if (signal?.aborted) return;
                break;
              }
              if (next.kind === "ended" || next.result.done) break;
              if (next.result.value.stream !== "stdout") continue;
              carry += next.result.value.data;
              const end = carry.lastIndexOf("\n");
              if (end === -1) continue;
              const records = carry.slice(0, end).split("\n");
              carry = carry.slice(end + 1);
              // Take only the next line by number: the follower's own log
              // stream can replay or skip after a reconnect, and a count of
              // what arrived would then point at the wrong line. A replayed
              // record is dropped; a gap or a damaged record ends this
              // follower, and the next one starts at exactly the next line.
              let accepted = "";
              let broken = false;
              for (const record of records) {
                const parsed = parseNumberedLine(record);
                if (parsed === null || parsed.line > line) {
                  broken = true;
                  break;
                }
                if (parsed.line < line) continue;
                accepted += `${parsed.text}\n`;
                line += 1;
              }
              if (accepted) {
                receivedLine = true;
                yield { stream: "stdout", data: accepted };
              }
              if (broken) {
                log.warn("provider output follower lost its place", { provider: input.provider, line });
                if (lostAt === line) liveFollowing = false;
                lostAt = line;
                break;
              }
            }
          } catch (error) {
            if (signal?.aborted) return;
            log.warn("provider output follower stopped", {
              provider: input.provider,
              error: error instanceof Error ? error.name : "unknown",
            });
          } finally {
            followController.abort(new DOMException("Provider output follower finished.", "AbortError"));
            void iterator?.return?.().catch(() => undefined);
            void follower?.kill().catch(() => undefined);
          }
          if (exited) break;
          if (!liveFollowing) {
            await awaitWithAbortSignal(exitOutcome(), signal).catch(() => null);
            break;
          }
          // The follower ended while the command still runs: start it again
          // where the consumer stopped. Back off only while it keeps failing.
          restarts += 1;
          log.info("provider output follower resumed", { provider: input.provider, line, restarts });
          const backoff = receivedLine ? 0 : Math.min(FOLLOWER_BACKOFF_MS * restarts, FOLLOWER_MAX_BACKOFF_MS);
          const settled = await Promise.race([
            awaitWithAbortSignal(Bun.sleep(backoff), signal).then(
              () => false,
              () => true,
            ),
            exitOutcome().then(() => true),
          ]);
          if (settled) break;
        }

        const outcome = await awaitWithAbortSignal(exitOutcome(), signal).catch(() => null);
        if (outcome === null || outcome.status === "failed" || signal?.aborted) return;
        let rest: { stdout: string; stderr: string };
        try {
          rest = await finalRead(line);
        } catch (error) {
          if (signal?.aborted) return;
          throw error;
        }
        if (rest.stdout) yield { stream: "stdout", data: rest.stdout };
        if (rest.stderr) yield { stream: "stderr", data: rest.stderr };
      } finally {
        removeOutput();
      }
    };

    return {
      logs,
      // A gone sandbox keeps the transport status that vanished-sandbox
      // recovery matches, and the adapters' retire paths already handle it.
      wait: () =>
        exitOutcome().then((outcome) => {
          if (outcome.status === "exited") return { exitCode: outcome.exitCode };
          const streamError = new DetachedLogStreamError(outcome.error);
          if (streamError.transportStatus !== null && SANDBOX_ENDED_STATUSES.has(streamError.transportStatus)) {
            throw streamError;
          }
          // Any other failed exit wait proves nothing about the CLI: it may
          // still be running and writing. That is indeterminate, so no second
          // CLI may resume its session beside it.
          throw new PrivateFsOperationIndeterminateError("Provider command exit is indeterminate", {
            cause: streamError,
          });
        }),
      followerRestarts: () => restarts,
    };
  };

  return { command, follow };
}
