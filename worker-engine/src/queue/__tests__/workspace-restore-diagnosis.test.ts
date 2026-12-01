import { describe, expect, test } from "bun:test";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import {
  diagnoseWorkspaceRestore,
  findPersistentWorkspaceRestoreIncomplete,
  isDeterministicWorkspaceRestoreFailure,
  MAX_RETAINED_RESTORE_FAILED_PATHS,
  MAX_RETAINED_RESTORE_OVERSIZED_FILES,
  PersistentWorkspaceRestoreIncompleteError,
  suggestsProjectIgnore,
} from "../workspace-restore-diagnosis.ts";

function bridgeResult(overrides: Partial<WorkspaceBridgeResult> = {}): WorkspaceBridgeResult {
  return {
    completion: "incomplete",
    count: 0,
    bytes: 0,
    deleted: 0,
    changedPaths: [],
    deletedPaths: [],
    skipped: {},
    failedPaths: [],
    ...overrides,
  };
}

const OVERSIZED_TEST_BYTES = 600 * 1024 * 1024;

describe("diagnoseWorkspaceRestore", () => {
  // The historical 83.8 MB incident is now below the production ceiling. Keep
  // this diagnostic regression above the current cap so its message is real.
  test("names the oversized file and the per-file limit", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        skipped: { oversized: 1 },
        oversizedFiles: [{ root: "project", path: "Hero-video.mp4", size: OVERSIZED_TEST_BYTES }],
      }),
    );

    expect(diagnosis.deterministic).toBe(true);
    expect(diagnosis.deterministicReasons).toEqual(["oversized"]);
    expect(diagnosis.message).toContain("Hero-video.mp4");
    expect(diagnosis.message).toContain("600 MB");
    expect(diagnosis.message).toContain("512 MB");
    expect(diagnosis.message).toMatch(/remove or shrink/i);
  });

  test("falls back to a sizeless per-file-limit message when the size is unknown", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({ skipped: { oversized: 1 }, oversizedFiles: [{ root: "project", path: "huge.psd" }] }),
    );

    expect(diagnosis.deterministic).toBe(true);
    expect(diagnosis.message).toContain("huge.psd");
    expect(diagnosis.message).toContain("512 MB");
    expect(diagnosis.message).not.toContain("undefined");
    expect(diagnosis.message).not.toContain("NaN");
  });

  test("reports how many files are oversized when more than one is", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        skipped: { oversized: 3 },
        oversizedFiles: [{ root: "project", path: "a.fig", size: 60 * 1024 * 1024 }],
      }),
    );

    expect(diagnosis.message).toContain("3 project files");
    expect(diagnosis.message).toContain("a.fig");
  });

  // A large project (2026-08): 21,957 entries and 5,254
  // directories. The traversal aborts AT the entry cap, so the exact total is
  // not knowable without a second full scan — the message states the limit
  // that was crossed instead of inventing a count.
  test("names the entry and folder caps when the counts blew past them", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({ skipped: { entry_count_cap: 1, directory_count_cap: 254 } }),
    );

    expect(diagnosis.deterministic).toBe(true);
    expect(diagnosis.deterministicReasons).toEqual(["entry_count_cap", "directory_count_cap"]);
    expect(diagnosis.message).toContain("200,000");
    expect(diagnosis.message).toMatch(/files and folders/i);
    // The secondary condition is mentioned, but the headline stays on the one
    // the designer should act on first.
    expect(diagnosis.message).toMatch(/also over the limit: folder count/i);
    // The fix is the project's own ignore list, not deleting work.
    expect(diagnosis.message).toContain('like generated/ or tmp/) to "ignore" in somic.runtime.json');
    expect(diagnosis.message).not.toContain("Remove or archive");
    // Never suggest ignoring a publish folder: site publish reads dist/ and build/.
    expect(diagnosis.message).not.toMatch(/\b(dist|build)\//);
  });

  test("names the folder cap on its own", () => {
    const diagnosis = diagnoseWorkspaceRestore(bridgeResult({ skipped: { directory_count_cap: 254 } }));

    expect(diagnosis.deterministicReasons).toEqual(["directory_count_cap"]);
    expect(diagnosis.message).toContain("5,000");
    expect(diagnosis.message).toMatch(/folders/i);
    expect(diagnosis.message).not.toMatch(/also over the limit/i);
    // No generated folder was found, so the example stays generic.
    expect(diagnosis.message).toBe(
      'This generation could not start: your project has more than 5,000 folders. Add folders you don\'t need (like generated/ or tmp/) to "ignore" in somic.runtime.json. Send a new message once that is fixed.',
    );
  });

  test("offers the generated folders the project has as copy-paste ignore entries", () => {
    const diagnosis = diagnoseWorkspaceRestore(bridgeResult({ skipped: { directory_count_cap: 254 } }), [
      "node_modules",
      ".next",
    ]);

    expect(diagnosis.message).toBe(
      'This generation could not start: your project has more than 5,000 folders. To skip the generated folders it has, add them to "ignore" in somic.runtime.json: "node_modules/", ".next/". Send a new message once that is fixed.',
    );
  });

  test("only a project count cap asks for the generated-folder scan", () => {
    expect(suggestsProjectIgnore(bridgeResult({ skipped: { directory_count_cap: 1 } }))).toBe(true);
    expect(suggestsProjectIgnore(bridgeResult({ skipped: { entry_count_cap: 1 } }))).toBe(true);
    expect(suggestsProjectIgnore(bridgeResult({ skipped: { oversized: 1 } }))).toBe(false);
    expect(
      suggestsProjectIgnore(bridgeResult({ skipped: { directory_count_cap: 1 }, incompleteRoot: "chat_context" })),
    ).toBe(false);
    expect(suggestsProjectIgnore(null)).toBe(false);
  });

  // file_count_cap and total_cap were removed from this table deliberately: they
  // are per-STAGE budgets that copyRootInStages carries across, so they are not
  // terminal and must keep the retry budget. See the staging-caps describe block.
  // Folder depth is no longer a cap, and a path too long for the sandbox is
  // excluded without failing the restore, so neither may be named as the cause.
  test.each([["directory_depth_cap"], ["path_too_long"]])("never names %s as a restore cap", (reason) => {
    const diagnosis = diagnoseWorkspaceRestore(bridgeResult({ skipped: { [reason]: 1 } }));

    expect(diagnosis.deterministic).toBe(false);
    expect(diagnosis.deterministicReasons).toEqual([]);
    expect(diagnosis.message).not.toMatch(/nest|deep|levels/i);
  });

  // A transfer/removal/marker failure is an infrastructure fault, not a stable
  // property of the host tree: another delivery can legitimately succeed, so it
  // must keep today's retry budget.
  test.each([
    ["transfer_failed"],
    ["removal_failed"],
    ["directory_create_failed"],
    ["read_failed"],
  ])("treats %s as non-deterministic", (reason) => {
    const diagnosis = diagnoseWorkspaceRestore(bridgeResult({ skipped: { [reason]: 1 } }));

    expect(diagnosis.deterministic).toBe(false);
    expect(diagnosis.deterministicReasons).toEqual([]);
  });

  // The chat context is Studio's own per-chat provider state. A cap crossed
  // there is just as deterministic as one crossed in the project — so it settles
  // on delivery 1 either way — but the project wording would name an internal
  // path the designer cannot find and tell them to shrink a file they do not own.
  test("blames the chat context, not the designer's files, for a chat-context cap", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        incompleteRoot: "chat_context",
        skipped: { oversized: 1 },
        oversizedFiles: [{ root: "chat_context", path: "sessions/rollout.jsonl", size: OVERSIZED_TEST_BYTES }],
      }),
    );

    expect(diagnosis.root).toBe("chat_context");
    // Still terminal: another delivery re-reads the same context tree.
    expect(diagnosis.deterministic).toBe(true);
    expect(diagnosis.deterministicReasons).toEqual(["oversized"]);
    expect(diagnosis.message).toMatch(/this chat's saved context/i);
    expect(diagnosis.message).toMatch(/start a new chat/i);
    // Studio's internal path is not something a designer can act on, and the
    // project advice would be a lie.
    expect(diagnosis.message).not.toContain("rollout.jsonl");
    expect(diagnosis.message).not.toMatch(/your project file/i);
    expect(diagnosis.message).not.toMatch(/remove or shrink/i);
  });

  test("keeps the secondary cap list on the chat-context message", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({ incompleteRoot: "chat_context", skipped: { entry_count_cap: 1, directory_count_cap: 1 } }),
    );

    expect(diagnosis.message).toMatch(/this chat's saved context/i);
    expect(diagnosis.message).toMatch(/also over the limit: folder count/i);
  });

  test("uses the project wording when the bridge attributed the failure to the project root", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        incompleteRoot: "project",
        skipped: { oversized: 1 },
        oversizedFiles: [{ root: "project", path: "concept.fig", size: OVERSIZED_TEST_BYTES }],
      }),
    );

    expect(diagnosis.root).toBe("project");
    expect(diagnosis.message).toContain("concept.fig");
    expect(diagnosis.message).toMatch(/remove or shrink/i);
  });

  test("a missing bridge result is non-deterministic", () => {
    const diagnosis = diagnoseWorkspaceRestore(null);

    expect(diagnosis.completion).toBe("missing");
    expect(diagnosis.deterministic).toBe(false);
  });

  test("bounds the structured detail it retains", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        skipped: { oversized: 40 },
        failedPaths: Array.from({ length: 60 }, (_unused, index) => ({
          root: "project" as const,
          path: `f${index}`,
          reason: "read_failed" as const,
        })),
        oversizedFiles: Array.from({ length: 40 }, (_unused, index) => ({
          root: "project" as const,
          path: `big${index}.fig`,
          size: 60 * 1024 * 1024,
        })),
      }),
    );

    expect(diagnosis.failedPaths).toHaveLength(MAX_RETAINED_RESTORE_FAILED_PATHS);
    expect(diagnosis.failedPathCount).toBe(60);
    expect(diagnosis.oversizedFiles).toHaveLength(MAX_RETAINED_RESTORE_OVERSIZED_FILES);
  });
});

