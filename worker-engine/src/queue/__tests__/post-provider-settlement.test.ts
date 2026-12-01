import { describe, expect, test } from "bun:test";
import { buildTurnSettlementPublicReceipt, parseTurnSettlementPublicReceipt } from "@/agent/turn-settlement-notice.ts";
import {
  isKnownLossOnlySettlementFailure,
  isLossOnlySettlementFailure,
  isUnenumeratedLossOnlySettlementFailure,
  parseWorkspaceSettlementReceipt,
  serializeWorkspaceSettlementReceipt,
} from "@/agent/workspace-settlement-receipt.ts";
import type { WorkspaceSyncInput, WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import { publishPreparedWorkspaceSites } from "@/agent/workspace-sync-publish.ts";
import { AmbiguousSitePublishAssetsError } from "@/api/lib/site-publish-errors.ts";
import { listSitePublishRootFiles } from "@/api/lib/site-publish-root.ts";
import type { PgPool } from "@/db/pool.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  buildPostProviderProjectFilesReceipt,
  buildPostProviderWorkspaceReceipt,
  executePostProviderSettlement,
  shouldSynthesizeSettlementTurnError,
} from "../post-provider-settlement.ts";

function pull(overrides: Partial<WorkspaceBridgeResult> = {}): WorkspaceBridgeResult {
  return {
    completion: "completed",
    count: 1,
    bytes: 10,
    deleted: 0,
    changedPaths: ["index.html"],
    deletedPaths: [],
    skipped: {},
    failedPaths: [],
    ...overrides,
  };
}

function sync(overrides: Partial<WorkspaceSyncResult> = {}): WorkspaceSyncResult {
  return {
    projectId: "00000000-0000-0000-0000-000000000001",
    synced: 1,
    syncedPaths: ["index.html"],
    confirmedPaths: ["index.html"],
    deletedPaths: [],
    deletedFolderPaths: [],
    createdFolderPaths: [],
    skipped: {},
    ...overrides,
  };
}

