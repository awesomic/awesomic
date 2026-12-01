/**
 * The crash disposition decides two things the turn loop used to decide inline:
 * what is safe to write to the worker log, and whether another delivery could
 * possibly behave differently. Both are load-bearing — the first keeps untrusted
 * project file names out of logs, the second is what stops a deterministic
 * restore failure burning three full sandbox lifecycles.
 */

import { describe, expect, test } from "bun:test";
import { SandboxPersistentReplacementError } from "@/sandbox/backend.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import { HostTreeReseedIncompleteError } from "@/sandbox/host-tree-reseed.ts";
import { SandboxAcquireIndeterminateError, SandboxUnavailableError } from "@/sandbox/lifecycle.ts";
import { DrainInProgressError, PROJECT_DRIVE_ERROR_CODES } from "@/sandbox/project-drive-access.ts";
import { WorkerError } from "@/shared/errors.ts";
import { AGENT_TURN_ABORT_REASONS, abortAgentTurn } from "../agent-turn-abort-disposition.ts";
import {
  describeAgentTurnCrash,
  isTerminalOnFirstDelivery,
  isTurnFailureStreakExempt,
  isUserStopAbort,
  isUserStopAbortCrash,
} from "../agent-turn-crash-disposition.ts";
import { SandboxProviderReplayRefusedError } from "../sandbox-turn-checkout.ts";
import { diagnoseWorkspaceRestore, PersistentWorkspaceRestoreIncompleteError } from "../workspace-restore-diagnosis.ts";

function bridgeResult(overrides: Partial<WorkspaceBridgeResult>): WorkspaceBridgeResult {
  return {
    completion: "incomplete",
    count: 0,
    bytes: 0,
    deleted: 0,
    changedPaths: [],
    deletedPaths: [],
    skipped: {},
    failedPaths: [],
    incompleteRoot: "project",
    ...overrides,
  };
}

function restoreError(result: WorkspaceBridgeResult) {
  return new PersistentWorkspaceRestoreIncompleteError(diagnoseWorkspaceRestore(result));
}

/** An 83.8 MB `.fig` — the exact shape that locked a designer out for five days. */
const deterministic = () =>
  restoreError(
    bridgeResult({
      skipped: { oversized: 1 },
      oversizedFiles: [{ root: "project", path: "clients/acme/brand-kit.fig", size: 87_900_000 }],
    }),
  );

/** A transfer fault: infrastructure, not a property of the tree. */
const nonDeterministic = () => restoreError(bridgeResult({ skipped: { transfer_failed: 2 } }));

describe("describeAgentTurnCrash — log redaction", () => {
  test("a restore failure logs the redacted structured detail, never the user file name", () => {
    const error = deterministic();
    // The user-facing message names the file; the log must not.
    expect(error.message).toContain("brand-kit.fig");

    const { logDetail } = describeAgentTurnCrash(error);

    expect(JSON.stringify(logDetail)).not.toContain("brand-kit.fig");
    expect(logDetail.error).toBe("Persistent sandbox workspace restore did not complete");
    expect(logDetail.workspace_restore).toMatchObject({ deterministic: true, root: "project" });
  });

  test("the redaction survives a wrapped cause chain", () => {
    const wrapped = new Error("recovery quarantine failed", { cause: deterministic() });

    expect(JSON.stringify(describeAgentTurnCrash(wrapped).logDetail)).not.toContain("brand-kit.fig");
  });

  test("an ordinary crash keeps the normal formatted cause chain and adds no restore field", () => {
    const { logDetail } = describeAgentTurnCrash(new Error("provider socket died"));

    expect(logDetail.error).toContain("provider socket died");
    expect(logDetail.workspace_restore).toBeUndefined();
  });
});

describe("isTerminalOnFirstDelivery", () => {
  test("a deterministic restore cap is terminal", () => {
    expect(isTerminalOnFirstDelivery(deterministic())).toBe(true);
  });

  test("a deterministic restore cap wrapped in a cause is still terminal", () => {
    expect(isTerminalOnFirstDelivery(new Error("cold lease", { cause: deterministic() }))).toBe(true);
  });

  test("a replay refusal is terminal", () => {
    expect(isTerminalOnFirstDelivery(new SandboxProviderReplayRefusedError())).toBe(true);
  });

  test("a NON-deterministic restore failure keeps its full delivery budget", () => {
    // An infrastructure fault may legitimately succeed on the next delivery;
    // settling it on delivery 1 would burn the retries it actually needs.
    expect(isTerminalOnFirstDelivery(nonDeterministic())).toBe(false);
  });

  test("an ordinary crash keeps its full delivery budget", () => {
    expect(isTerminalOnFirstDelivery(new Error("provider socket died"))).toBe(false);
  });
});

describe("a host folder that could not be brought up to date from Files", () => {
  const incomplete = () =>
    new HostTreeReseedIncompleteError({ unreadable: ["brand/logo.svg"], conflicts: [], fileIds: ["f-1"] });

  test("is terminal on its first delivery and never moves the failure streak, wrapped or not", () => {
    for (const error of [incomplete(), new Error("turn start", { cause: incomplete() })]) {
      expect(isTerminalOnFirstDelivery(error)).toBe(true);
      expect(isTurnFailureStreakExempt(error)).toBe(true);
    }
  });

  test("logs file ids and counts, never the file name the chat shows", () => {
    const error = incomplete();
    expect(error.message).toContain("brand/logo.svg");

    const { logDetail } = describeAgentTurnCrash(new Error("turn start", { cause: error }));

    expect(JSON.stringify(logDetail)).not.toContain("logo.svg");
    expect(logDetail).toMatchObject({ host_reseed: { unresolved: 1, file_ids: ["f-1"] } });
  });
});

