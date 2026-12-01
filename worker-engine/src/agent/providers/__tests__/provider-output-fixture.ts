/**
 * Test double for the sandbox side of provider-output.ts: an in-memory file
 * system plus the three commands Studio runs against it (the provider wrapper,
 * the `tail -F` follower, the verified final read) and the cleanup.
 *
 * Wrap any scripted spawner with `withProviderOutputFiles`. A provider command's
 * scripted `logs()` stops being a transport: its chunks are what the CLI wrote
 * to its files, which is exactly what the real wrapper does. Transport faults
 * are injected on the follower and the final read instead.
 */
import { posix } from "node:path";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
} from "../../../runtime/agent-filesystem-policy.ts";
import type { DetachedCommand } from "../../../sandbox/backend.ts";
import type { ProviderCommandSpawner } from "../provider-output.ts";

type Chunk = { stream: "stdout" | "stderr"; data: string };

const PROVIDER_SCRIPT =
  /^if test -L '[^']+' \|\| \{ test -e '[^']+' && test ! -d '[^']+'; \}; then rm -rf -- '[^']+'; fi\nmkdir -p '([^']+)' \|\| exit 125\nif ! mkdir '([^']+)' 2>\/dev\/null; then\n[\s\S]*?\nfi\nprintf %s "\$\$" >'[^']+'\nfor stale in '[^']+'\/\*; do [^\n]+\nexec >'([^']+)' 2>'([^']+)'\n/;
const FOLLOW_SCRIPT =
  /^trap 'pkill -TERM -P \$\$; exit 143' TERM INT HUP\ntail -n \+(\d+) -F -s 0\.2 --pid="\$\(cat '[^']+\/pid'\)" '([^']+)' \| \{ export LC_ALL=C; n=(\d+); while IFS= read -r l; do printf '%d %d\\t%s\\n' "\$n" "\$\{#l\}" "\$l"; n=\$\(\(n\+1\)\); done; \} &\nwait \$!$/;
const FINAL_READ_SCRIPT =
  /^test -f '([^']+)' \|\| exit \d+\ntail -n \+(\d+) '[^']+' \| wc -c\ntail -n \+\d+ '[^']+' \| base64 -w0\nprintf %s '([^']+)'\n/;
const CLEANUP_SCRIPT = /^rm -rf '([^']+)'$/;

export interface ProviderOutputFaults {
  /** Called for each follower start (1-based); return how many lines it delivers before its transport drops. */
  followerDropsAfterLines?: (attempt: number) => number | null;
  /** How many final reads arrive cut off before one arrives whole. */
  truncatedFinalReads?: number;
  /**
   * For each follower start (1-based), after how many lines its own log
   * transport replays the follower's output from its first byte, as a
   * reconnecting log stream can.
   */
  followerReplaysAfterLines?: (attempt: number) => number | null;
  /** The same replay, but the transport first cuts the current line in half. */
  followerSplicesAfterLines?: (attempt: number) => number | null;
  /** A file line (1-based) whose frame always arrives with the wrong length, as bytes that are not UTF-8 would. */
  unframeableLine?: number;
  /** For each follower start, the index of one line its transport silently skips. */
  followerSkipsLine?: (attempt: number) => number | null;
  /** How many final reads arrive replayed (the whole read twice) before one arrives once. */
  replayedFinalReads?: number;
  /** How many final reads replay their stdout from byte 0 before the sentinel arrives. */
  midReplayedFinalReads?: number;
  /**
   * What the CLI wrote to its files, when that differs from what its own live
   * log stream delivered — the lossy transport the files replace.
   */
  cliWrites?: Chunk[];
}

export interface ProviderOutputFiles {
  readonly files: Map<string, string>;
  readonly scripts: string[];
  followerStarts: number;
  finalReads: number;
  removed: string[];
}

function linesFrom(text: string, line: number): string {
  let offset = 0;
  for (let current = 1; current < line; current += 1) {
    const next = text.indexOf("\n", offset);
    if (next === -1) return "";
    offset = next + 1;
  }
  return text.slice(offset);
}

/** A long-running command that ends only when killed. */
function running(cmdId: string, logs: () => AsyncGenerator<Chunk>, onKill: () => void): DetachedCommand {
  let killed!: () => void;
  const done = new Promise<void>((resolve) => {
    killed = resolve;
  });
  return {
    cmdId,
    logs,
    async wait() {
      await done;
      return { exitCode: 143 };
    },
    async kill() {
      onKill();
      killed();
    },
  };
}