describe("post-provider workspace settlement receipt", () => {
  test("persists an exact provider manifest while sandbox pull and project sync are still owed", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      pull: null,
      nullPullStatus: "pending",
      syncMode: "successful",
      touchedFiles: [
        { path: "src", deleted: false, kind: "directory" },
        { path: "src/index.ts", deleted: false },
      ],
      projectFilesStatus: "pending",
      projectFiles: null,
    });

    expect(receipt).toMatchObject({
      stage: "pulled",
      pull: { status: "pending", manifestComplete: false },
      projectFiles: {
        status: "pending",
        mode: "successful",
        manifest: [
          { path: "src", deleted: false, kind: "directory" },
          { path: "src/index.ts", deleted: false, kind: "file" },
        ],
      },
      loss: { certainty: "unknown", knownPaths: [] },
    });
  });

  test("a pull that never ran is reported as unknown loss, never as a skipped project path", () => {
    // Production 2026-10-16: a dropped sandbox connection made the notice read
    // "At least 1 path was skipped during workspace pull" with no path behind it.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      pull: null,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      projectFiles: sync(),
    });

    expect(receipt.pull.skipped).toEqual([{ reason: "pull_failed", count: 1, unit: "operations", paths: [] }]);
    expect(receipt.loss).toEqual({ certainty: "unknown", knownPaths: [] });
    const publicReceipt = buildTurnSettlementPublicReceipt(receipt);
    expect(publicReceipt.receipt.skipped).toEqual([]);
    expect(publicReceipt.receipt.synced).toMatchObject({ count: 1, paths: ["index.html"] });
  });

  test("a project-file save that never ran is reported as unknown loss, never as a skipped project path", () => {
    const pulled = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      pull: pull(),
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "pending",
      projectFiles: null,
    });
    const receipt = buildPostProviderProjectFilesReceipt({
      receipt: pulled,
      projectFilesStatus: "failed",
      projectFiles: null,
    });

    expect(receipt.projectFiles.skipped).toEqual([
      { reason: "project_sync_failed", count: 1, unit: "operations", paths: [] },
    ]);
    expect(receipt.loss.certainty).toBe("unknown");
    expect(buildTurnSettlementPublicReceipt(receipt).receipt.skipped).toEqual([]);
  });

  test("records pull, durable project updates, and the canonical published URL", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pull: pull(),
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      projectFiles: sync({
        autoPublishResults: [
          {
            path: "index.html",
            status: "published",
            publishId: "00000000-0000-0000-0000-000000000002",
            siteId: "00000000-0000-0000-0000-000000000003",
            url: "https://launch.studio.example.test/",
          },
        ],
      }),
    });

    expect(receipt.stage).toBe("complete");
    expect(receipt.projectFiles).toMatchObject({
      manifest: [{ path: "index.html", deleted: false, kind: "file" }],
      syncedPaths: ["index.html"],
      updatedPaths: ["index.html"],
    });
    expect(receipt.publications.artifacts).toEqual([
      {
        path: "index.html",
        status: "published",
        publishId: "00000000-0000-0000-0000-000000000002",
        url: "https://launch.studio.example.test/",
      },
    ]);
    expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
  });

  test("a site publish that fails on two files claiming one public path still settles the turn", async () => {
    // The real producer: two live Files rows at the same path inside a site
    // folder make the publish root claim one public path twice. Its error
    // names that path in URL space, rooted at the site ("/assets/app.css").
    const ambiguity = await listSitePublishRootFiles(
      {
        query: async () => ({
          rows: ["storage/a", "storage/b"].map((storagePath, index) => ({
            id: `file-${index}`,
            name: "app.css",
            mime_type: "text/css",
            storage_path: storagePath,
            size_bytes: 1,
            source_run_id: null,
            metadata: {},
            parent_folder_id: "folder-assets",
            resolved_path: "out/assets/app.css",
          })),
        }),
      } as unknown as Pick<PgPool, "query">,
      "project-1",
      "out",
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(ambiguity).toBeInstanceOf(AmbiguousSitePublishAssetsError);

    const published = await publishPreparedWorkspaceSites(
      { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PgPool,
      {
        taskId: "task-1",
        sessionId: "session-1",
        storage: {} as StorageDriver,
        autoPublishGeneratedSite: async () => {
          throw ambiguity;
        },
      },
      sync({ syncedPaths: ["out/index.html"], confirmedPaths: ["out/index.html"] }),
      {
        teamId: "team-1",
        projectId: "project-1",
        userId: "user-1",
        candidates: [{ path: "out/index.html", sourceFileId: "file-index" }],
      },
    );
    expect(published.autoPublishFailures?.[0]?.ambiguousAssets).toEqual(["/assets/app.css"]);

    const receipt = buildPostProviderWorkspaceReceipt({
      pull: pull({ changedPaths: ["out/index.html"] }),
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "out/index.html", deleted: false }],
      projectFilesStatus: "completed",
      projectFiles: published,
    });

    expect(receipt.projectFiles.updatedPaths).toEqual(["out/index.html"]);
    expect(receipt.publications).toEqual({
      status: "failed",
      artifacts: [],
      failures: [
        { path: "out/index.html", message: expect.stringMatching(/^ambiguous_assets: \["\/assets\/app\.css"\]\n/) },
      ],
    });
    // The step that crashed in production: the receipt is stored and read back unchanged.
    expect(parseWorkspaceSettlementReceipt(JSON.parse(serializeWorkspaceSettlementReceipt(receipt)))).toEqual(receipt);
  });

  test("keeps exact known paths while an incomplete manifest makes overall loss unknown", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        completion: "incomplete",
        failedPaths: [{ root: "project", path: "draft.md", reason: "transfer_failed" as const }],
        skipped: { transfer_failed: 1, enumerate_failed: 1 },
        truncation: {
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
      }),
      projectFiles: sync(),
    });

    expect(receipt.stage).toBe("failed");
    expect(receipt.pull.skipped).toEqual([
      { reason: "enumerate_failed", count: 1, unit: "operations", paths: [] },
      { reason: "transfer_failed", count: 1, paths: ["draft.md"] },
    ]);
    expect(receipt.loss).toEqual({ certainty: "unknown", knownPaths: ["draft.md"] });
  });

  test("a read failure names the lost file instead of reporting an unnameable loss", () => {
    // Regression: the settlement used to relabel every collected path
    // `transfer_failed`, a reason no pull histogram bumps. The join dropped the
    // path, `paths.length !== count` forced `unknown`, and the user was told the
    // generation failed instead of which file was not saved.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 1 },
      }),
      projectFiles: sync(),
    });

    expect(receipt.pull.skipped).toEqual([{ reason: "read_failed", count: 1, paths: ["notes/draft.md"] }]);
    expect(receipt.loss).toEqual({ certainty: "known", knownPaths: ["notes/draft.md"] });
    // Durable truth is unchanged: a lossy save is never `complete`.
    expect(receipt.stage).toBe("failed");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(true);
  });

  test("a failed directory transfer names its path under its own reason", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [{ root: "project", path: "assets", reason: "directory_transfer_failed" as const }],
        skipped: { directory_transfer_failed: 1 },
      }),
      projectFiles: sync(),
    });

    expect(receipt.pull.skipped).toEqual([{ reason: "directory_transfer_failed", count: 1, paths: ["assets"] }]);
    expect(receipt.loss).toEqual({ certainty: "known", knownPaths: ["assets"] });
  });

  test("more lost files than collected paths keeps the loss unknown", () => {
    // A capped or partial sample must never read as a complete list.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 4 },
      }),
      projectFiles: sync(),
    });

    expect(receipt.loss.certainty).toBe("unknown");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a loss it can only count still leaves a usable turn", () => {
    // Transfer and projection both finished over a complete manifest; all that
    // is missing is the ability to name what was lost. Production turned this
    // into `Workspace settlement did not complete` and discarded a paid reply.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 4 },
      }),
      projectFiles: sync(),
    });

    // Durable truth is unchanged; only the conversational verdict differs.
    expect(receipt.stage).toBe("failed");
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(true);
    expect(isLossOnlySettlementFailure(receipt)).toBe(true);
  });

  test("a pull that never completed is not loss-only, however its skips are counted", () => {
    // `completion: incomplete` means the transfer itself did not finish, so
    // nothing was proved about the workspace. This is the boundary the
    // relaxation must never cross.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        completion: "incomplete",
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 4 },
      }),
      projectFiles: sync(),
    });

    expect(receipt.stage).toBe("failed");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a failed project sync is not loss-only, however its skips are counted", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "failed",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "failed",
      pull: pull({
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 4 },
      }),
      projectFiles: null,
    });

    expect(receipt.stage).toBe("failed");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("bridge housekeeping never appears in the user's list of unsaved files", () => {
    // Creating a promised sandbox directory and removing our own stale staged
    // copy are the bridge's own work, not the user's content. Counting them is
    // honest; naming them would send someone hunting for a file they never
    // wrote, so they stay operational and keep the loss unknown.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [
          { root: "project", path: ".studio/refs", reason: "directory_create_failed" as const },
          { root: "project", path: "stale/staged.txt", reason: "removal_failed" as const },
        ],
        skipped: { directory_create_failed: 1, removal_failed: 1 },
      }),
      projectFiles: sync(),
    });

    expect(receipt.pull.skipped).toEqual([
      { reason: "directory_create_failed", count: 1, unit: "operations", paths: [] },
      { reason: "removal_failed", count: 1, unit: "operations", paths: [] },
    ]);
    expect(receipt.loss.knownPaths).toEqual([]);
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("keeps operational counters separate from exact project-path skips", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        completion: "incomplete",
        failedPaths: [{ root: "project", path: "draft.md", reason: "transfer_failed" as const }],
        skipped: { transfer_failed: 3, cleanup_failed: 2, file_count_cap: 5 },
      }),
      projectFiles: sync(),
    });

    expect(receipt.pull.skipped).toEqual([
      { reason: "cleanup_failed", count: 2, unit: "operations", paths: [] },
      { reason: "file_count_cap", count: 5, unit: "operations", paths: [] },
      { reason: "transfer_failed", count: 3, paths: ["draft.md"] },
    ]);
    expect(receipt.loss).toEqual({ certainty: "unknown", knownPaths: ["draft.md"] });
  });

  test("keeps precise manifest and archive diagnostics operational and path-free", () => {
    for (const reason of [
      "manifest_path_disallowed",
      "manifest_malformed",
      "archive_size_mismatch",
      "archive_digest_mismatch",
      "manifest_invalid",
    ]) {
      const receipt = buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: [{ path: "private/customer-draft.md", deleted: false }],
        projectFilesStatus: "completed",
        pull: pull({ completion: "incomplete", skipped: { [reason]: 1 } }),
        projectFiles: sync(),
      });

      expect(receipt.pull.skipped).toEqual([{ reason, count: 1, unit: "operations", paths: [] }]);
      expect(receipt.loss.knownPaths).toEqual([]);
    }
  });

  test("treats byte-identical durable files as non-loss skips", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: false,
      pull: null,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      projectFiles: sync({
        synced: 0,
        syncedPaths: [],
        confirmedPaths: ["index.html"],
        skipped: { unchanged: 1 },
        skippedFiles: [{ path: "index.html", reason: "unchanged" }],
      }),
    });

    expect(receipt.stage).toBe("complete");
    expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
    expect(receipt.projectFiles.skipped).toEqual([{ reason: "unchanged", count: 1, paths: ["index.html"] }]);
  });

  test("treats duplicate durable content as a successful non-loss projection", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: false,
      pull: null,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "copy.txt", deleted: false }],
      projectFilesStatus: "completed",
      projectFiles: sync({
        synced: 0,
        syncedPaths: [],
        confirmedPaths: [],
        skipped: { duplicate_content: 1 },
        skippedFiles: [{ path: "copy.txt", reason: "duplicate_content" }],
      }),
    });

    expect(receipt.stage).toBe("complete");
    expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
    expect(receipt.projectFiles.skipped).toEqual([{ reason: "duplicate_content", count: 1, paths: ["copy.txt"] }]);
  });

  test("records failed-turn publication as intentionally withheld, not completed", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: false,
      pull: null,
      nullPullStatus: "failed",
      syncMode: "failed",
      touchedFiles: [{ path: "draft.txt", deleted: false }],
      projectFilesStatus: "completed",
      projectFiles: sync({
        syncedPaths: ["draft.txt"],
        confirmedPaths: ["draft.txt"],
      }),
    });

    // A failed turn whose writes all saved settles complete; publication stays withheld.
    expect(receipt.stage).toBe("complete");
    expect(receipt.publications).toEqual({ status: "withheld", artifacts: [], failures: [] });
  });

  test("advances a durable pulled receipt only after project projection", async () => {
    const order: string[] = [];
    const result = await executePostProviderSettlement({
      receipt: buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: pull(),
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: [{ path: "index.html", deleted: false }],
        projectFilesStatus: "pending",
        projectFiles: null,
      }),
      persistReceipt: async (receipt) => {
        order.push(`receipt:${receipt.stage}`);
        return receipt;
      },
      settleSuccessful: async () => {
        order.push("project");
        return { workspaceSync: sync() };
      },
    });

    expect(order).toEqual(["project", "receipt:complete"]);
    expect(result).toMatchObject({ durable: true, receipt: { stage: "complete" } });
  });

  test("never treats a null projection result as completed", async () => {
    const result = await executePostProviderSettlement({
      receipt: buildPostProviderWorkspaceReceipt({
        pullRequired: false,
        pull: null,
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: [],
        projectFilesStatus: "pending",
        projectFiles: null,
      }),
      persistReceipt: async (receipt) => receipt,
      settleSuccessful: async () => null,
    });

    expect(result).toMatchObject({
      durable: true,
      receipt: {
        stage: "failed",
        projectFiles: { status: "failed" },
        loss: { certainty: "unknown" },
      },
    });
  });

  test("writes no final receipt when the save lock is lost during project projection", async () => {
    const saveFence = new AbortController();
    const persisted: string[] = [];
    const result = await executePostProviderSettlement({
      receipt: buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: pull(),
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: [{ path: "index.html", deleted: false }],
        projectFilesStatus: "pending",
        projectFiles: null,
      }),
      persistReceipt: async (receipt) => {
        persisted.push(receipt.stage);
        return receipt;
      },
      settleSuccessful: async () => {
        saveFence.abort(new Error("Project save lock lost"));
        saveFence.signal.throwIfAborted();
        return { workspaceSync: sync() };
      },
      saveFence: saveFence.signal,
    });

    // The turn stays owed at its pulled receipt; settlement recovery saves it under the lock.
    expect(persisted).toEqual([]);
    expect(result).toMatchObject({ durable: false, receipt: null, workspaceSync: null });
  });
});

