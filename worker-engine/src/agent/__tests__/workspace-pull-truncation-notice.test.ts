import { describe, expect, test } from "bun:test";
import type { SandboxHandle } from "../../sandbox/backend.ts";
import { MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS, MAX_WORKSPACE_PULL_DEADLINE_MS } from "../../sandbox/bridge-limits.ts";
import type { WorkspacePullTruncation } from "../../sandbox/file-bridge.ts";
import { runWorkspacePullConvergence } from "../../sandbox/workspace-pull-convergence.ts";
import { buildWorkspacePullTruncation } from "../../sandbox/workspace-pull-delta.ts";
import { pullSandboxRootPage } from "../../sandbox/workspace-pull-pagination.ts";
import {
  buildWorkspacePullTruncationNotice,
  combineWorkspaceTurnNotices,
} from "../workspace-pull-truncation-notice.ts";

/** A structural record where no per-file counter explains the stop. */
const zeroStructuralTruncation: WorkspacePullTruncation = {
  kind: "structural",
  manifestComplete: false,
  deletionAuthorized: false,
  fileCountCap: 0,
  totalCap: 0,
  oversized: 0,
  manifestEntryCap: 0,
  manifestBytesCap: 0,
  directoryCap: 0,
};

describe("buildWorkspacePullTruncationNotice", () => {
  test("describes a transient content cap without falsely claiming deletions were withheld", () => {
    const notice = buildWorkspacePullTruncationNotice(
      {
        kind: "transient",
        manifestComplete: true,
        deletionAuthorized: true,
        fileCountCap: 3,
        totalCap: 1,
        oversized: 0,
        manifestEntryCap: 0,
        manifestBytesCap: 0,
        directoryCap: 0,
      },
      {},
    );

    expect(notice).toContain("were still removed safely");
    expect(notice).not.toContain("next turn");
    expect(notice).not.toContain("retry the remaining files");
  });

  test("honestly says when bounded convergence exhausted all pull rounds", () => {
    const notice = buildWorkspacePullTruncationNotice(
      {
        kind: "transient",
        manifestComplete: true,
        deletionAuthorized: true,
        fileCountCap: 0,
        totalCap: 1,
        oversized: 0,
        manifestEntryCap: 0,
        manifestBytesCap: 0,
        directoryCap: 0,
        roundsAttempted: MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS,
      },
      {},
    );
    expect(notice).toContain(`attempted ${MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS} times`);
    expect(notice).toContain("next turn");
  });

  test("names the concrete action for a structural manifest refusal and says deletions were withheld", () => {
    const notice = buildWorkspacePullTruncationNotice(
      {
        kind: "structural",
        manifestComplete: false,
        deletionAuthorized: false,
        fileCountCap: 0,
        totalCap: 0,
        oversized: 2,
        manifestEntryCap: 1,
        manifestBytesCap: 0,
        directoryCap: 0,
      },
      {},
    );

    expect(notice).toContain("Deletions were withheld");
    expect(notice).toContain("512 MB");
    expect(notice).toContain("200,000");
    expect(notice).not.toContain("next turn will finish");
  });

  test("says deletions were withheld when a transient pull follows an incomplete push baseline", () => {
    const notice = buildWorkspacePullTruncationNotice(
      {
        kind: "transient",
        manifestComplete: false,
        deletionAuthorized: false,
        fileCountCap: 0,
        totalCap: 0,
        oversized: 0,
        manifestEntryCap: 0,
        manifestBytesCap: 0,
        directoryCap: 0,
      },
      {},
    );

    expect(notice).toContain("Deletions were withheld");
    expect(notice).not.toContain("were still removed safely");
    expect(notice).not.toContain("next turn");
  });

  test("names the retained directory cap", () => {
    const notice = buildWorkspacePullTruncationNotice(
      {
        kind: "structural",
        manifestComplete: true,
        deletionAuthorized: false,
        fileCountCap: 0,
        totalCap: 0,
        oversized: 0,
        manifestEntryCap: 0,
        manifestBytesCap: 0,
        directoryCap: 1,
      },
      {},
    );

    expect(notice).toContain("5,000 folders or fewer");
  });

  test("names retained push read failures as structural and says deletions were withheld", () => {
    const notice = buildWorkspacePullTruncationNotice(
      {
        kind: "structural",
        manifestComplete: true,
        deletionAuthorized: false,
        fileCountCap: 0,
        totalCap: 0,
        oversized: 0,
        manifestEntryCap: 0,
        manifestBytesCap: 0,
        directoryCap: 0,
        readFailed: 2,
      },
      {},
    );

    expect(notice).toContain("2 unreadable workspace files");
    expect(notice).toContain("Deletions were withheld");
    expect(notice).not.toContain("were still removed safely");
  });

  test("says plainly that the file scan failed or ran out of time, from the real timed-out pull page", async () => {
    // Drive the real producer: the sandbox scan command times out, which is
    // exactly what a pull past PULL_ENUMERATION_TIMEOUT_MS looks like to the host.
    const skipped: Record<string, number> = {};
    const timedOutSandbox = {
      writeFile: async () => {},
      removeFile: async () => {},
      runCommand: async () => {
        throw new Error("command timed out after 300000ms");
      },
    } as unknown as SandboxHandle;
    const page = await pullSandboxRootPage({
      sandbox: timedOutSandbox,
      root: "/vercel/sandbox",
      scratchRoot: "/tmp",
      rootKind: "project",
      limits: { maxFiles: 10, maxBytes: 1024 },
      skipped,
      baselineFiles: [],
      baselineComplete: true,
      pathIsAllowed: () => true,
      // Never reached: the sandbox times out before any manifest or archive is parsed.
      parseManifest: () => ({ ok: false, reason: "manifest_malformed" }),
      parseArchive: () => ({ ok: false, reason: "archive_invalid" }),
    });
    expect(page).toBeNull();
    const truncation = buildWorkspacePullTruncation({
      pullMetadata: null,
      pushIncompleteness: undefined,
      hasPushBaseline: true,
      transferFailed: 0,
      manifestComplete: false,
      deletionAuthorized: false,
      laterRoundIncomplete: true,
      roundsAttempted: 0,
    });

    const notice = buildWorkspacePullTruncationNotice(truncation, skipped);

    expect(notice).toContain("Some of this turn's files may not be in your project yet");
    expect(notice).toContain("ran out of time or hit an error");
    expect(notice).toContain("Ask the agent to continue and it will try again");
    expect(notice).toContain("ask the agent which folders are largest");
    // Never tell the user to throw away build output or caches: they travel with the project on purpose.
    expect(notice).not.toMatch(/delete|build output|caches/i);
    expect(notice).toContain("Deletions were withheld");
    expect(notice).not.toContain("unreadable or unsupported paths");
  });

  test("says the turn hit its time or size limit when the paged pull stopped at its envelope", async () => {
    // Drive the real producer: the whole-pull deadline has already passed when
    // the next page is due, so convergence records its own stop reason.
    const skipped: Record<string, number> = {};
    await runWorkspacePullConvergence({
      workspaceRootFd: -1,
      initialPull: { files: [], metadata: { manifestComplete: true, oversized: 0, selectionComplete: false } },
      priorByPath: new Map(),
      baselineFiles: [],
      skipped,
      changedPaths: [],
      failedPaths: [],
      writeFile: () => {},
      startedAtMs: 0,
      now: () => MAX_WORKSPACE_PULL_DEADLINE_MS + 1,
      nextPull: async () => null,
    });

    const notice = buildWorkspacePullTruncationNotice(
      { ...zeroStructuralTruncation, manifestComplete: true, roundsAttempted: 1 },
      skipped,
    );

    expect(notice).toContain("Some of this turn's files may not be in your project yet");
    expect(notice).toContain("reached the time or size limit");
    expect(notice).toContain("Reduce or split the generated output, then ask the agent to continue");
    expect(notice).not.toContain("unreadable or unsupported paths");
  });

  test("says the changed-file list could not be verified when the sandbox's archive could not be read back", () => {
    const notice = buildWorkspacePullTruncationNotice(zeroStructuralTruncation, { archive_metadata_invalid: 1 });

    expect(notice).toContain("list of changed files from the agent's workspace could not be verified");
    expect(notice).toContain("Ask the agent to continue and it will try again");
    expect(notice).not.toContain("unreadable or unsupported paths");
  });

  test("says the changed-file list could not be verified for each parser read-back reason", () => {
    for (const reason of [
      "manifest_malformed",
      "archive_invalid",
      "archive_size_mismatch",
      "archive_digest_mismatch",
    ]) {
      const notice = buildWorkspacePullTruncationNotice(zeroStructuralTruncation, { [reason]: 1 });

      expect(notice).toContain("list of changed files from the agent's workspace could not be verified");
      expect(notice).not.toContain("unreadable or unsupported paths");
    }
  });

  test("names an unsavable file or folder name instead of promising that a retry fixes it", () => {
    const notice = buildWorkspacePullTruncationNotice(zeroStructuralTruncation, { manifest_path_disallowed: 1 });

    expect(notice).toContain("name in the agent's workspace cannot be saved");
    expect(notice).toContain("rename or move it");
    expect(notice).not.toContain("try again");
  });

  test("never names the product or the transfer internals in any notice branch", () => {
    const structural = (extra: Partial<WorkspacePullTruncation>) => ({ ...zeroStructuralTruncation, ...extra });
    const notices = [
      buildWorkspacePullTruncationNotice(structural({ kind: "transient", deletionAuthorized: true, totalCap: 1 }), {}),
      buildWorkspacePullTruncationNotice(
        structural({ kind: "transient", totalCap: 1, roundsAttempted: MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS }),
        {},
      ),
      buildWorkspacePullTruncationNotice(structural({ kind: "transient", transferFailed: 2 }), {}),
      buildWorkspacePullTruncationNotice(
        structural({
          oversized: 1,
          manifestEntryCap: 1,
          manifestBytesCap: 1,
          directoryCap: 1,
          scanEntryCap: 1,
          readFailed: 1,
        }),
        {},
      ),
      buildWorkspacePullTruncationNotice(zeroStructuralTruncation, {}),
      ...["enumerate_failed", "convergence_failed", "manifest_path_disallowed", "archive_metadata_invalid"].map(
        (reason) => buildWorkspacePullTruncationNotice(zeroStructuralTruncation, { [reason]: 1 }),
      ),
    ];

    for (const notice of notices) {
      expect(notice).not.toBeNull();
      expect(notice).not.toMatch(/Studio|mirror|manifest|bridge|deletion authority/i);
    }
  });

  test("keeps the concrete file action when a scan stop and a named file problem happen together", () => {
    const notice = buildWorkspacePullTruncationNotice(
      { ...zeroStructuralTruncation, readFailed: 2 },
      { enumerate_failed: 1 },
    );

    expect(notice).toContain("ran out of time or hit an error");
    expect(notice).toContain("repair or remove 2 unreadable workspace files");
  });

  test("keeps the generic structural copy for a stop reason it does not name", () => {
    const notice = buildWorkspacePullTruncationNotice(zeroStructuralTruncation, { some_future_reason: 1 });

    expect(notice).toContain("inspect the project for unreadable or unsupported paths");
  });

  test("combines pull and upload-deletion notices into one assistant message", () => {
    expect(combineWorkspaceTurnNotices("Pull notice", "Upload notice")).toBe("Pull notice\n\nUpload notice");
    expect(combineWorkspaceTurnNotices(null, "Upload notice")).toBe("Upload notice");
  });
});
