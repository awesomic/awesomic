import { afterEach, describe, expect, jest, test } from "bun:test";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHILD_STOP_DEADLINE_MS,
  CHILD_STOP_DRAIN_MS,
  CHILD_STOP_TOTAL_MS,
  childKillConfirmWaitMs,
  childSpendLimitMessage,
  createAgentCallRunner,
} from "../../agent-call/runner.ts";
import { SHARED_TREE_HAND_BACK_SCRIPT } from "../../agent-call/workspace-isolation.ts";
import type { RequestedAgentRoute } from "../../model-capabilities/requested-agent-route.ts";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "../../providers/provider.ts";
import { MAX_CONCURRENT_RUN_AGENT_CALLS, MAX_RUN_AGENT_ATTEMPTS_PER_TURN } from "../contract.ts";
import {
  createRunAgentTurnHandler,
  createRunAgentTurnUsage,
  RUN_AGENT_BALANCE_USED_UP,
  RUN_AGENT_GUEST_CHILD_BUDGET_USD,
  RUN_AGENT_STOP_WAIT_MS,
  runAgentChildAdmission,
  sharedTreeSubAgentRefusal,
} from "../turn-host.ts";
import { runToAnswer } from "./run-to-answer.ts";

const TURN = "11111111-1111-4111-8111-111111111111";
const CODEX: RequestedAgentRoute = { provider: "codex", model: "gpt-6.1-sol", effort: "high" };
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function provider(
  run: (opts: ProviderRunOpts) => { events: AsyncIterable<NormalizedEvent>; interrupt(): Promise<void> },
) {
  return { id: "codex", run } as AgentProvider;
}

function completing(runs: ProviderRunOpts[]) {
  return provider((opts) => {
    runs.push(opts);
    return {
      events: (async function* () {
        yield { type: "session.completed" } as NormalizedEvent;
      })(),
      interrupt: async () => undefined,
    };
  });
}

const registryOf = (p: AgentProvider) => ({ select: () => p });

describe("run_agent attempts cap", () => {
  test(`refused calls still count: at most ${MAX_RUN_AGENT_ATTEMPTS_PER_TURN} calls per turn`, async () => {
    let routeChecks = 0;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({ cwd: "/work", registry: registryOf(completing([])) }),
      resolveRoute: async () => {
        routeChecks += 1;
        return { ok: false, reason: "not allowed" };
      },
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
    });
    for (let index = 0; index < MAX_RUN_AGENT_ATTEMPTS_PER_TURN; index++) {
      await runToAnswer(handler, { prompt: "x", isolated: true });
    }
    const capped = await handler({ prompt: "x", isolated: true }, new AbortController().signal);
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.error).toContain(`${MAX_RUN_AGENT_ATTEMPTS_PER_TURN} times`);
      expect(capped.error).toContain("You can still wait for the sub-agents already started");
    }
    expect(routeChecks).toBe(MAX_RUN_AGENT_ATTEMPTS_PER_TURN);
  });
});