describe("a turn the project computer refused while restarting", () => {
  test("keeps its delivery budget and never moves the failure streak, as the typed error or the Files 503", () => {
    const filesWrite = new WorkerError("restarting", PROJECT_DRIVE_ERROR_CODES.DrainInProgress, 503);
    for (const error of [new DrainInProgressError(), filesWrite, new Error("turn lease", { cause: filesWrite })]) {
      // The restart ends on its own, so another delivery can succeed.
      expect(isTerminalOnFirstDelivery(error)).toBe(false);
      // Nothing reached a provider: not evidence of a broken chat.
      expect(isTurnFailureStreakExempt(error)).toBe(true);
    }
    expect(isTurnFailureStreakExempt(new WorkerError("busy", PROJECT_DRIVE_ERROR_CODES.Busy, 503))).toBe(false);
  });
});

describe("isUserStopAbort — the only reason that settles a turn on its first delivery", () => {
  function abortedWith(reason?: unknown): AbortSignal {
    const controller = new AbortController();
    if (reason === undefined) controller.abort();
    else controller.abort(reason);
    return controller.signal;
  }

  test("a user Stop is a user stop", () => {
    const controller = new AbortController();
    abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.UserStop);
    expect(isUserStopAbort(controller.signal)).toBe(true);
  });

  test.each([
    ["worker shutdown", AGENT_TURN_ABORT_REASONS.WorkerShutdown],
    ["task drain", AGENT_TURN_ABORT_REASONS.TaskDrain],
    ["budget pause", AGENT_TURN_ABORT_REASONS.BudgetPause],
  ])("%s is NOT a user stop", (_name, reason) => {
    // `isIntentionalAgentTurnInterruption` is true for all three. Reusing it
    // here would stop a graceful deploy from handing its in-flight turns to
    // the next worker, and would swallow the drain and pause dispositions.
    const controller = new AbortController();
    abortAgentTurn(controller, reason);
    expect(isUserStopAbort(controller.signal)).toBe(false);
  });

  test("an operational abort carrying an Error is NOT a user stop", () => {
    expect(isUserStopAbort(abortedWith(new Error("provider account disconnected")))).toBe(false);
  });

  test("a bare abort() is NOT a user stop", () => {
    // `isIntentionalAgentTurnInterruption` is true for this too.
    expect(isUserStopAbort(abortedWith())).toBe(false);
  });

  test("an unrelated non-Error reason is NOT a user stop", () => {
    expect(isUserStopAbort(abortedWith("some_other_reason"))).toBe(false);
  });

  test("a signal that never aborted is NOT a user stop", () => {
    expect(isUserStopAbort(new AbortController().signal)).toBe(false);
  });
});

describe("isUserStopAbortCrash", () => {
  function stopped(): AbortSignal {
    const controller = new AbortController();
    abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.UserStop);
    return controller.signal;
  }

  test("matches the raw abort reason the acquire rejects with", () => {
    const signal = stopped();
    expect(isUserStopAbortCrash(signal, signal.reason)).toBe(true);
  });

  test("matches the reason wrapped in SandboxAcquireIndeterminateError", () => {
    const signal = stopped();
    const wrapped = new SandboxAcquireIndeterminateError(signal.reason, Promise.resolve());
    expect(isUserStopAbortCrash(signal, wrapped)).toBe(true);
  });

  test("matches the reason nested deeper in a cause chain", () => {
    const signal = stopped();
    const inner = new SandboxAcquireIndeterminateError(signal.reason, Promise.resolve());
    expect(isUserStopAbortCrash(signal, new Error("outer", { cause: inner }))).toBe(true);
  });

  test("does NOT match an unrelated failure that merely happened on a stopped turn", () => {
    // The window this closes: a turn stopped AFTER its reply was durable, whose
    // workspace pull then failed, still owes a settlement resume. Acking it as
    // interrupted would strand that settlement, so it must stay a crash.
    const signal = stopped();
    expect(isUserStopAbortCrash(signal, new Error("workspace bridge context incomplete"))).toBe(false);
  });

  test("does NOT match when the turn was not stopped by the user", () => {
    const controller = new AbortController();
    abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.WorkerShutdown);
    expect(isUserStopAbortCrash(controller.signal, controller.signal.reason)).toBe(false);
  });
});

describe("a sandbox replacement refused as unsafe settles on the first delivery", () => {
  /** The exact production shape: the refusal arrives wrapped by the lifecycle error. */
  function unretirable() {
    return new SandboxUnavailableError(
      new SandboxPersistentReplacementError(
        "Persistent sandbox replacement cannot retire concrete session sbx_stale because Vercel deletion is not session-fenced",
        { disposition: "unsafe" },
      ),
    );
  }

  test("is terminal, so it does not spend three sandbox lifecycles reaching the same wall", () => {
    expect(isTerminalOnFirstDelivery(unretirable())).toBe(true);
  });

  test("is terminal through the wrapper the turn loop adds", () => {
    expect(isTerminalOnFirstDelivery(new Error("cold lease", { cause: unretirable() }))).toBe(true);
  });

  test("a retryable replacement keeps its redeliveries", () => {
    const transient = new SandboxUnavailableError(
      new SandboxPersistentReplacementError("snapshot rebind response was indeterminate", {
        disposition: "retryable",
      }),
    );

    // A control-plane blip clears on the next attempt; only the refusal is terminal.
    expect(isTerminalOnFirstDelivery(transient)).toBe(false);
  });

  test("the default disposition is still retryable", () => {
    const unspecified = new SandboxUnavailableError(new SandboxPersistentReplacementError("replacement failed"));

    expect(isTerminalOnFirstDelivery(unspecified)).toBe(false);
  });
});
