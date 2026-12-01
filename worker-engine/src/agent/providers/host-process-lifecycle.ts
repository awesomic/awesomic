import { readdirSync, readFileSync } from "node:fs";
import { PrivateFsOperationIndeterminateError } from "../../sandbox/backend.ts";

const HOST_EXIT_ACK_TIMEOUT_MS = 2_000;
const HOST_SWEEP_INTERVAL_MS = 20;

type HostProcess = Pick<ReturnType<typeof Bun.spawn>, "exited" | "kill"> & { readonly pid?: number };

/**
 * Spawn option for a host CLI: it leads its own process group (`setsid`), so a
 * stop reaches every process it started (shells, MCP servers, dev servers),
 * not only the CLI. Without it a stopped agent's grandchildren keep running
 * and can keep writing to the project or spending.
 */
export const HOST_PROCESS_GROUP_SPAWN = { detached: true } as const;

/** Env name that marks every process one host CLI spawn started; descendants inherit it. */
export const HOST_PROCESS_TREE_MARK_ENV = "SOMIC_HOST_AGENT_PROCESS_TREE";

/**
 * One host CLI spawn's mark. A group alone does not reach everything a CLI
 * started: Claude Code runs each Bash command in its own session, and a
 * backgrounded command outlives its shell as an orphan of init. Every one of
 * them still carries the CLI's environment, so Stop finds them by this mark.
 */
export interface HostProcessTreeMark {
  /** Spread into the CLI's spawn env. */
  readonly env: Readonly<Record<string, string>>;
  readonly value: string;
}

export function createHostProcessTreeMark(): HostProcessTreeMark {
  const value = crypto.randomUUID();
  return { env: { [HOST_PROCESS_TREE_MARK_ENV]: value }, value };
}

interface ProcStat {
  readonly ppid: number;
  readonly pgrp: number;
  readonly session: number;
}

function readProcStat(pid: number): ProcStat | null {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is parenthesized and may hold spaces or ')'; fields follow the last ')'.
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { ppid: Number(fields[1]), pgrp: Number(fields[2]), session: Number(fields[3]) };
  } catch {
    return null;
  }
}

function carriesMark(pid: number, mark: HostProcessTreeMark): boolean {
  try {
    const environ = readFileSync(`/proc/${pid}/environ`, "latin1");
    return `\0${environ}`.includes(`\0${HOST_PROCESS_TREE_MARK_ENV}=${mark.value}\0`);
  } catch {
    // Gone, or not ours to read (and so not ours to signal either).
    return false;
  }
}

/**
 * Every live process the CLI started: its descendants, the groups and sessions
 * they lead, and anything carrying its mark (orphans included). Linux `/proc`
 * only; elsewhere the process group is all a stop can reach. Never includes
 * this worker, its group or its session.
 */
export function collectHostProcessTree(rootPid: number | undefined, mark?: HostProcessTreeMark): number[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const self = readProcStat(globalThis.process.pid);
  const protectedIds = new Set([0, 1, globalThis.process.pid, self?.pgrp ?? 0, self?.session ?? 0]);
  const stats = new Map<number, ProcStat>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readProcStat(pid);
    if (stat) stats.set(pid, stat);
  }
  const found = new Set<number>();
  const leaders = new Set<number>();
  if (typeof rootPid === "number" && rootPid > 0) {
    leaders.add(rootPid);
    const children = new Map<number, number[]>();
    for (const [pid, stat] of stats) {
      const siblings = children.get(stat.ppid);
      if (siblings) siblings.push(pid);
      else children.set(stat.ppid, [pid]);
    }
    const queue = [rootPid];
    for (let parent = queue.pop(); parent !== undefined; parent = queue.pop()) {
      for (const pid of children.get(parent) ?? []) {
        if (found.has(pid)) continue;
        found.add(pid);
        queue.push(pid);
      }
    }
    if (stats.has(rootPid)) found.add(rootPid);
  }
  for (const pid of found) {
    const stat = stats.get(pid);
    if (!stat) continue;
    leaders.add(stat.pgrp);
    leaders.add(stat.session);
  }
  for (const id of protectedIds) leaders.delete(id);
  for (const [pid, stat] of stats) {
    if (found.has(pid)) continue;
    if (leaders.has(stat.pgrp) || leaders.has(stat.session) || (mark && carriesMark(pid, mark))) found.add(pid);
  }
  for (const id of protectedIds) found.delete(id);
  return [...found];
}

function signalPids(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      globalThis.process.kill(pid, signal);
    } catch {
      // Already gone, or not ours.
    }
  }
}

/**
 * Signal a host CLI's whole process tree: its process group (or the process
 * alone when it leads none), then every process `collectHostProcessTree`
 * finds. Never throws: the exit barrier stays authoritative.
 */
export function signalHostProcessTree(proc: HostProcess, signal: NodeJS.Signals, mark?: HostProcessTreeMark): void {
  // Snapshot before the first signal: once the CLI dies its children reparent to init.
  const tree = collectHostProcessTree(proc.pid, mark);
  signalHostProcessLeader(proc, signal);
  signalPids(tree, signal);
}

function signalHostProcessLeader(proc: HostProcess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      // A negative pid names the group the CLI leads; ESRCH means it leads none.
      globalThis.process.kill(-pid, signal);
      return;
    } catch {
      // Not a group leader: fall through to the process itself.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Already gone.
  }
}

/**
 * After the CLI itself exited: SIGKILL whatever it started that is still
 * alive — its group, and every process carrying its mark. Called right after
 * the exit is acknowledged, so the group id is still the stopped CLI's. The
 * reaped CLI's pid is not walked: it may already name another process.
 * Best effort; an empty group is ESRCH.
 */