describe("run_agent child spend", () => {
  test("an exhausted payer starts no child, even under a personal-subscription root", () => {
    expect(
      runAgentChildAdmission({
        quota: { allowed: false, blockReason: "monthly credits used up" },
        remainingUsd: undefined,
        guest: false,
      }),
    ).toEqual({ ok: false, reason: "No sub-agent can start: monthly credits used up." });
    expect(runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: 0, guest: false })).toEqual({
      ok: false,
      reason: RUN_AGENT_BALANCE_USED_UP,
    });
  });

  test("a child may spend the payer's whole live balance: no share is split off per child", () => {
    expect(runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: 6, guest: false })).toEqual({
      ok: true,
      maxBudgetUsd: 6,
    });
  });

  test("nothing bounds a payer with no limit, like their other usage; a guest sender is still capped", () => {
    expect(runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: undefined, guest: false })).toEqual({
      ok: true,
    });
    expect(runAgentChildAdmission({ quota: null, remainingUsd: undefined, guest: false })).toEqual({ ok: true });
    expect(runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: undefined, guest: true })).toEqual({
      ok: true,
      maxBudgetUsd: RUN_AGENT_GUEST_CHILD_BUDGET_USD,
      guestCapped: true,
    });
    expect(runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: 1, guest: true })).toEqual({
      ok: true,
      maxBudgetUsd: 1,
      guestCapped: true,
    });
  });

  test("the handler asks the live gate before each start and passes the child's ceiling to the provider", async () => {
    const runs: ProviderRunOpts[] = [];
    let gateCalls = 0;
    let remaining = 12;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({ cwd: "/work", registry: registryOf(completing(runs)), maxBudgetUsd: 100 }),
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      admitChild: async () => {
        gateCalls += 1;
        return runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: remaining, guest: false });
      },
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
    });
    expect((await runToAnswer(handler, { prompt: "x", isolated: false })).ok).toBe(true);
    expect(runs[0]?.maxBudgetUsd).toBe(12);
    remaining = 0;
    const refused = await handler({ prompt: "y", isolated: false }, new AbortController().signal);
    expect(refused).toEqual({ ok: false, error: RUN_AGENT_BALANCE_USED_UP });
    expect(runs).toHaveLength(1);
    expect(gateCalls).toBe(2);
  });

  test("a balance that runs out mid-run stops every running child and refuses new ones", async () => {
    const started: ProviderRunOpts[] = [];
    let interrupts = 0;
    const waiting = provider((opts) => {
      started.push(opts);
      return {
        events: (async function* () {
          await new Promise<void>((resolve) =>
            opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
          );
        })(),
        interrupt: async () => {
          interrupts += 1;
        },
      };
    });
    const balance = new AbortController();
    const usage = createRunAgentTurnUsage();
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({
        cwd: "/work",
        registry: registryOf(waiting),
        prepareChildWorkspace: async () => ({ cwd: "/tmp/copy", cleanup: async () => undefined }),
      }),
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      admitChild: async () => ({ ok: true, maxBudgetUsd: 5 }),
      balanceExhausted: balance.signal,
      usage,
      hostSignal: new AbortController().signal,
    });
    const first = runToAnswer(handler, { prompt: "a", isolated: true });
    const second = runToAnswer(handler, { prompt: "b", isolated: true });
    while (started.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    balance.abort();
    for (const outcome of await Promise.all([first, second])) {
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.result.status).toBe("interrupted");
        expect(outcome.result.text).toContain("balance");
      }
    }
    expect(interrupts).toBe(2);
    expect(await handler({ prompt: "c", isolated: true }, new AbortController().signal)).toEqual({
      ok: false,
      error: RUN_AGENT_BALANCE_USED_UP,
    });
    expect(usage.active).toBe(0);
    expect(started).toHaveLength(2);
  });

  test("a child on the person's own proxy outlives the balance, and the turn's Stop is not called a balance stop", async () => {
    const waiting = provider((opts) => ({
      events: (async function* () {
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
      })(),
      interrupt: async () => undefined,
    }));
    const balance = new AbortController();
    const host = new AbortController();
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({
        cwd: "/work",
        registry: registryOf(waiting),
        prepareChildWorkspace: async () => ({ cwd: "/tmp/copy", cleanup: async () => undefined }),
        resolveChildProviderAuth: async () => ({
          providerAuth: {
            source: "custom_proxy",
            provider: "codex",
            baseUrl: "https://proxy.example.com",
            token: "t",
            redactionValues: ["t"],
          },
          finalize: async () => undefined,
          abandon: () => undefined,
        }),
      }),
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      admitChild: async () => ({ ok: true, maxBudgetUsd: 5 }),
      balanceExhausted: balance.signal,
      usage: createRunAgentTurnUsage(),
      hostSignal: host.signal,
    });
    let settled = false;
    const answer = runToAnswer(handler, { prompt: "a", isolated: true }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    balance.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    host.abort();
    const outcome = await answer;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.status).toBe("interrupted");
      expect(outcome.result.text).not.toContain("balance");
    }
  });
});

