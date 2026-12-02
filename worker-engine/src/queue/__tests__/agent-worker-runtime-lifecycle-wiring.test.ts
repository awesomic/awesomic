/**
 * Where the worker turn emits its runtime lifecycle facts.
 *
 * `sandbox-lifecycle-emitter-contract.test.ts` proves every declared reason has
 * a production emitter; this proves the emitters sit at the moments that make
 * them true. Both matter, because a fact emitted at the wrong moment is exactly
 * the defect #1797 exists to remove — the `lifecycle: running` envelope is
 * pushed before the CLI starts, and `log.info("sandbox acquired")` fires after
 * the workspace seed.
 *
 * Position is asserted against the source because these seams live inside one
 * 4,000-line `runOne` closure with no injectable boundary of their own. That is
 * the same shape as `agent-worker-app-runtime-keepalive-wiring.test.ts`, whose
 * ordering guarantees are checked the same way.
 *
 * CI lane: the `queue` area of the "Worker suites" step, where this focused
 * source-wiring contract runs directly.
 */

import { describe, expect, test } from "bun:test";

const source = await Bun.file(new URL("../agent-worker.ts", import.meta.url)).text();

/** Index of the first occurrence, asserted present so a rename fails loudly. */
function at(needle: string): number {
  const index = source.indexOf(needle);
  expect({ needle, found: index >= 0 }).toEqual({ needle, found: true });
  return index;
}