export function signalHostProcessGroupRemnants(proc: HostProcess, mark?: HostProcessTreeMark): void {
  const pid = proc.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      globalThis.process.kill(-pid, "SIGKILL");
    } catch {
      // No group, or nothing left in it.
    }
  }
  signalHostProcessMarked(mark);
}

/**
 * SIGKILL only the processes carrying `mark`: the stop for a CLI that exited
 * long ago, whose pid and group id may since name unrelated processes.
 */
export function signalHostProcessMarked(mark: HostProcessTreeMark | undefined): void {
  if (mark) signalPids(collectHostProcessTree(undefined, mark), "SIGKILL");
}

/**
 * Once the CLI is gone: SIGKILL its marked processes until none is left, so
 * one that forked between a snapshot and its kill (a respawning supervisor, a
 * shell loop) is caught on the next pass. False when some still live at the
 * deadline: the stop is then unconfirmed, not clean.
 */
export async function sweepHostProcessMarked(
  mark: HostProcessTreeMark | undefined,
  timeoutMs = HOST_EXIT_ACK_TIMEOUT_MS,
): Promise<boolean> {
  if (!mark) return true;
  const deadline = Date.now() + timeoutMs;
  // A process mid-`exec` reads an empty environ for an instant, so one empty
  // scan is not proof: only two in a row, a sweep interval apart, confirm.
  let emptyScans = 0;
  for (;;) {
    const marked = collectHostProcessTree(undefined, mark);
    emptyScans = marked.length === 0 ? emptyScans + 1 : 0;
    if (emptyScans >= 2) return true;
    if (Date.now() >= deadline) {
      // A late but empty scan is half a confirmation, not a failure: one more
      // pass decides, so a slow host does not turn a clean stop indeterminate.
      if (emptyScans === 0) return false;
      await Bun.sleep(HOST_SWEEP_INTERVAL_MS);
      return collectHostProcessTree(undefined, mark).length === 0;
    }
    signalPids(marked, "SIGKILL");
    await Bun.sleep(HOST_SWEEP_INTERVAL_MS);
  }
}

/** The exact text a lane fails closed with when a host child outlives SIGKILL. */
export function hostExitNotAcknowledgedMessage(label: string): string {
  return `${label} host child exit was not acknowledged after SIGKILL`;
}

/**
 * Thrown when a host child is still unacknowledged after SIGKILL.
 *
 * Deliberately NOT exported: nothing outside this module classifies on the type
 * today, and an exported contract with no consumer is dead wiring. It carries a
 * name and code so it is legible in a log and as the `cause` below; export it
 * the day a caller actually needs to branch on it.
 */
class HostProcessTerminationError extends Error {
  readonly code = "host_process_termination_unconfirmed";

  constructor(label: string, options?: ErrorOptions) {
    super(hostExitNotAcknowledgedMessage(label), options);
    this.name = "HostProcessTerminationError";
  }
}

/**
 * The host-lane fence for an unconfirmed termination. An unacknowledged
 * kill means we do NOT know whether the CLI is still writing to the project
 * tree, so the turn is indeterminate rather than merely interrupted.
 *
 * The type is what makes this fail closed: `loop.ts` settles an aborted turn as
 * a clean interruption UNLESS the error is a `PrivateFsOperationIndeterminateError`.
 * Reporting a plain error here would let a Stop look clean and let the next turn
 * spawn a second writer into the same cwd — the invariant this module exists for.
 */
export function hostTerminationIndeterminate(error: unknown): PrivateFsOperationIndeterminateError {
  return new PrivateFsOperationIndeterminateError("Host command termination outcome is indeterminate", {
    cause: error,
  });
}

function waitForExit(process: HostProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    void process.exited.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

/**
 * Owns one bounded host-child shutdown. Concurrent abort, iterator cleanup,
 * and explicit provider interruption share the same acknowledgement promise.
 *
 * Provider-neutral by construction: a host child is a host child, and every
 * lane needs the same four stages — SIGTERM, bounded wait, SIGKILL, bounded
 * wait — before it may claim the child is gone. Each signal goes to the
 * CLI's whole process tree (`signalHostProcessTree`), and whatever of it
 * outlives the CLI is killed once it has exited. `label` exists only so the
 * failure text names the provider a reader is looking at.
 *
 * Failing closed is the point. A lane that settles its turn while the child is
 * still writing into the same cwd lets the next turn start a second CLI in that
 * tree — two writers, one project. Throwing here costs a turn; not throwing
 * costs the user's files.
 */
export function createBoundedHostProcessStopper(
  process: HostProcess,
  label: string,
  { timeoutMs = HOST_EXIT_ACK_TIMEOUT_MS, mark }: { timeoutMs?: number; mark?: HostProcessTreeMark } = {},
): () => Promise<void> {
  let stopPromise: Promise<void> | null = null;
  let exitedBeforeStop = false;
  void process.exited.then(
    () => {
      exitedBeforeStop ||= stopPromise === null;
    },
    () => {
      exitedBeforeStop ||= stopPromise === null;
    },
  );
  return () => {
    stopPromise ??= (async () => {
      // Already reaped: its pid may name another process now, so only its mark is trusted.
      if (!exitedBeforeStop) {
        signalHostProcessTree(process, "SIGTERM", mark);
        if (await waitForExit(process, timeoutMs)) {
          signalHostProcessGroupRemnants(process, mark);
        } else {
          signalHostProcessTree(process, "SIGKILL", mark);
          if (!(await waitForExit(process, timeoutMs))) throw new HostProcessTerminationError(label);
          signalHostProcessGroupRemnants(process, mark);
        }
      }
      // The CLI is gone; what it started must be too before the stop is confirmed.
      if (!(await sweepHostProcessMarked(mark, timeoutMs))) throw new HostProcessTerminationError(label);
    })();
    return stopPromise;
  };
}