describe("run_agent per-child spend ceiling", () => {
  test("a provider that ignores maxBudgetUsd is stopped by the runner once its reported spend reaches the ceiling", async () => {
    let interrupts = 0;
    let deltasSent = 0;
    const openCode = {
      id: "opencode",
      run: (opts: ProviderRunOpts) => ({
        events: (async function* () {
          // Each step costs $0.75; the adapter never stops on its own.
          for (let step = 1; step <= 10 && !opts.abortSignal.aborted; step++) {
            deltasSent += 1;
            yield {
              type: "usage.delta",
              usage: { inputTokens: 1, outputTokens: 1 },
              costUsd: 0.75,
              usageDeltaId: `s${step}`,
            } as NormalizedEvent;
            await Bun.sleep(1);
          }
          yield { type: "session.error", message: "ended without a final response" } as NormalizedEvent;
        })(),
        interrupt: async () => {
          interrupts += 1;
        },
      }),
    } as AgentProvider;
    const runner = createAgentCallRunner({ cwd: "/work", registry: registryOf(openCode) });
    const result = await runner.run(
      { occurrenceId: "g1", provider: "opencode", prompt: "x", mode: "read_only" },
      { maxBudgetUsd: RUN_AGENT_GUEST_CHILD_BUDGET_USD },
    );
    expect(result.status).toBe("interrupted");
    expect(result.errorMessage).toBe(childSpendLimitMessage(RUN_AGENT_GUEST_CHILD_BUDGET_USD));
    expect(interrupts).toBe(1);
    // $0.75 x 3 = $2.25 crosses $2: the fourth step is never asked for.
    expect(deltasSent).toBe(3);
    expect(result.usage?.costUsd).toBeCloseTo(2.25);
  });

  test("a guest's capped child is refused on a provider whose spend is seen only at exit, and runs on one seen live", async () => {
    const runs: ProviderRunOpts[] = [];
    let route: RequestedAgentRoute = CODEX;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({ cwd: "/work", registry: registryOf(completing(runs)) }),
      resolveRoute: async () => ({ ok: true, route }),
      admitChild: async () => runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: 50, guest: true }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
    });
    const refused = await handler({ prompt: "x", isolated: false }, new AbortController().signal);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain(`limited to $${RUN_AGENT_GUEST_CHILD_BUDGET_USD}`);
    expect(runs).toHaveLength(0);
    route = { provider: "claude", model: "claude-sonnet-5-5", effort: "high" };
    expect((await runToAnswer(handler, { prompt: "x", isolated: false })).ok).toBe(true);
    expect(runs[0]?.maxBudgetUsd).toBe(RUN_AGENT_GUEST_CHILD_BUDGET_USD);
  });

  test("a member's Codex child is not refused: the turn's broker watch bounds it against the balance", async () => {
    const runs: ProviderRunOpts[] = [];
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({ cwd: "/work", registry: registryOf(completing(runs)) }),
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      admitChild: async () => runAgentChildAdmission({ quota: { allowed: true }, remainingUsd: 50, guest: false }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
    });
    expect((await runToAnswer(handler, { prompt: "x", isolated: false })).ok).toBe(true);
    expect(runs).toHaveLength(1);
  });
});

describe("run_agent child stop", () => {
  test("a child past its wall-clock limit is stopped, reads timed_out, and the runner waits for the kill", async () => {
    let interruptSettled = false;
    const child = provider((opts) => ({
      events: (async function* () {
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
      })(),
      interrupt: async () => {
        await Bun.sleep(30);
        interruptSettled = true;
      },
    }));
    const runner = createAgentCallRunner({ cwd: "/work", registry: registryOf(child) });
    const result = await runner.run({
      occurrenceId: "c1",
      provider: "codex",
      prompt: "x",
      mode: "read_only",
      timeoutMs: 20,
    });
    expect(result.status).toBe("timed_out");
    expect(interruptSettled).toBe(true);
  });
});

describe("shared-folder mode fails closed", () => {
  test("no known filesystem authority: refused with the isolated alternative", () => {
    for (const runtimeBackendKind of ["vercel", "host", "digitalocean"] as const) {
      const reason = sharedTreeSubAgentRefusal({
        runtimeBackendKind,
        runnerVersion: "runner-daemon-v13",
        filesystemPolicyKind: null,
      });
      expect(reason).toContain("`isolated: true`");
    }
  });
});

