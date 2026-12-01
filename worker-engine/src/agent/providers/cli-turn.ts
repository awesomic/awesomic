import type { DetachedCommand } from "../../sandbox/backend.ts";

/**
 * The pending → active handoff for a sandboxed provider CLI turn, plus one
 * bounded terminate, shared by codex, claude and opencode.
 *
 * The handoff was already common to all three; the terminate is codex's shape,
 * which claude and opencode adopted as a deliberate behaviour change.
 *
 * 1. **The handoff** is genuinely common. A detached command exists as an
 *    in-flight spawn promise before it exists as a handle. Stop can land in
 *    either window, so both are tracked and both are terminable — a Stop that
 *    arrives while the spawn is still travelling must still kill the command it
 *    produces, or the CLI keeps burning provider quota on a turn nobody is
 *    listening to. codex, claude and opencode are byte-identical here.
 * 2. **The terminate below is codex's shape, not a house style.** It races every
 *    stage against a timer (SIGTERM + grace, confirm-wait, SIGKILL + grace,
 *    confirm-wait) and THROWS `SandboxCommandTerminationError` when it cannot
 *    confirm the exit, because `DetachedCommand.wait()` takes no timeout and a
 *    backend whose wait or kill RPC never settles must not be able to hang a
 *    Stop forever. What claude and opencode ran before adopting it was an
 *    UNRACED `await kill("SIGTERM")`, a single confirm window, an unraced
 *    `await kill("SIGKILL")`, then a final UNBOUNDED `await exit` — and neither
 *    ever threw. Adopting this function gave each of them a new bound and a new
 *    throw, which is why each move shipped in its own PR with its own tests.
 *
 * `cursor` does NOT use this module. Its sandbox lane keeps a private
 * `killAndWaitDetached`, which #2238 brought to the same bound (its kill RPC now
 * runs through `waitBounded`). What is left there is duplication, not a missing
 * bound: the copy reads the exit result this module discards, so adopting it is
 * a behaviour change that needs its own PR rather than a mechanical swap.
 */

/** Grace between SIGTERM and the escalation to SIGKILL. */
const SANDBOX_INTERRUPT_TERM_GRACE_MS = 1_000;
/** Grace given to a SIGKILL before the exit is declared unconfirmed. */
const SANDBOX_INTERRUPT_KILL_GRACE_MS = 1_000;

/**
 * The terminate ran its full bounded sequence and the command still never
 * reported an exit. The caller decides what that means for its own turn — for a
 * private-filesystem provider it is an indeterminate outcome, not a failure.
 */
export class SandboxCommandTerminationError extends Error {
  constructor() {
    super("Sandbox command did not confirm exit after termination");
    this.name = "SandboxCommandTerminationError";
  }
}

/**
 * Terminate one detached command, bounded, and throw when the exit is never
 * confirmed.
 *
 * `confirmedExit` deliberately converts a REJECTED wait into a promise that
 * never settles: a wait that fails tells us nothing about whether the process
 * died, so it must not shortcut a grace window into a false confirmation.
 */
export async function terminateSandboxCommand(command: DetachedCommand): Promise<void> {
  let exitConfirmed = false;
  const exit = command.wait().then((result) => {
    exitConfirmed = true;
    return result;
  });
  const confirmedExit = exit.then(
    () => undefined,
    () => new Promise<never>(() => undefined),
  );

  await Promise.race([
    command.kill("SIGTERM").catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, SANDBOX_INTERRUPT_TERM_GRACE_MS)),
  ]);
  if (!exitConfirmed) {
    await Promise.race([
      confirmedExit,
      new Promise<void>((resolve) => setTimeout(resolve, SANDBOX_INTERRUPT_TERM_GRACE_MS)),
    ]);
  }
  if (!exitConfirmed) {
    await Promise.race([
      command.kill("SIGKILL").catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, SANDBOX_INTERRUPT_KILL_GRACE_MS)),
    ]);
  }
  if (!exitConfirmed) {
    await Promise.race([
      confirmedExit,
      new Promise<void>((resolve) => setTimeout(resolve, SANDBOX_INTERRUPT_KILL_GRACE_MS)),
    ]);
  }
  if (!exitConfirmed) throw new SandboxCommandTerminationError();
  await exit;
}

export interface CliTurnHandle {
  /** Resolves once the command is terminated; never rejects, never unbounded. */
  interrupt(): Promise<void>;
  /**
   * The resolved command once the spawn settles, else null.
   *
   * Also the caller's only signal that a Stop went UNCONFIRMED: a command whose
   * terminate could not confirm the exit stays on the handle, so `current()` is
   * still non-null after `interrupt()` resolves. Nothing may then block on that
   * command's exit — there is no exit coming.
   */
  current(): DetachedCommand | null;
  /**
   * Forget a command the adapter has finished with — it exited, or the adapter
   * ran its own terminate on it. Cleanup must never send a second signal to a
   * handle that already had its one bounded TERM/KILL sequence.
   */
  retire(command: DetachedCommand): void;
}

