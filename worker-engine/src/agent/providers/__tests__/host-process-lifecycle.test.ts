import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import {
  collectHostProcessTree,
  createBoundedHostProcessStopper,
  createHostProcessTreeMark,
  HOST_PROCESS_GROUP_SPAWN,
  HOST_PROCESS_TREE_MARK_ENV,
  type HostProcessTreeMark,
  signalHostProcessTree,
  sweepHostProcessMarked,
} from "../host-process-lifecycle.ts";

interface FakeHostProcess {
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals | number): void;
}

function pendingExitProcess(onKill?: (signal: NodeJS.Signals | number | undefined) => void) {
  let resolveExit!: (code: number) => void;
  const kills: Array<NodeJS.Signals | number | undefined> = [];
  const process: FakeHostProcess = {
    exited: new Promise<number>((resolve) => {
      resolveExit = resolve;
    }),
    kill(signal) {
      kills.push(signal);
      onKill?.(signal);
    },
  };
  return { process, kills, resolveExit };
}

describe("createBoundedHostProcessStopper", () => {
  test("deduplicates shutdown and acknowledges a graceful exit", async () => {
    const fake = pendingExitProcess((signal) => {
      if (signal === "SIGTERM") queueMicrotask(() => fake.resolveExit(143));
    });
    const stop = createBoundedHostProcessStopper(fake.process, "Cursor", { timeoutMs: 5 });

    await Promise.all([stop(), stop()]);

    expect(fake.kills).toEqual(["SIGTERM"]);
  });

  test("escalates to SIGKILL when graceful exit is not acknowledged", async () => {
    const fake = pendingExitProcess((signal) => {
      if (signal === "SIGKILL") queueMicrotask(() => fake.resolveExit(137));
    });
    const stop = createBoundedHostProcessStopper(fake.process, "Cursor", { timeoutMs: 5 });

    await stop();

    expect(fake.kills).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("fails closed when forced exit is not acknowledged", async () => {
    const fake = pendingExitProcess();
    const stop = createBoundedHostProcessStopper(fake.process, "Cursor", { timeoutMs: 5 });

    await expect(stop()).rejects.toThrow("Cursor host child exit was not acknowledged after SIGKILL");
    expect(fake.kills).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("host process group stop", () => {
  test("Stop reaches the processes a host CLI started, not only the CLI", async () => {
    // A stand-in CLI that starts a long-running grandchild (a backgrounded
    // command) and then waits; it ignores nothing, so TERM ends it promptly.
    const cli = Bun.spawn(["sh", "-c", "sleep 300 & echo $!; wait"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      ...HOST_PROCESS_GROUP_SPAWN,
    });
    const reader = cli.stdout.getReader();
    const first = await reader.read();
    reader.releaseLock();
    const grandchild = Number(new TextDecoder().decode(first.value).trim());
    expect(grandchild).toBeGreaterThan(0);
    expect(alive(grandchild)).toBe(true);

    await createBoundedHostProcessStopper(cli, "Codex", { timeoutMs: 2_000 })();

    // The grandchild was in the CLI's group, so it is gone too (reaped by Bun or exiting).
    for (let index = 0; index < 50 && alive(grandchild); index++) await Bun.sleep(20);
    expect(alive(grandchild)).toBe(false);
  });

  test("a process that leads no group is signalled alone", () => {
    const kills: unknown[] = [];
    // A pid that leads no group: the group signal fails and the process handle is used.
    signalHostProcessTree(
      { pid: 2 ** 22 + 7, exited: new Promise(() => undefined), kill: (s) => kills.push(s) },
      "SIGTERM",
    );
    expect(kills).toEqual(["SIGTERM"]);
  });
});

/** Spawns a stand-in CLI that starts `script`'s grandchild and prints its pid on the first line. */
async function spawnMarkedCli(script: string, mark: HostProcessTreeMark) {
  const cli = Bun.spawn(["sh", "-c", script], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    env: { ...process.env, ...mark.env },
    ...HOST_PROCESS_GROUP_SPAWN,
  });
  const reader = cli.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  const grandchild = Number(new TextDecoder().decode(first.value).trim());
  expect(grandchild).toBeGreaterThan(0);
  expect(alive(grandchild)).toBe(true);
  return { cli, grandchild };
}

async function gone(pid: number): Promise<boolean> {
  for (let index = 0; index < 100 && alive(pid); index++) await Bun.sleep(20);
  return !alive(pid);
}

/** An oracle independent of `collectHostProcessTree`: every live process whose environ carries `mark`. */
function markedPidsByEnviron(mark: HostProcessTreeMark): number[] {
  const needle = `${HOST_PROCESS_TREE_MARK_ENV}=${mark.value}`;
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((entry) => {
      try {
        return readFileSync(`/proc/${entry}/environ`, "latin1").split("\0").includes(needle);
      } catch {
        return false;
      }
    })
    .map(Number);
}

/** A failed assertion must not leave a `sleep 300` behind: SIGKILL whatever carries the mark. */
function cleanUp(mark: HostProcessTreeMark): void {
  for (const pid of collectHostProcessTree(undefined, mark)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

// The grandchild prints its own pid only once `setsid` made it a session
// leader, out of the CLI's group — so a group kill alone cannot reach it.
const OWN_SESSION_GRANDCHILD = "setsid sh -c 'echo $$; exec sleep 300' & wait";

describe.skipIf(process.platform !== "linux")("host process tree stop (Linux)", () => {
  test("Stop reaches a command the CLI ran in its own session, as Claude Code runs Bash", async () => {
    const mark = createHostProcessTreeMark();
    try {
      const { cli, grandchild } = await spawnMarkedCli(OWN_SESSION_GRANDCHILD, mark);
      // Fields after the command name: state, ppid, pgrp, session.
      const stat = readFileSync(`/proc/${grandchild}/stat`, "utf8");
      const [, ppid, pgrp, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      expect([Number(ppid), Number(pgrp), Number(session)]).toEqual([cli.pid, grandchild, grandchild]);

      await createBoundedHostProcessStopper(cli, "Claude", { timeoutMs: 2_000, mark })();

      expect(await gone(grandchild)).toBe(true);
    } finally {
      cleanUp(mark);
    }
  });

  test("Stop reaches an orphan whose shell already exited, by the inherited mark", async () => {
    const mark = createHostProcessTreeMark();
    try {
      // The shell backgrounds a new session and exits: the sleeper is re-parented
      // away from the CLI and leads a group and session nobody recorded.
      const { cli, grandchild } = await spawnMarkedCli(
        "sh -c \"setsid sh -c 'echo \\$\\$; exec sleep 300' &\"; sleep 300",
        mark,
      );
      for (let index = 0; index < 50 && collectHostProcessTree(cli.pid).includes(grandchild); index++) {
        await Bun.sleep(20);
      }
      expect(collectHostProcessTree(cli.pid)).not.toContain(grandchild);
      // The environ reads empty while the sleeper is mid-exec, so wait for its mark.
      for (let index = 0; index < 50 && !collectHostProcessTree(cli.pid, mark).includes(grandchild); index++) {
        await Bun.sleep(10);
      }
      expect(collectHostProcessTree(cli.pid, mark)).toContain(grandchild);

      await createBoundedHostProcessStopper(cli, "Claude", { timeoutMs: 2_000, mark })();

      expect(await gone(grandchild)).toBe(true);
    } finally {
      cleanUp(mark);
    }
  });

  test("Stop is confirmed only once a re-forking process is gone too", async () => {
    const mark = createHostProcessTreeMark();
    try {
      // A supervisor in its own session that ignores TERM and keeps starting
      // new sessions: one snapshot-and-kill pass always misses its newest child.
      const { cli, grandchild: supervisor } = await spawnMarkedCli(
        "setsid sh -c 'trap \"\" TERM; echo $$; while :; do setsid sleep 300 & sleep 0.005; done' & wait",
        mark,
      );
      await Bun.sleep(50);

      await createBoundedHostProcessStopper(cli, "Claude", { timeoutMs: 2_000, mark })();

      expect(alive(supervisor)).toBe(false);
      expect(markedPidsByEnviron(mark)).toEqual([]);
    } finally {
      cleanUp(mark);
    }
  }, 15_000);

  test("the sweep keeps killing until a process forked after its first pass is gone", async () => {
    const mark = createHostProcessTreeMark();
    try {
      // Not a child of anything the sweep kills: a marked process that appears
      // only after the sweep's first pass has already found and killed one.
      const first = Bun.spawn(["sleep", "300"], {
        env: { ...process.env, ...mark.env },
        stdio: ["ignore", "ignore", "ignore"],
      });
      let late: ReturnType<typeof Bun.spawn> | null = null;
      first.exited.then(() => {
        late = Bun.spawn(["sleep", "300"], {
          env: { ...process.env, ...mark.env },
          stdio: ["ignore", "ignore", "ignore"],
        });
      });

      expect(await sweepHostProcessMarked(mark, 2_000)).toBe(true);

      expect(late).not.toBeNull();
      expect(markedPidsByEnviron(mark)).toEqual([]);
    } finally {
      cleanUp(mark);
    }
  });

  test("the sweep reports an unconfirmed stop when marked processes outlive its deadline", async () => {
    const mark = createHostProcessTreeMark();
    try {
      // An unmarked supervisor (this test) respawns a marked child faster than the sweep can confirm.
      const respawn = () =>
        Bun.spawn(["sleep", "300"], { env: { ...process.env, ...mark.env }, stdio: ["ignore", "ignore", "ignore"] });
      respawn();
      const supervisor = setInterval(respawn, 5);
      try {
        expect(await sweepHostProcessMarked(mark, 200)).toBe(false);
      } finally {
        clearInterval(supervisor);
      }
    } finally {
      cleanUp(mark);
    }
  });

  test("the sweep confirms a clean stop even when its deadline has already passed", async () => {
    expect(await sweepHostProcessMarked(createHostProcessTreeMark(), 0)).toBe(true);
  });

  test("never collects this worker, its group or its session", () => {
    const tree = collectHostProcessTree(process.pid, createHostProcessTreeMark());
    expect(tree).not.toContain(process.pid);
    expect(tree).not.toContain(1);
  });

  test("another spawn's mark leaves this one's processes alone", async () => {
    const mine = createHostProcessTreeMark();
    try {
      const { cli, grandchild } = await spawnMarkedCli(OWN_SESSION_GRANDCHILD, mine);
      expect(collectHostProcessTree(undefined, createHostProcessTreeMark())).not.toContain(grandchild);
      expect(collectHostProcessTree(undefined, mine)).toContain(grandchild);
      await createBoundedHostProcessStopper(cli, "Claude", { timeoutMs: 2_000, mark: mine })();
      expect(await gone(grandchild)).toBe(true);
    } finally {
      cleanUp(mine);
    }
  });
});

describe("a stop after the CLI already exited", () => {
  test("signals nothing by its stale pid, only its mark", async () => {
    const kills: unknown[] = [];
    // A reaped CLI whose pid now names this test process: a walk from it would kill the runner.
    const reaped = { pid: process.pid, exited: Promise.resolve(0), kill: (s: unknown) => kills.push(s) };
    const stop = createBoundedHostProcessStopper(reaped, "Claude", {
      timeoutMs: 2_000,
      mark: createHostProcessTreeMark(),
    });
    await Bun.sleep(0);
    await stop();
    expect(kills).toEqual([]);
  });
});