describe("a shared-tree child's ending", () => {
  const SHARED_POLICY = {
    version: 1,
    kind: "agent_project_and_context_v1",
    projectRoot: "/work/artifacts/projects/44444444-4444-4444-8444-444444444444",
    contextRoot: "/work/artifacts/.somic-chat-contexts/44444444-4444-4444-8444-444444444444/chat-a",
    temporaryRoot: "/work/artifacts/.somic-agent-turns/55555555-5555-4555-8555-555555555555",
    runtimeReadExecuteRoots: [],
    authReadRoots: [],
  } as never;

  function orderedRunner(child: AgentProvider, order: string[]) {
    return createAgentCallRunner({
      cwd: "/work/artifacts/projects/44444444-4444-4444-8444-444444444444",
      registry: registryOf(child),
      filesystemPolicy: SHARED_POLICY,
      createChildId: () => "66666666-6666-4666-8666-666666666666",
      prepareSharedTreeChildRoots: async ({ filesystemPolicy }) => ({
        chatContextRoot: filesystemPolicy.contextRoot,
        changedFiles: async () => {
          order.push("scan");
          return ["out.txt"];
        },
        handBack: async (paths) => {
          order.push(`hand-back:${paths.join(",")}`);
          return [...paths];
        },
        cleanup: async () => {
          order.push("roots-cleanup");
        },
      }),
    });
  }

  test("a completed, stopped or failed child is scanned, hands its files back, and its own roots go", async () => {
    const completedOrder: string[] = [];
    const completed = await orderedRunner(completing([]), completedOrder).run({
      occurrenceId: "c1",
      provider: "codex",
      prompt: "x",
      mode: "workspace_write",
    });
    expect(completed.status).toBe("completed");
    expect(completed.dirtyFiles).toEqual(["out.txt"]);
    expect(completedOrder).toEqual(["scan", "hand-back:out.txt", "roots-cleanup"]);

    // Stopped: the child waits until it is interrupted.
    const stoppedOrder: string[] = [];
    let release!: () => void;
    const waiting = provider(() => ({
      events: (async function* () {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      })(),
      interrupt: async () => {
        stoppedOrder.push("interrupt");
        release();
      },
    }));
    const stop = new AbortController();
    const running = orderedRunner(waiting, stoppedOrder).run(
      { occurrenceId: "s1", provider: "codex", prompt: "x", mode: "workspace_write" },
      { abortSignal: stop.signal },
    );
    for (let index = 0; index < 20; index++) await Promise.resolve();
    stop.abort();
    expect((await running).status).toBe("interrupted");
    expect(stoppedOrder).toEqual(["interrupt", "scan", "hand-back:out.txt", "roots-cleanup"]);

    // Failed: the provider stream throws.
    const failedOrder: string[] = [];
    const failing = provider(() => ({
      events: (async function* () {
        yield* [];
        throw new Error("provider crashed");
      })(),
      interrupt: async () => undefined,
    }));
    const failed = await orderedRunner(failing, failedOrder).run({
      occurrenceId: "f1",
      provider: "codex",
      prompt: "x",
      mode: "workspace_write",
    });
    expect(failed.status).toBe("failed");
    expect(failedOrder).toEqual(["scan", "hand-back:out.txt", "roots-cleanup"]);
  });
});

describe("ownership hand-back", () => {
  test("never leaves a handed-back file world-writable", async () => {
    const root = await mkdtemp(join(tmpdir(), "run-agent-handback-"));
    dirs.push(root);
    await writeFile(join(root, "open.sh"), "x");
    const { chmod } = await import("node:fs/promises");
    await chmod(join(root, "open.sh"), 0o777);
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const result = Bun.spawnSync([
      "python3",
      "-I",
      "-c",
      SHARED_TREE_HAND_BACK_SCRIPT,
      root,
      String(uid),
      String(uid),
      String(gid),
      "open.sh",
    ]);
    expect(result.exitCode).toBe(0);
    expect((await lstat(join(root, "open.sh"))).mode & 0o7777).toBe(0o775);
  });
});