describe("synthetic settlement turn error", () => {
  const knownLoss = () =>
    buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 1 },
      }),
      projectFiles: sync(),
    });

  const unknownLoss = () =>
    buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({
        failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
        skipped: { read_failed: 4 },
      }),
      projectFiles: sync(),
    });

  const quiet = { postTurnError: null, streamError: null, doneError: null, aborted: false, budgetPaused: false };

  test("stays silent when the settlement can name every file it did not save", () => {
    const receipt = knownLoss();
    // The durable record is still an honest failure; only the second, generic
    // message is suppressed, because the settlement notice already names the file.
    expect(receipt.stage).toBe("failed");
    expect(receipt.loss).toEqual({ certainty: "known", knownPaths: ["notes/draft.md"] });
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet })).toBe(false);
  });

  test("stays silent when the settlement can only count what was lost", () => {
    // This receipt pulled and projected everything successfully over a complete
    // manifest; its only defect is a skip group it can count but not name.
    //
    // An earlier revision of this test expected a synthetic error here, on the
    // theory that unenumerated loss deserves a louder signal than named loss.
    // The signal is real, but the synthetic error is not how it is delivered:
    // `settlement_failed` already renders its own notice ("We couldn't confirm
    // this turn finished saving") plus the line below, whether or not a turn
    // error is raised. Adding the error on top does not make that warning
    // louder -- it flips the session to `error` and discards a durable, paid
    // reply whose files were all saved. The known/unknown distinction belongs
    // in the notice text, which already carries it.
    const receipt = unknownLoss();
    expect(receipt.loss.certainty).toBe("unknown");
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet })).toBe(false);
  });

  test("an unenumerated loss still tells the user the list is unknown", () => {
    // The guard above is only safe while the notice keeps saying this. If the
    // public projection ever stops carrying loss certainty, suppressing the
    // turn error would hide the loss entirely.
    const receipt = unknownLoss();
    const projection = buildTurnSettlementPublicReceipt(receipt);
    expect(projection.receipt.loss.certainty).toBe("unknown");
    expect(receipt.stage).toBe("failed");
  });

  test("stays silent for an ordinary complete settlement", () => {
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: "index.html", deleted: false }],
      projectFilesStatus: "completed",
      pull: pull({}),
      projectFiles: sync(),
    });
    expect(receipt.stage).toBe("complete");
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet })).toBe(false);
  });

  test("never adds a second error on top of a real failure", () => {
    const receipt = unknownLoss();
    // A provider or stream failure is the honest thing to report; a generic
    // settlement message would only bury it.
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet, streamError: new Error("stream") })).toBe(false);
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet, doneError: new Error("done") })).toBe(false);
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet, postTurnError: new Error("post") })).toBe(false);
  });

  test("stays silent for a user interruption", () => {
    expect(shouldSynthesizeSettlementTurnError({ receipt: unknownLoss(), ...quiet, aborted: true })).toBe(false);
  });

  test("stays silent for a budget pause, which already tells the person why the turn stopped", () => {
    // A paused turn saves in failed mode, which withholds its deletions; the
    // settlement notice names them. Without the pause this shape keeps its error.
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "failed",
      touchedFiles: [{ path: "old-draft.md", deleted: true }],
      projectFilesStatus: "completed",
      pull: pull({}),
      projectFiles: sync(),
    });
    expect(receipt.stage).toBe("failed");
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet, budgetPaused: true })).toBe(false);
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quiet })).toBe(true);
  });

  test("stays silent when no receipt was persisted at all", () => {
    expect(shouldSynthesizeSettlementTurnError({ receipt: null, ...quiet })).toBe(false);
  });
});