/**
 * Grace for a spawn RPC to settle during a Stop, before the Stop stops waiting.
 * Separate from the terminate graces: this bounds the wait for a command to
 * EXIST, not the wait for one to die.
 */
const SANDBOX_SPAWN_JOIN_GRACE_MS = 2_000;

/**
 * Race an in-flight spawn against the join grace. Resolves to the command when
 * it arrives in time, `null` when the grace wins, and never rejects.
 *
 * A Stop can land while `runCommandDetached` is still travelling. Awaiting that
 * promise unraced handed a backend whose spawn RPC never settles the power to
 * pin the Stop open forever — the same unbounded-await class this module exists
 * to remove, one layer earlier than the terminate.
 *
 * Reaping a LATE arrival is deliberately NOT done here: it has to coalesce into
 * the handle's single-flight terminate, so it lives in the closure that owns it.
 */
async function racePendingSpawn(joined: Promise<DetachedCommand | null>): Promise<DetachedCommand | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const settled = await Promise.race([
      joined,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), SANDBOX_SPAWN_JOIN_GRACE_MS);
        timer.unref?.();
      }),
    ]);
    return settled === "timeout" ? null : settled;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createCliTurnHandle(input: {
  spawn: () => Promise<DetachedCommand>;
  signal: AbortSignal;
}): CliTurnHandle {
  let active: DetachedCommand | null = null;
  let pending: Promise<DetachedCommand> | null = null;
  /** The one in-flight terminate; it never rejects. */
  let interrupting: Promise<void> | null = null;

  // Spawning is skipped outright when the turn is already stopped, so a Stop
  // that beat the CLI never starts a process only to kill it. The call is
  // SYNCHRONOUS so the caller can hold the promise its own thunk produced and
  // stream from the command it resolves to.
  if (!input.signal.aborted) {
    const started = input.spawn();
    pending = started;
    started.then(
      (command) => {
        if (pending === started) pending = null;
        active = command;
      },
      () => {
        if (pending === started) pending = null;
      },
    );
  }

  /**
   * The bounded spawn join, plus the late-arrival reap.
   *
   * The reap must go through `beginInterrupt()`, never straight to
   * `terminateSandboxCommand`. When the spawn resolves after the grace, the
   * construction-time `.then` above sets `active`, and the adapter's own
   * post-await abort gate then calls `interrupt()`. A standalone terminate here
   * would run CONCURRENTLY with that one — two overlapping sequences against one
   * command, halving the time a wedged CLI gets, which is the exact hazard the
   * single-flight exists to prevent. Routing through the guard makes the two
   * callers coalesce into one sequence.
   */
  const joinPendingSpawnCoalesced = async (inflight: Promise<DetachedCommand>): Promise<DetachedCommand | null> => {
    const joined = inflight.catch(() => null);
    const command = await racePendingSpawn(joined);
    if (command) return command;
    void joined.then((late) => {
      if (!late) return;
      // The construction-time `.then` normally sets this first; setting it here
      // too makes the reap correct regardless of which handler runs first.
      active ??= late;
      void beginInterrupt();
    });
    return null;
  };

  const beginInterrupt = (): Promise<void> => {
    if (interrupting) return interrupting;
    const running = (async () => {
      const inflight = pending;
      const command = active ?? (inflight ? await joinPendingSpawnCoalesced(inflight) : null);
      if (!command) return;
      active = command;
      await terminateSandboxCommand(command);
      if (active === command) active = null;
    })();
    // The slot is cleared once the sequence settles, so a LATER interrupt
    // still starts a fresh sequence.
    const sequence: Promise<void> = running
      .catch(() => undefined)
      .finally(() => {
        if (interrupting === sequence) interrupting = null;
      });
    interrupting = sequence;
    return sequence;
  };

  // The terminate throws on an unconfirmed exit; this handle's contract to its
  // caller is that a Stop always settles — an interrupt that rejects here would
  // replace the user's own abort with a fresh error and cost the turn its Stop
  // settlement.
  const interrupt = (): Promise<void> => beginInterrupt();

  if (!input.signal.aborted) input.signal.addEventListener("abort", () => void interrupt(), { once: true });

  return {
    interrupt,
    current: () => active,
    retire: (command: DetachedCommand) => {
      if (active === command) active = null;
    },
  };
}