describe("run_agent re-review fixes", () => {
  test("a call refused by the concurrency cap is not counted as an attempt", async () => {
    const usage = createRunAgentTurnUsage();
    usage.active = MAX_CONCURRENT_RUN_AGENT_CALLS;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: createAgentCallRunner({ cwd: "/work", registry: registryOf(completing([])) }),
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      usage,
      hostSignal: new AbortController().signal,
    });
    const refused = await handler({ prompt: "x", isolated: true }, new AbortController().signal);
    expect(refused.ok).toBe(false);
    expect(usage.attempts).toBe(0);
  });

  test("the kill confirmation never runs past the drain window measured from the stop", () => {
    // A full drain still leaves at least the floor to confirm the kill.
    expect(childKillConfirmWaitMs(0, CHILD_STOP_DRAIN_MS)).toBeGreaterThanOrEqual(4_000);
    for (const sinceStop of [0, 5_000, 13_000, CHILD_STOP_DRAIN_MS]) {
      expect(sinceStop + childKillConfirmWaitMs(0, sinceStop)).toBeLessThanOrEqual(CHILD_STOP_TOTAL_MS);
      expect(childKillConfirmWaitMs(0, sinceStop)).toBeGreaterThanOrEqual(4_000);
    }
    // The whole stop path, cleanup included, ends with margin inside the turn host's wait.
    expect(CHILD_STOP_TOTAL_MS).toBeLessThan(CHILD_STOP_DEADLINE_MS);
    expect(CHILD_STOP_DEADLINE_MS).toBeLessThanOrEqual(RUN_AGENT_STOP_WAIT_MS - 5_000);
  });

  test("after a full drain, a slow scan and cleanup still end the stop inside the turn host's wait", async () => {
    jest.useFakeTimers();
    try {
      const projectRoot = "/work/artifacts/projects/77777777-7777-4777-8777-777777777777";
      const written: Array<{ path: string; at: number }> = [];
      let cleanupDone = false;
      // A child that ignores the stop: it never ends its stream and its kill is never confirmed.
      const stubborn = provider(() => ({
        events: (async function* () {
          await new Promise<never>(() => undefined);
        })(),
        interrupt: () => new Promise<void>(() => undefined),
      }));
      const runner = createAgentCallRunner({
        cwd: projectRoot,
        registry: registryOf(stubborn),
        filesystemPolicy: {
          version: 1,
          kind: "agent_project_and_context_v1",
          projectRoot,
          contextRoot: "/work/artifacts/.somic-chat-contexts/77777777-7777-4777-8777-777777777777/chat-a",
          temporaryRoot: "/work/artifacts/.somic-agent-turns/88888888-8888-4888-8888-888888888888",
          runtimeReadExecuteRoots: [],
          authReadRoots: [],
        } as never,
        createChildId: () => "99999999-9999-4999-8999-999999999999",
        onSharedWorkspaceWrite: (path) => written.push({ path, at: Date.now() }),
        prepareSharedTreeChildRoots: async ({ filesystemPolicy }) => ({
          chatContextRoot: filesystemPolicy.contextRoot,
          // A slow find over a large tree: 6s.
          changedFiles: () => new Promise((resolve) => setTimeout(() => resolve(["out.txt"]), 6_000)),
          handBack: async () => [],
          // A cleanup that takes far longer than anything left: 60s.
          cleanup: () =>
            new Promise((resolve) =>
              setTimeout(() => {
                cleanupDone = true;
                resolve();
              }, 60_000),
            ),
        }),
      });
      const stop = new AbortController();
      let settledAt: number | undefined;
      const running = runner
        .run(
          { occurrenceId: "slow", provider: "codex", prompt: "x", mode: "workspace_write" },
          { abortSignal: stop.signal },
        )
        .then((result) => {
          settledAt = Date.now();
          return result;
        });
      const flush = async () => {
        for (let index = 0; index < 20; index++) await Promise.resolve();
      };
      await flush();
      const stoppedAt = Date.now();
      stop.abort();
      while (settledAt === undefined && Date.now() - stoppedAt < 120_000) {
        jest.advanceTimersByTime(100);
        await flush();
      }
      const result = await running;
      expect(result.status).toBe("interrupted");
      expect(settledAt).toBeDefined();
      expect((settledAt ?? 0) - stoppedAt).toBeLessThanOrEqual(CHILD_STOP_DEADLINE_MS);
      // The shell-written file reached the turn's tracker before the runner returned.
      expect(written.map((entry) => entry.path)).toEqual(["out.txt"]);
      expect((written[0]?.at ?? Number.POSITIVE_INFINITY) - stoppedAt).toBeLessThanOrEqual(CHILD_STOP_DRAIN_MS + 6_000);
      expect(result.dirtyFiles).toEqual(["out.txt"]);
      // The cleanup is not abandoned: it finishes in the background.
      expect(cleanupDone).toBe(false);
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(cleanupDone).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("a sub-agent stopped while it is being set up", () => {
  const flush = async () => {
    for (let index = 0; index < 20; index++) await Promise.resolve();
  };
  function watched() {
    const seen = { runs: 0, claims: 0, started: 0 };
    const child = provider(() => {
      seen.runs += 1;
      return {
        events: (async function* () {
          yield { type: "session.completed" } as NormalizedEvent;
        })(),
        interrupt: async () => undefined,
      };
    });
    return {
      seen,
      child,
      beforeChildRun: () => {
        seen.claims += 1;
        return true;
      },
      onEvent: (event: NormalizedEvent) => {
        if (event.type === "subagent.started") seen.started += 1;
      },
    };
  }

  test("Stop during the workspace copy: no claim, no start, no provider; the late copy is removed", async () => {
    const { seen, child, beforeChildRun, onEvent } = watched();
    let finishCopy!: () => void;
    let cleanedUp = 0;
    const runner = createAgentCallRunner({
      cwd: "/work/project",
      registry: registryOf(child),
      beforeChildRun,
      onEvent,
      prepareChildWorkspace: () =>
        new Promise((resolve) => {
          finishCopy = () =>
            resolve({
              cwd: "/tmp/copy",
              cleanup: async () => {
                cleanedUp += 1;
              },
            });
        }),
    });
    const stop = new AbortController();
    const running = runner.run(
      { occurrenceId: "copy", provider: "codex", prompt: "x", mode: "read_only", isolateWorkspace: true },
      { abortSignal: stop.signal },
    );
    await flush();
    stop.abort();
    // The runner returns without waiting the copy out.
    const result = await running;
    expect(result.status).toBe("interrupted");
    expect(seen).toEqual({ runs: 0, claims: 0, started: 0 });
    finishCopy();
    await flush();
    expect(cleanedUp).toBe(1);
  });

  test("Stop while its shared-tree roots are prepared: no claim, no start, no provider; roots removed", async () => {
    const { seen, child, beforeChildRun, onEvent } = watched();
    const projectRoot = "/work/artifacts/projects/acacacac-acac-4cac-8cac-acacacacacac";
    let finishRoots!: () => void;
    const calls: string[] = [];
    const runner = createAgentCallRunner({
      cwd: projectRoot,
      registry: registryOf(child),
      beforeChildRun,
      onEvent,
      filesystemPolicy: {
        version: 1,
        kind: "agent_project_and_context_v1",
        projectRoot,
        contextRoot: "/work/artifacts/.somic-chat-contexts/acacacac-acac-4cac-8cac-acacacacacac/chat-a",
        temporaryRoot: "/work/artifacts/.somic-agent-turns/bdbdbdbd-bdbd-4dbd-8dbd-bdbdbdbdbdbd",
        runtimeReadExecuteRoots: [],
        authReadRoots: [],
      } as never,
      createChildId: () => "cececece-cece-4ece-8ece-cececececece",
      prepareSharedTreeChildRoots: ({ filesystemPolicy }) =>
        new Promise((resolve) => {
          finishRoots = () =>
            resolve({
              chatContextRoot: filesystemPolicy.contextRoot,
              changedFiles: async () => [],
              handBack: async () => [],
              cleanup: async () => {
                calls.push("roots-cleanup");
              },
            });
        }),
    });
    const stop = new AbortController();
    const running = runner.run(
      { occurrenceId: "roots", provider: "codex", prompt: "x", mode: "workspace_write" },
      { abortSignal: stop.signal },
    );
    await flush();
    stop.abort();
    finishRoots();
    const result = await running;
    expect(result.status).toBe("interrupted");
    expect(seen).toEqual({ runs: 0, claims: 0, started: 0 });
    expect(calls).toEqual(["roots-cleanup"]);
  });

  test("Stop while the paid claim is made: the claimed child still never starts", async () => {
    const { seen, child, onEvent } = watched();
    const stop = new AbortController();
    const runner = createAgentCallRunner({
      cwd: "/work/project",
      registry: registryOf(child),
      onEvent,
      beforeChildRun: () => {
        seen.claims += 1;
        stop.abort();
        return true;
      },
    });
    const result = await runner.run(
      { occurrenceId: "claim", provider: "codex", prompt: "x", mode: "read_only" },
      { abortSignal: stop.signal },
    );
    expect(result.status).toBe("interrupted");
    expect(seen).toEqual({ runs: 0, claims: 1, started: 0 });
  });
});
