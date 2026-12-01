import { describe, expect, test } from "bun:test";
import type { DetachedCommand } from "../../../sandbox/backend.ts";
import { createCliTurnHandle, SandboxCommandTerminationError, terminateSandboxCommand } from "../cli-turn.ts";

/**
 * The whole bounded sequence plus slack, so a bound assertion is not a race:
 * two 1s TERM windows + two 1s KILL windows. The graces are module-private —
 * exporting them for this arithmetic would be a seam with no production reader.
 */
const TERMINATE_BOUND_MS = 4 * 1_000 + 1_500;

/** Well inside the first TERM grace, so a Stop lands mid-sequence, not after it. */
const STOP_DURING_TERMINATE_MS = 300;

/** One spawn-join grace (2s) plus slack, so the bound assertion is not a race. */
const SPAWN_JOIN_BOUND_MS = 2_000 + 3_000;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

interface FakeCommand extends DetachedCommand {
  readonly killSignals: Array<"SIGTERM" | "SIGKILL">;
}

function fakeCommand(opts: {
  cmdId?: string;
  /** Omitted => `wait()` NEVER resolves, which is the hang this module bounds. */
  exit?: Promise<{ exitCode: number }>;
  /** True => `kill()` never resolves either (a wedged backend RPC). */
  killHangs?: boolean;
  onKill?: (signal: "SIGTERM" | "SIGKILL") => void;
}): FakeCommand {
  const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
  return {
    cmdId: opts.cmdId ?? "fake-cmd",
    killSignals,
    async *logs() {},
    wait: () => opts.exit ?? new Promise<{ exitCode: number }>(() => undefined),
    kill: async (signal = "SIGTERM") => {
      killSignals.push(signal);
      opts.onKill?.(signal);
      if (opts.killHangs) await new Promise<void>(() => undefined);
    },
  };
}