/**
 * A site auto-publish runs after every project file is already durable, so a
 * failed publish must settle the turn `complete` with no loss rather than as
 * `settlement_failed` ("We couldn't confirm this turn finished saving"). The
 * publish failure itself stays on the receipt's `publications` and in the
 * turn's publish notice; it is never counted as a skipped project file.
 */
describe("a failed site auto-publish after the files saved", () => {
  const quietTurn = { postTurnError: null, streamError: null, doneError: null, aborted: false, budgetPaused: false };

  /** The real publisher, with a database that fails its site lookup. */
  async function savedTurnWhosePublishFailed(): Promise<WorkspaceSyncResult> {
    const pool = {
      query: async () => {
        throw new Error("connection terminated");
      },
    } as unknown as PgPool;
    const result = await publishPreparedWorkspaceSites(
      pool,
      { taskId: "task-1", sessionId: "session-1", storage: {} as StorageDriver } as WorkspaceSyncInput,
      sync({ synced: 2, syncedPaths: ["index.html", "style.css"], confirmedPaths: ["index.html", "style.css"] }),
      { teamId: "team-1", projectId: "project-1", userId: "user-1", candidates: [] },
    );
    expect(result.autoPublishFailures).toHaveLength(1);
    return result;
  }

  function receiptFor(projectFiles: WorkspaceSyncResult, pullOverrides: Partial<WorkspaceBridgeResult> = {}) {
    return buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [
        { path: "index.html", deleted: false },
        { path: "style.css", deleted: false },
      ],
      projectFilesStatus: "completed",
      pull: pull({ changedPaths: ["index.html", "style.css"], ...pullOverrides }),
      projectFiles,
    });
  }

  test("settles the saved turn as complete with no loss", async () => {
    const receipt = receiptFor(await savedTurnWhosePublishFailed());

    expect(receipt.stage).toBe("complete");
    expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
    expect(receipt.projectFiles.syncedPaths).toEqual(["index.html", "style.css"]);
    expect(shouldSynthesizeSettlementTurnError({ receipt, ...quietTurn })).toBe(false);
  });

  test("keeps the publish failure on the receipt's publications, never as a skipped file", async () => {
    const receipt = receiptFor(await savedTurnWhosePublishFailed());

    expect(receipt.publications.status).toBe("failed");
    expect(receipt.publications.failures).toEqual([{ path: "index.html", message: "connection terminated" }]);
    expect(receipt.projectFiles.skipped).toEqual([]);
  });

  test("a receipt an earlier worker stored with the old publish-failure counter still reads back", () => {
    // Before this change the publisher counted a failed publish as a skipped
    // file, which stored the turn as `failed` with unknown loss. The parser
    // re-derives stage and loss, so that row must still derive the same way,
    // or every redelivery of it would requeue forever.
    const legacy = receiptFor(
      sync({
        synced: 2,
        syncedPaths: ["index.html", "style.css"],
        confirmedPaths: ["index.html", "style.css"],
        skipped: { site_auto_publish_failed: 1 },
        autoPublishFailures: [{ path: "index.html", message: "connection terminated" }],
      }),
    );

    expect(legacy.stage).toBe("failed");
    expect(parseWorkspaceSettlementReceipt(serializeWorkspaceSettlementReceipt(legacy))).toEqual(legacy);
  });

  test("its stored public projection reads back, so the save does not retry forever", async () => {
    // `saveTurnSettlementReceipt` re-parses the public receipt it just wrote
    // and throws on a mismatch, which sends the turn back to the queue.
    const projected = buildTurnSettlementPublicReceipt(receiptFor(await savedTurnWhosePublishFailed()));

    expect(projected.stage).toBe("complete");
    expect(projected.receipt.publication_failures_count).toBe(1);
    expect(parseTurnSettlementPublicReceipt(JSON.stringify(projected))).toEqual(projected);
  });

  test("never tells the user the save did not finish, and still says the publish failed", async () => {
    // A real lost file makes the settlement notice visible, so the public
    // projection of the publish counter is reachable here.
    const receipt = receiptFor(await savedTurnWhosePublishFailed(), {
      failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
      skipped: { read_failed: 1 },
    });
    const projected = buildTurnSettlementPublicReceipt(receipt).receipt;

    expect(projected.skipped.map((entry) => entry.reason)).toEqual(["unavailable"]);
    expect(projected.publication_failures).toEqual([{ path: "index.html", reason: "publication_failed" }]);
  });

  test("a real lost file still fails the settlement closed beside a failed publish", async () => {
    const receipt = receiptFor(await savedTurnWhosePublishFailed(), {
      failedPaths: [{ root: "project", path: "notes/draft.md", reason: "read_failed" as const }],
      skipped: { read_failed: 1 },
    });

    expect(receipt.stage).toBe("failed");
    expect(receipt.loss).toEqual({ certainty: "known", knownPaths: ["notes/draft.md"] });
  });

  test("an unnamed real transfer failure still fails closed as unknown loss", async () => {
    const receipt = receiptFor(await savedTurnWhosePublishFailed(), { skipped: { transfer_failed: 2 } });

    expect(receipt.stage).toBe("failed");
    expect(receipt.loss.certainty).toBe("unknown");
  });
});