describe("runtime lifecycle facts are emitted where they become true", () => {
  test("the acquisition window closes before the workspace seed, not after it", () => {
    // `admitInitialSavedSkillSandbox` is the workspace/capability seed, and the
    // pre-existing `sandbox acquired` line sits after it. A runtime fact that
    // waited for the seed could not answer "did the runtime come up?"
    // separately from "was the workspace ready?".
    const settle = at("settleRuntimeAcquisition();");
    expect(settle).toBeLessThan(at("await admitInitialSavedSkillSandbox({"));
    expect(settle).toBeLessThan(at('log.info("sandbox acquired"'));
  });

  test("the acquisition window opens before either backend branch", () => {
    const opens = at("acquiringRuntime = !preTurnErr;");
    expect(opens).toBeLessThan(
      at("if (!preTurnErr && isRunnerRuntimeProvider(runtimeBackendKind) && activeRuntime && deps.runtimeTokenStore)"),
    );
    expect(opens).toBeLessThan(at('} else if (!preTurnErr && runtimeBackendKind === "vercel") {'));
    expect(opens).toBeLessThan(at("settleRuntimeAcquisition();"));
  });

  test("a throw inside that window is classified rather than left silent", () => {
    // The catch closes the window with the error and the turn's own abort
    // signal; `settleRuntimeAcquisition` is a no-op once already settled.
    expect(source).toContain("settleRuntimeAcquisition({ error: err, turnCancelled: ac.signal.aborted });");
    expect(source).toContain("runtimeAcquisitionOutcome({ sandboxAcquired: acq !== null, failure: classified })");
  });

  test("route acceptance reads the decision the admitted branch used to discard", () => {
    // The revalidation itself moved into `queue/turn-route-revalidation.ts` so a
    // chat turn's persisted decision is checked alongside a scheduled one. The
    // invariant is unchanged and is what this guards: the accepted routeId is
    // KEPT rather than discarded, it is read before the fact that names it, and
    // both happen before anything can reach a provider.
    const readsRouteId = at("turnLifecycle.routeId = await assertStoredRoutesStillHold(");
    expect(source).toContain(
      "if (!preTurnErr && deps.pool) {\n        turnLifecycle.routeId = await assertStoredRoutesStillHold(",
    );
    const emits = at('recordSandboxLifecycle("route_accepted", turnLifecycle');
    expect(readsRouteId).toBeLessThan(emits);
    // Still before anything can reach a provider.
    expect(emits).toBeLessThan(at("const buildTurnInput ="));
  });

  test("refused turns gate Instant Read and runtime skill delivery", () => {
    expect(at("!preTurnErr &&\n        payload.instantReadCandidate === true")).toBeLessThan(
      at("instantReadTurn = instantReadRunner"),
    );
    // Instant Read runs beside the turn; a turn refused before its prompt never persists it.
    expect(source).toContain("if (instantReadTurn && preTurnErr) await instantReadTurn.abandon();");
    // Settled before the brokered-spend watch starts: only the try/finally around
    // the attempt stops that watch, so a settlement throw after it would leak it.
    expect(at("instantReadTurn.settleForProviderPrompt(")).toBeLessThan(
      at("const brokeredSpendWatch = watchTurnBrokeredSpend("),
    );
    expect(source.replace(/\s+/g, " ")).toContain("preTurnErr ? null : await resolveRuntimeConfig(");
  });

  test("the provider hand-off fact comes from the loop, not from the builder", () => {
    // The builder cannot know it: a Fusion synthesizer escalation moves the
    // model after the input is built, and an adapter can refuse synchronously.
    const wired = at("onProviderExecutionStarted: (execution) => {");
    expect(wired).toBeGreaterThan(at("const buildTurnInput ="));
    expect(source).toContain('recordSandboxLifecycle("provider_execution_started", turnLifecycle');
    expect(source).toContain("effective_provider: execution.provider");
  });

  test("every swallowed cleanup failure names itself before the terminal fact", () => {
    // The `finally` deliberately swallows these so one failed teardown cannot
    // mask the turn's real error. Each one still has to be counted, or the
    // terminal fact would assert a settlement that did not happen.
    const swallowed = [
      "cursor_credential_revoke",
      "scripted_turn_cleanup",
      "provider_auth_credential_release",
      "provider_auth_runtime_retirement",
      "lease_quarantine_not_destroyed",
      "provider_auth_containment_release",
      "scripted_turn_sandbox_destroy",
      "runtime_proxy_token_revoke",
      "warm_lease_finish",
      "warm_lease_finish_quarantine",
      "sandbox_release",
    ];
    const terminal = at("recordSandboxLifecycle(terminalCleanupOutcome(cleanupFailures), turnLifecycle");
    const misplaced = swallowed.filter((step) => {
      const index = source.indexOf(`recordCleanupFailure("${step}")`);
      return index < 0 || index > terminal;
    });
    expect(misplaced).toEqual([]);
  });

  test("no teardown step in the finally swallows a failure without naming it", () => {
    // The list above can rot: a future teardown step could add its own
    // `.catch(...)` and silently restore the lie. Every swallow inside the
    // cleanup block must sit within reach of a `recordCleanupFailure` call.
    const cleanup = source.slice(
      at("await cursorTurnLifecycle?.close()"),
      at("terminalCleanupOutcome(cleanupFailures)"),
    );
    const unnamed: string[] = [];
    for (const match of cleanup.matchAll(/\.catch\(/g)) {
      const window = cleanup.slice(match.index, match.index + 700);
      // Two indirect namings: `.catch(() => undefined)` and the provider-auth
      // finalize catch both hand their failure to
      // `applyProviderAuthFinalizationPatch`, which records
      // `provider_auth_credential_release` itself.
      const named =
        window.includes("recordCleanupFailure(") ||
        window.startsWith(".catch(() => undefined)") ||
        window.includes("credentialReleaseFailed: true");
      if (named) continue;
      unnamed.push(cleanup.slice(Math.max(0, match.index - 90), match.index + 12).trim());
    }
    expect(unnamed).toEqual([]);
  });

  test("a sub-agent's failed proxy close never drops the containment callback the root turn retained", () => {
    // Root and sub-agent failures share one handler, in either order. A child's
    // patch has no callback; overwriting with it would leave the root's
    // materialization authority unreleasable after the runtime is destroyed.
    const handler = source.slice(
      at("const applyProviderAuthFinalizationPatch"),
      at("const releaseRuntimeFenceAfterRuntimeDestroyed"),
    );
    expect(handler).not.toContain("releaseProviderAuthContainment = patch.releaseContainment ?? null");
    expect(handler).toContain(
      "if (patch.releaseContainment) releaseProviderAuthContainment = patch.releaseContainment;",
    );
  });

  test("the terminal fact is earned, never hardcoded to the settled word", () => {
    // The regression this pins: emitting `sandbox_cleanup_settled` outright,
    // which tells an operator the sandbox and the revocable credential are gone
    // while they may still be live.
    expect(source).not.toContain('recordSandboxLifecycle("sandbox_cleanup_settled"');
    expect(source).toContain("recordSandboxLifecycle(terminalCleanupOutcome(cleanupFailures), turnLifecycle");
    // And it is the last thing the turn does, after every teardown step.
    const terminal = at("recordSandboxLifecycle(terminalCleanupOutcome(cleanupFailures), turnLifecycle");
    expect(terminal).toBeGreaterThan(at("await releaseChatSandbox(acq, { permanent })"));
    expect(terminal).toBeGreaterThan(at("await revokeRuntimeProxyTokens("));
    expect(terminal).toBeGreaterThan(at("await finishWarmLeaseTimeoutHandoff({"));
  });

  test("durable provider-auth retirement hand-off is recorded as pending, not retired", () => {
    expect(source).toContain('let providerAuthRuntimeRetirement: "none" | "pending" | "retired" = "none";');
    expect(source).toContain("providerAuthRuntimeRetirement = await retireProviderAuthRuntimeWithHeldLocks({");
    expect(source).toContain("provider_auth_runtime_retirement:");
  });
});