function finished(cmdId: string, chunks: Chunk[], exitCode = 0): DetachedCommand {
  return {
    cmdId,
    async *logs() {
      for (const chunk of chunks) yield chunk;
    },
    async wait() {
      return { exitCode };
    },
    async kill() {},
  };
}

/** One sandbox's file system. Share it when the CLI spawns elsewhere (a personal provider generation). */
export interface ProviderOutputWorld {
  state: ProviderOutputFiles;
  pumps: Map<string, Promise<void>>;
}

export function providerOutputWorld(): ProviderOutputWorld {
  return {
    state: { files: new Map(), scripts: [], followerStarts: 0, finalReads: 0, removed: [] },
    pumps: new Map(),
  };
}

export function withProviderOutputFiles<T extends ProviderCommandSpawner>(
  spawner: T,
  faults: ProviderOutputFaults = {},
  world: ProviderOutputWorld = providerOutputWorld(),
): T & { output: ProviderOutputFiles; world: ProviderOutputWorld } {
  const { state, pumps } = world;
  // Read at call time: a test may replace the spawner's method after wrapping.
  const original: ProviderCommandSpawner["runCommandDetached"] = (cmd, args, opts) =>
    spawner.runCommandDetached(cmd, args, opts);

  const runCommandDetached: ProviderCommandSpawner["runCommandDetached"] = async (cmd, args, opts) => {
    const script = args[1] ?? "";
    state.scripts.push(script);
    const provider = PROVIDER_SCRIPT.exec(script);
    if (provider) {
      const [, sweptRoot, directory, stdoutPath, stderrPath] = provider as unknown as [
        string,
        string,
        string,
        string,
        string,
      ];
      for (const path of [...state.files.keys()]) {
        if (path.startsWith(`${sweptRoot}/`) && !path.startsWith(`${directory}/`)) state.files.delete(path);
      }
      state.files.set(stdoutPath, state.files.get(stdoutPath) ?? "");
      state.files.set(stderrPath, state.files.get(stderrPath) ?? "");
      const started = await original(cmd, args, opts);
      pumps.set(
        stdoutPath,
        (async () => {
          try {
            const written = faults.cliWrites
              ? (async function* () {
                  yield* faults.cliWrites ?? [];
                })()
              : started.logs();
            for await (const chunk of written) {
              const path = chunk.stream === "stdout" ? stdoutPath : stderrPath;
              // A removed file stays gone: the CLI keeps writing to the unlinked inode.
              if (!state.files.has(path)) continue;
              state.files.set(path, (state.files.get(path) ?? "") + chunk.data);
            }
          } catch {
            // A scripted transport error ends what the CLI wrote; the file keeps it.
          }
        })(),
      );
      return started;
    }
    const follow = FOLLOW_SCRIPT.exec(script);
    if (follow) {
      state.followerStarts += 1;
      const attempt = state.followerStarts;
      const fromLine = Number(follow[1]);
      const path = follow[2] as string;
      if (Number(follow[3]) !== fromLine) throw new Error("follower numbers lines from the wrong start");
      const dropAfter = faults.followerDropsAfterLines?.(attempt) ?? null;
      const replayAfter = faults.followerReplaysAfterLines?.(attempt) ?? null;
      const spliceAfter = faults.followerSplicesAfterLines?.(attempt) ?? null;
      const skip = faults.followerSkipsLine?.(attempt) ?? null;
      let stop = false;
      return running(
        `follow-${attempt}`,
        async function* () {
          let line = fromLine;
          let delivered = 0;
          const sent: string[] = [];
          while (!stop) {
            const pending = linesFrom(state.files.get(path) ?? "", line);
            const end = pending.lastIndexOf("\n");
            if (end !== -1) {
              const complete = pending.slice(0, end + 1);
              const lines = complete.split("\n").slice(0, -1);
              for (const text of lines) {
                if (dropAfter !== null && delivered >= dropAfter) return;
                const bytes = Buffer.byteLength(text, "utf8") + (faults.unframeableLine === line ? 1 : 0);
                const record = `${line} ${bytes}\t${text}\n`;
                if (replayAfter !== null && delivered === replayAfter && sent.length > 0) {
                  yield { stream: "stdout", data: sent.join("") };
                }
                if (spliceAfter !== null && delivered === spliceAfter) {
                  // Half a line, then the whole output again from its first
                  // byte; on the first line that is the same line, whole.
                  yield {
                    stream: "stdout",
                    data: record.slice(0, Math.ceil(record.length / 2)) + (sent.join("") || record),
                  };
                  if (sent.length === 0) {
                    sent.push(record);
                    delivered += 1;
                    line += 1;
                    continue;
                  }
                }
                if (skip !== null && delivered === skip) {
                  delivered += 1;
                  line += 1;
                  continue;
                }
                sent.push(record);
                yield { stream: "stdout", data: record };
                delivered += 1;
                line += 1;
              }
            } else if (dropAfter !== null && delivered >= dropAfter) {
              return;
            }
            await Bun.sleep(1);
          }
        },
        () => {
          stop = true;
        },
      );
    }
    const read = FINAL_READ_SCRIPT.exec(script);
    if (read) {
      state.finalReads += 1;
      const stdoutPath = read[1] as string;
      const fromLine = Number(read[2]);
      const end = read[3] as string;
      await pumps.get(stdoutPath);
      const stderrPath = stdoutPath.replace(/stdout$/, "stderr");
      if (!state.files.has(stdoutPath)) return finished("read-missing", [], 66);
      const stdout = linesFrom(state.files.get(stdoutPath) ?? "", fromLine);
      const stderr = state.files.get(stderrPath) ?? "";
      // What the read script prints: the byte count, then the bytes in base64.
      const counted = `${Buffer.byteLength(stdout, "utf8")}\n${Buffer.from(stdout, "utf8").toString("base64")}`;
      if (state.finalReads <= (faults.midReplayedFinalReads ?? 0)) {
        return finished("read-mid-replayed", [
          { stream: "stdout", data: counted + counted + end },
          { stream: "stderr", data: stderr + end },
        ]);
      }
      if (state.finalReads <= (faults.replayedFinalReads ?? 0)) {
        const once = [
          { stream: "stdout" as const, data: counted + end },
          { stream: "stderr" as const, data: stderr + end },
        ];
        return finished("read-replayed", [...once, ...once]);
      }
      if (state.finalReads <= (faults.truncatedFinalReads ?? 0)) {
        // The transport dropped mid-read and the SDK reported a clean end.
        return finished("read-cut", [{ stream: "stdout", data: counted.slice(0, Math.floor(counted.length / 2)) }]);
      }
      return finished("read", [
        { stream: "stdout", data: counted + end },
        { stream: "stderr", data: stderr + end },
      ]);
    }
    const cleanup = CLEANUP_SCRIPT.exec(script);
    if (cleanup) {
      const directory = cleanup[1] as string;
      state.removed.push(directory);
      for (const path of [...state.files.keys()]) if (path.startsWith(`${directory}/`)) state.files.delete(path);
      return finished("cleanup", []);
    }
    return original(cmd, args, opts);
  };

  return new Proxy(spawner, {
    get(target, property, receiver) {
      if (property === "runCommandDetached") return runCommandDetached;
      // Output commands take the prepared lane when the wrapped sandbox has one.
      if (property === "runPreparedChatCommandDetached") {
        return Reflect.get(target, property, receiver) ? runCommandDetached : undefined;
      }
      if (property === "output") return state;
      if (property === "world") return world;
      return Reflect.get(target, property, receiver);
    },
    set(target, property, value) {
      return Reflect.set(target, property, value);
    },
  }) as T & { output: ProviderOutputFiles; world: ProviderOutputWorld };
}

/**
 * A server-shaped filesystem policy matching a test's cwd (and chat context
 * root, when it has one), so the adapter's own authority checks pass.
 */
export function providerOutputTestPolicy(cwd: string, chatContextRoot?: string | null): AgentFilesystemPolicy {
  const temporaryRoot = posix.join("/tmp", "studio-provider-output-test", posix.basename(cwd));
  if (chatContextRoot) {
    return {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      projectRoot: cwd,
      contextRoot: chatContextRoot,
      temporaryRoot,
      runtimeReadExecuteRoots: [],
      authReadRoots: [],
    };
  }
  return {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: AGENT_TASK_FILESYSTEM_POLICY,
    // A legacy task policy names its task directory, which must be a UUID.
    taskId: posix.basename(cwd),
    taskRoot: cwd,
    temporaryRoot,
    runtimeReadExecuteRoots: [],
    authReadRoots: [],
  };
}