describe("findPersistentWorkspaceRestoreIncomplete", () => {
  test("finds the error through a wrapping cause chain", () => {
    const restoreError = new PersistentWorkspaceRestoreIncompleteError(
      diagnoseWorkspaceRestore(bridgeResult({ skipped: { entry_count_cap: 1 } })),
    );
    const wrapped = new Error("Persistent sandbox workspace restore lost its warm lease", { cause: restoreError });
    const doubleWrapped = new Error("quarantine did not destroy the lease", { cause: wrapped });

    expect(findPersistentWorkspaceRestoreIncomplete(restoreError)).toBe(restoreError);
    expect(findPersistentWorkspaceRestoreIncomplete(wrapped)).toBe(restoreError);
    expect(findPersistentWorkspaceRestoreIncomplete(doubleWrapped)).toBe(restoreError);
  });

  test("returns null for unrelated errors and non-errors", () => {
    expect(findPersistentWorkspaceRestoreIncomplete(new Error("runtime explode"))).toBeNull();
    expect(findPersistentWorkspaceRestoreIncomplete("workspace restore did not complete")).toBeNull();
    expect(findPersistentWorkspaceRestoreIncomplete(null)).toBeNull();
  });

  test("terminates on a self-referential cause chain", () => {
    const looped = new Error("loop") as Error & { cause?: unknown };
    looped.cause = looped;

    expect(findPersistentWorkspaceRestoreIncomplete(looped)).toBeNull();
  });
});

