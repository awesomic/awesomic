import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import {
  getSandboxMetrics,
  recordAcquireFailure,
  recordBroker5xx,
  recordColdStart,
  recordRunTotal,
  recordTeardownFailure,
  resetSandboxMetricsForTest,
} from "../metrics.ts";

const WORKER_SRC = resolve(import.meta.dir, "../..");
const agentWorkerSource = readFileSync(resolve(WORKER_SRC, "queue/agent-worker.ts"), "utf8");

describe("sandbox metrics counters", () => {
  beforeEach(() => resetSandboxMetricsForTest());

  test("accumulates cold-start + run-total latency counts", () => {
    recordColdStart(100);
    recordColdStart(200);
    recordRunTotal(50);
    const m = getSandboxMetrics();
    expect(m.cold_start_count).toBe(2);
    expect(m.cold_start_total_ms).toBe(300);
    expect(m.run_count).toBe(1);
    expect(m.run_total_ms).toBe(50);
  });

  test("counts acquire / teardown / broker-5xx failures", () => {
    recordAcquireFailure({ taskId: "t1", error: "boom" });
    recordTeardownFailure({ taskId: "t2", error: "stop failed" });
    recordBroker5xx({ route: "/proxy/browse", sandbox: "chat-x", status: 500 });
    recordBroker5xx({ route: "/proxy/templates-rag", sandbox: "chat-y", status: 500 });
    const m = getSandboxMetrics();
    expect(m.acquire_failure_count).toBe(1);
    expect(m.teardown_failure_count).toBe(1);
    expect(m.broker_5xx_count).toBe(2);
  });

  test("getSandboxMetrics returns a copy (caller cannot mutate internal counters)", () => {
    const snap = getSandboxMetrics();
    snap.acquire_failure_count = 999;
    expect(getSandboxMetrics().acquire_failure_count).toBe(0);
  });
});

// One sandbox teardown failure must reach an operator exactly once: one
// increment of the /metrics counter and one attributable log line. Both worker
// catch sites used to add a log.warn() of their own beside
// recordTeardownFailure(), which already logs, so every failure landed twice.
//
// The first version of this suite pinned that by counting `recordTeardownFailure({`
// occurrences in agent-worker.ts and scanning ±4 lines around each. That was
// wrong twice over. The count is an exhaustiveness assertion over a file this
// module does not own, so a legitimate third call site landing from another
// branch turned it red with no behaviour change at all. And the window scan
// cannot tell a duplicate apart from an escalation: the third site logs
// `log.error("scripted-turn sandbox destroy failed", …)`, a different condition
// (permanent destroy of a sandbox whose scripted-turn credential cleanup already
// failed) at a different severity, which recordTeardownFailure's fixed
// warn/{taskId,error} shape cannot carry. Deleting that line to satisfy the scan
// would let the test dictate production logging.
//
// So pin the invariant instead of the call-site census:
//   * the emitter logs once per call and never dedupes,
//   * nothing else in the worker emits the `sandbox_teardown_failure` event, and
//   * the one teardown path that can actually fail in production — the warm-lease
//     stop-error callback — records the failure and adds no line of its own.
// All three survive a new legitimate call site.
describe("recordTeardownFailure logging", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  let stderrLines: string[];
  let origStderrWrite: typeof process.stderr.write;

  beforeEach(() => {
    resetSandboxMetricsForTest();
    stderrLines = [];
    origStderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      stderrLines.push(chunk.trim());
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = origStderrWrite;
  });

  test("one teardown failure produces exactly one attributable log line", () => {
    recordTeardownFailure({ taskId: "t1", error: "stop failed" });

    expect(stderrLines).toHaveLength(1);
    const entry = JSON.parse(stderrLines[0]!);
    expect(entry.level).toBe("warn");
    expect(entry.event).toBe("sandbox_teardown_failure");
    expect(entry.task_id).toBe("t1");
    expect(entry.error).toBe("stop failed");
    expect(getSandboxMetrics().teardown_failure_count).toBe(1);
  });

  test("a retried stop failure is counted and logged again, never deduped", () => {
    // warm-lease.ts re-arms a failed stop (`retryAtMs = now() + stopRetryMs`)
    // and calls onStopError again for the same lease, so one lease can fail
    // teardown repeatedly. The emitter stays unconditional: suppressing the
    // repeat would desync the /metrics counter from the log, and a caller
    // compensating with a line of its own is how the double-log started.
    recordTeardownFailure({ taskId: "t1", error: "stop failed" });
    recordTeardownFailure({ taskId: "t1", error: "stop failed" });

    expect(stderrLines).toHaveLength(2);
    expect(getSandboxMetrics().teardown_failure_count).toBe(2);
  });

  test("recordTeardownFailure is the only emitter of sandbox_teardown_failure", async () => {
    // Exhaustive over the event name that log-based alerting keys on, not over
    // call sites — a new caller cannot break it, a second emitter can.
    const emitters: string[] = [];
    for await (const path of new Bun.Glob("**/*.ts").scan({ cwd: WORKER_SRC })) {
      if (path.includes("__tests__")) continue;
      const text = await Bun.file(resolve(WORKER_SRC, path)).text();
      if (text.includes('"sandbox_teardown_failure"')) emitters.push(path);
    }

    expect(emitters.sort()).toEqual(["sandbox/metrics.ts"]);
  });

  test("the warm-lease stop-error callback records the failure and logs no line of its own", () => {
    // The only teardown path that can reject in production. The other two
    // catch sites release a DigitalOcean droplet handle, whose stop()/destroy()
    // are deliberate no-ops (sandbox/backends/digitalocean.ts); the Vercel path
    // always holds a warm-lease checkout and stops through this callback.
    const handlerStart = agentWorkerSource.indexOf("onStopError: (");
    const handlerEnd = agentWorkerSource.indexOf("\n    });", handlerStart);
    const recordsFailure = agentWorkerSource.indexOf("recordTeardownFailure({", handlerStart);

    expect(handlerStart).toBeGreaterThan(-1);
    expect(handlerEnd).toBeGreaterThan(handlerStart);
    expect(recordsFailure).toBeGreaterThan(handlerStart);
    expect(recordsFailure).toBeLessThan(handlerEnd);

    // Ignore comment lines: the explanatory comment in that callback
    // deliberately names log.warn().
    const handlerBody = agentWorkerSource
      .slice(handlerStart, handlerEnd)
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(
      /log\.(warn|error)\(/.test(handlerBody),
      "warm-lease stop-error callback logs locally; recordTeardownFailure() is the sole emitter",
    ).toBe(false);
  });
});