describe("terminateSandboxCommand", () => {
  test("resolves after a confirmed exit and sends only SIGTERM", async () => {
    const exited = deferred<{ exitCode: number }>();
    const command = fakeCommand({ exit: exited.promise, onKill: () => exited.resolve({ exitCode: 143 }) });

    await terminateSandboxCommand(command);

    expect(command.killSignals).toEqual(["SIGTERM"]);
  });

  test("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const exited = deferred<{ exitCode: number }>();
    const command = fakeCommand({
      exit: exited.promise,
      onKill: (signal) => {
        if (signal === "SIGKILL") exited.resolve({ exitCode: 137 });
      },
    });

    await terminateSandboxCommand(command);

    expect(command.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  // D1(a): an unconfirmed exit THROWS. The caller decides what that means; the
  // module never guesses that the process died.
  test("throws SandboxCommandTerminationError when the exit is never confirmed", async () => {
    const command = fakeCommand({});
    const startedAt = Date.now();

    await expect(terminateSandboxCommand(command)).rejects.toBeInstanceOf(SandboxCommandTerminationError);

    expect(command.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(Date.now() - startedAt).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);

  test("stays bounded when the kill RPC itself never settles", async () => {
    const command = fakeCommand({ killHangs: true });
    const startedAt = Date.now();

    await expect(terminateSandboxCommand(command)).rejects.toBeInstanceOf(SandboxCommandTerminationError);

    expect(command.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(Date.now() - startedAt).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);

  // A wait() that REJECTS says nothing about whether the process died, so it
  // must not be read as a confirmed exit.
  test("a rejected wait is not a confirmation", async () => {
    const command: FakeCommand = {
      ...fakeCommand({}),
      wait: () => Promise.reject(new Error("transport 410")),
    };

    await expect(terminateSandboxCommand(command)).rejects.toBeInstanceOf(SandboxCommandTerminationError);
  }, 15_000);
});

describe("createCliTurnHandle", () => {
  test("never spawns the CLI when the turn is already stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    let spawns = 0;

    const handle = createCliTurnHandle({
      spawn: () => {
        spawns += 1;
        return Promise.resolve(fakeCommand({ exit: Promise.resolve({ exitCode: 0 }) }));
      },
      signal: controller.signal,
    });
    await handle.interrupt();

    expect(spawns).toBe(0);
    expect(handle.current()).toBeNull();
  });

  test("terminates a command whose spawn was still in flight when Stop landed", async () => {
    const controller = new AbortController();
    const spawned = deferred<DetachedCommand>();
    const command = fakeCommand({ exit: Promise.resolve({ exitCode: 143 }) });

    const handle = createCliTurnHandle({ spawn: () => spawned.promise, signal: controller.signal });
    controller.abort();
    const interrupting = handle.interrupt();
    expect(command.killSignals).toEqual([]);

    spawned.resolve(command);
    await interrupting;

    expect(command.killSignals).toEqual(["SIGTERM"]);
    expect(handle.current()).toBeNull();
  });

  test("terminates a resolved command and exposes it until it is terminated", async () => {
    const controller = new AbortController();
    const command = fakeCommand({ exit: Promise.resolve({ exitCode: 143 }) });
    const handle = createCliTurnHandle({ spawn: () => Promise.resolve(command), signal: controller.signal });

    await Promise.resolve();
    expect(handle.current()).toBe(command);

    await handle.interrupt();

    expect(command.killSignals).toEqual(["SIGTERM"]);
    expect(handle.current()).toBeNull();
  });

  // The reason this module exists: DetachedCommand.wait() takes no timeout, so a
  // backend that never reports an exit could pin a Stop open forever.
  test("interrupt settles within its bound when wait() never resolves, and does not reject", async () => {
    const controller = new AbortController();
    const command = fakeCommand({});
    const handle = createCliTurnHandle({ spawn: () => Promise.resolve(command), signal: controller.signal });
    const startedAt = Date.now();

    let rejected: unknown = null;
    await handle.interrupt().catch((error: unknown) => {
      rejected = error;
    });

    // The real terminate threw SandboxCommandTerminationError underneath; the
    // handle's contract is that a Stop always settles, so it must not surface.
    expect(rejected).toBeNull();
    expect(command.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(Date.now() - startedAt).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);

  test("concurrent interrupts share one terminate sequence", async () => {
    const controller = new AbortController();
    const exited = deferred<{ exitCode: number }>();
    const command = fakeCommand({ exit: exited.promise, onKill: () => exited.resolve({ exitCode: 143 }) });
    const handle = createCliTurnHandle({ spawn: () => Promise.resolve(command), signal: controller.signal });

    await Promise.all([handle.interrupt(), handle.interrupt(), handle.interrupt()]);

    expect(command.killSignals).toEqual(["SIGTERM"]);
  });

  test("aborting the signal terminates without an explicit interrupt call", async () => {
    const controller = new AbortController();
    const exited = deferred<{ exitCode: number }>();
    const command = fakeCommand({ exit: exited.promise, onKill: () => exited.resolve({ exitCode: 143 }) });
    const handle = createCliTurnHandle({ spawn: () => Promise.resolve(command), signal: controller.signal });

    await Promise.resolve();
    controller.abort();
    await handle.interrupt();

    expect(command.killSignals).toEqual(["SIGTERM"]);
  });

  test("a retired command is never signalled again", async () => {
    const controller = new AbortController();
    const command = fakeCommand({ exit: Promise.resolve({ exitCode: 0 }) });
    const handle = createCliTurnHandle({ spawn: () => Promise.resolve(command), signal: controller.signal });

    await Promise.resolve();
    handle.retire(command);
    controller.abort();
    await handle.interrupt();

    expect(command.killSignals).toEqual([]);
    expect(handle.current()).toBeNull();
  });

  /**
   * The coalescing invariant. One handle receives exactly ONE bounded
   * TERM-then-KILL sequence: a Stop landing while an interrupt is mid-flight
   * must JOIN that sequence rather than start a second one overlapping it. Two
   * overlapping sequences double the signals sent into the sandbox AND shorten
   * the time a wedged CLI gets, because the later sequence's stages run against
   * grace windows the first one has already part-spent.
   */
  test("a Stop landing during an interrupt joins the same bounded sequence", async () => {
    const controller = new AbortController();
    const exited = deferred<{ exitCode: number }>();
    const command = fakeCommand({
      exit: exited.promise,
      onKill: (signal) => {
        if (signal === "SIGKILL") exited.resolve({ exitCode: 137 });
      },
    });
    const handle = createCliTurnHandle({ spawn: () => Promise.resolve(command), signal: controller.signal });
    await Promise.resolve();
    const startedAt = Date.now();

    const capping = handle.interrupt();
    // Mid-sequence: after the SIGTERM, before the escalation to SIGKILL.
    await Bun.sleep(STOP_DURING_TERMINATE_MS);
    expect(command.killSignals).toEqual(["SIGTERM"]);
    controller.abort();

    await Promise.all([capping, handle.interrupt()]);

    expect(command.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(Date.now() - startedAt).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);

  test("a failed spawn leaves nothing to terminate", async () => {
    const controller = new AbortController();
    const spawn = Promise.reject(new Error("sandbox gone"));
    const handle = createCliTurnHandle({ spawn: () => spawn, signal: controller.signal });

    await expect(handle.interrupt()).resolves.toBeUndefined();
    expect(handle.current()).toBeNull();
    await spawn.catch(() => undefined);
  });
});

describe("createCliTurnHandle — bounded spawn join", () => {
  /**
   * A Stop can land while `runCommandDetached` is still travelling. Awaiting that
   * promise unraced let a backend whose spawn RPC never settles pin the Stop open
   * forever — the same unbounded-await class the terminate below it removes.
   */
  test("a Stop whose spawn RPC never settles still resolves, bounded", async () => {
    const controller = new AbortController();
    const handle = createCliTurnHandle({
      spawn: () => new Promise<DetachedCommand>(() => undefined),
      signal: controller.signal,
    });

    const startedAt = Date.now();
    controller.abort();
    await handle.interrupt();

    // One spawn-join grace plus slack; unbounded before the fix.
    expect(Date.now() - startedAt).toBeLessThan(SPAWN_JOIN_BOUND_MS);
    expect(handle.current()).toBeNull();
  }, 30_000);

  test("a command that arrives after the join gave up is still terminated", async () => {
    const controller = new AbortController();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    let releaseSpawn!: (command: DetachedCommand) => void;
    const late = new Promise<DetachedCommand>((resolve) => {
      releaseSpawn = resolve;
    });
    const handle = createCliTurnHandle({ spawn: () => late, signal: controller.signal });

    controller.abort();
    await handle.interrupt();

    // The spawn lands only now — it must not outlive the turn nobody is watching.
    releaseSpawn(
      fakeCommand({
        cmdId: "late-arrival",
        exit: Promise.resolve({ exitCode: 143 }),
        onKill: (signal) => killSignals.push(signal),
      }),
    );
    await late;
    // The adapter's own post-await abort gate calls interrupt() on the very same
    // command. Both must coalesce into ONE sequence.
    await handle.interrupt();
    await Bun.sleep(200);

    expect(killSignals[0]).toBe("SIGTERM");
    // Exactly one bounded sequence. A reap that bypassed the single-flight ran a
    // second terminate concurrently and this went to 2+, halving the grace a
    // wedged CLI gets.
    expect(killSignals).toEqual(["SIGTERM"]);
    expect(handle.current()).toBeNull();
  }, 30_000);
});