describe("log redaction of untrusted project file names", () => {
  // The user-facing message deliberately names the offending file so a designer
  // knows what to fix. That name is untrusted user data and must never reach the
  // worker log. agent-worker's crash handler logs toLogDetail() instead of the
  // formatted cause chain for exactly this reason.
  const oversizedResult = bridgeResult({
    completion: "incomplete",
    skipped: { oversized: 1 },
    failedPaths: [],
    oversizedFiles: [{ root: "project", path: "Tesla AeroVision Convertible Concept.fig", size: 87_908_401 }],
  });

  test("the user-facing message names the file, by design", () => {
    const error = new PersistentWorkspaceRestoreIncompleteError(diagnoseWorkspaceRestore(oversizedResult));

    expect(error.message).toContain("Tesla AeroVision Convertible Concept.fig");
  });

  test("toLogDetail never carries the file name or the message", () => {
    const error = new PersistentWorkspaceRestoreIncompleteError(diagnoseWorkspaceRestore(oversizedResult));
    const serialized = JSON.stringify(error.toLogDetail());

    expect(serialized).not.toContain("Tesla AeroVision Convertible Concept.fig");
    expect(serialized).not.toContain(".fig");
    // The counts that make the failure diagnosable must survive redaction.
    expect(error.toLogDetail()).toMatchObject({ completion: "incomplete", deterministic: true });
  });

  // `root` is a closed enum, never a path, so it is safe to log — and it is the
  // only field that tells an operator whether a designer's own tree or Studio's
  // chat context crossed the cap.
  test("toLogDetail carries the root that gave up", () => {
    const error = new PersistentWorkspaceRestoreIncompleteError(
      diagnoseWorkspaceRestore(
        bridgeResult({
          incompleteRoot: "chat_context",
          skipped: { oversized: 1 },
          oversizedFiles: [{ root: "chat_context", path: "sessions/rollout.jsonl", size: 87_908_401 }],
        }),
      ),
    );

    expect(error.toLogDetail()).toMatchObject({ root: "chat_context" });
    expect(JSON.stringify(error.toLogDetail())).not.toContain("rollout.jsonl");
  });

  test("the redacted detail is reachable from a wrapped cause chain", () => {
    const error = new PersistentWorkspaceRestoreIncompleteError(diagnoseWorkspaceRestore(oversizedResult));
    const wrapped = new Error("Persistent sandbox workspace restore lost its warm lease", { cause: error });

    const found = findPersistentWorkspaceRestoreIncomplete(wrapped);
    expect(found).toBe(error);
    expect(JSON.stringify(found?.toLogDetail())).not.toContain(".fig");
  });
});

describe("staging caps are not deterministic failures", () => {
  // MAX_BRIDGE_FILES and MAX_BRIDGE_TOTAL_BYTES are PER-STAGE budgets;
  // copyRootInStages carries completed paths forward, so a restore crosses them
  // and still completes. Classifying them as deterministic would settle a turn on
  // delivery 1 that a retry could have completed, and blame file count for a
  // transient fault. file-bridge's isTerminalSelectionFailure omits both.
  test("a staged file-count cap alone does not settle the turn early", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({ completion: "incomplete", skipped: { file_count_cap: 3 } }),
    );

    expect(diagnosis.deterministic).toBe(false);
    expect(diagnosis.deterministicReasons).toEqual([]);
  });

  test("a staged total-bytes cap alone does not settle the turn early", () => {
    const diagnosis = diagnoseWorkspaceRestore(bridgeResult({ completion: "incomplete", skipped: { total_cap: 1 } }));

    expect(diagnosis.deterministic).toBe(false);
  });

  test("the reviewer's case: staged caps plus a transient write fault keeps the retry budget", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        completion: "incomplete",
        skipped: { file_count_cap: 12, total_cap: 2, transfer_failed: 1 },
        failedPaths: [{ root: "project", path: "assets/hero.png", reason: "read_failed" as const }],
      }),
    );

    // The transient transfer_failed is what made this restore incomplete; another
    // delivery may legitimately succeed, so it must NOT be settled on delivery 1.
    expect(diagnosis.deterministic).toBe(false);
    // And the message must not tell the designer to remove files.
    expect(diagnosis.message).not.toContain("Remove or archive");
    // Never suggest ignoring a publish folder: site publish reads dist/ and build/.
    expect(diagnosis.message).not.toMatch(/\b(dist|build)\//);
    expect(diagnosis.message).not.toContain("somic.runtime.json");
  });

  test("a genuine terminal cap alongside staged caps still settles early", () => {
    const diagnosis = diagnoseWorkspaceRestore(
      bridgeResult({
        completion: "incomplete",
        skipped: { file_count_cap: 12, total_cap: 2, entry_count_cap: 1 },
      }),
    );

    expect(diagnosis.deterministic).toBe(true);
    expect(diagnosis.deterministicReasons).toEqual(["entry_count_cap"]);
  });

  test("read_failed keeps the retry budget — it folds in the absent race", () => {
    const diagnosis = diagnoseWorkspaceRestore(bridgeResult({ completion: "incomplete", skipped: { read_failed: 2 } }));

    expect(diagnosis.deterministic).toBe(false);
  });
});

describe("recoverable flag on the persisted envelope", () => {
  // Chat retry affordances are available for recoverable errors. A deterministic
  // failure re-reads the same host tree and fails identically, so
  // marking it recoverable tells the designer "retrying usually works" for
  // something retrying can never fix.
  test("a deterministic cap failure is not recoverable", () => {
    const error = new PersistentWorkspaceRestoreIncompleteError(
      diagnoseWorkspaceRestore(
        bridgeResult({
          completion: "incomplete",
          skipped: { oversized: 1 },
          oversizedFiles: [{ root: "project", path: "big.fig", size: 87_908_401 }],
        }),
      ),
    );

    expect(isDeterministicWorkspaceRestoreFailure(error)).toBe(true);
  });

  test("a transient failure stays recoverable so the retry budget is offered", () => {
    const error = new PersistentWorkspaceRestoreIncompleteError(
      diagnoseWorkspaceRestore(bridgeResult({ completion: "incomplete", skipped: { transfer_failed: 1 } })),
    );

    expect(isDeterministicWorkspaceRestoreFailure(error)).toBe(false);
  });

  test("a non-restore error is never treated as deterministic", () => {
    expect(isDeterministicWorkspaceRestoreFailure(new Error("runtime explode"))).toBe(false);
    expect(isDeterministicWorkspaceRestoreFailure(null)).toBe(false);
  });
});
