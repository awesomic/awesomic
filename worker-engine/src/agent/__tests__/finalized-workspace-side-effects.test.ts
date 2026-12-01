import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { buildPostProviderWorkspaceReceipt, executePostProviderSettlement } from "@/queue/post-provider-settlement.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import {
  type FailedTurnWorkspaceWritesDependencies,
  type FinalizedWorkspaceSideEffectsDependencies,
  type FinalizedWorkspaceSideEffectsInput,
  persistFailedTurnWorkspaceWrites,
  persistFinalizedWorkspaceSideEffects,
  runWithUnprojectedTurnWorkspaceMutationCompensation,
  type UnprojectedTurnWorkspaceMutationCompensationDependencies,
} from "../finalized-workspace-side-effects.ts";
import { createTurnTimingMarks } from "../turn-timing.ts";
import type { TurnTouchedFile } from "../turn-touched-files.ts";
import type { WorkspaceSyncResult } from "../workspace-sync.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const CHECKPOINT_ID = "33333333-3333-4333-8333-333333333333";

describe("persistFinalizedWorkspaceSideEffects", () => {
  test("uses one checkpoint id for file metadata and the later checkpoint row", async () => {
    const order: string[] = [];
    let syncedCheckpointId: string | null | undefined;
    let createdCheckpointId: string | undefined;
    const dependencies: FinalizedWorkspaceSideEffectsDependencies = {
      createCheckpointId: () => CHECKPOINT_ID,
      syncWorkspace: async (_pool, input, events) => {
        syncedCheckpointId = input.checkpointId;
        await events.publish("project", { type: "project_file_ready", payload: {} });
        return {
          projectId: "project",
          synced: 1,
          syncedPaths: ["index.html"],
          confirmedPaths: ["index.html"],
          deletedPaths: [],
          deletedFolderPaths: [],
          createdFolderPaths: [],
          skipped: {},
        };
      },
      createCheckpoint: async (_pool, input) => {
        order.push("checkpoint");
        createdCheckpointId = input.id;
        return {
          id: input.id ?? "missing",
          task_id: input.taskId,
          session_id: input.sessionId ?? null,
          parent_checkpoint_id: null,
          cwd_snapshot_path: "/checkpoint",
          preview_path: null,
          triggered_by: input.triggeredBy ?? "user",
          note: input.note ?? null,
          created_at: new Date(0),
        };
      },
    };

    const result = await persistFinalizedWorkspaceSideEffects(
      {} as PgPool,
      fakeProjectEventBus(async () => {
        order.push("project_file_ready");
      }),
      {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: "/workspace",
        touchedFiles: [],
        hasPreferredArtifact: true,
        finalizationOutcome: { status: "completed" },
        timingMarks: createTurnTimingMarks(),
      },
      dependencies,
    );

    expect(result.status).toBe("persisted");
    expect(order).toEqual(["project_file_ready", "checkpoint"]);
    expect(syncedCheckpointId).toBe(CHECKPOINT_ID);
    expect(createdCheckpointId).toBe(CHECKPOINT_ID);
  });

  test("keeps checkpoint and publish side effects when Skill-owned quality still needs work", async () => {
    let syncInput: Record<string, unknown> | undefined;
    let checkpointCreated = false;
    const result = await persistFinalizedWorkspaceSideEffects(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: "/workspace",
        touchedFiles: [
          { path: "index.html", deleted: false },
          { path: "old.html", deleted: true },
        ],
        hasPreferredArtifact: true,
        finalizationOutcome: { status: "needs_work" },
        timingMarks: createTurnTimingMarks(),
      },
      {
        syncWorkspace: async (_pool, input) => {
          syncInput = input as unknown as Record<string, unknown>;
          return {
            projectId: "project",
            synced: 1,
            syncedPaths: ["index.html"],
            confirmedPaths: ["index.html"],
            deletedPaths: [],
            deletedFolderPaths: [],
            createdFolderPaths: [],
            skipped: {},
          };
        },
        createCheckpoint: async (_pool, input) => {
          checkpointCreated = true;
          return {
            id: input.id ?? "missing",
            task_id: input.taskId,
            session_id: input.sessionId ?? null,
            parent_checkpoint_id: null,
            cwd_snapshot_path: "/checkpoint",
            preview_path: null,
            triggered_by: input.triggeredBy ?? "user",
            note: input.note ?? null,
            created_at: new Date(0),
          };
        },
      },
    );

    expect(result).toMatchObject({ status: "persisted", checkpoint: { task_id: TASK_ID } });
    expect(checkpointCreated).toBe(true);
    expect(syncInput).toMatchObject({ autoPublishSites: true });
    expect(syncInput?.touchedFiles).toEqual([
      { path: "index.html", deleted: false },
      { path: "old.html", deleted: true },
    ]);
  });

  test("forwards autoPublishSites:false so a thin turn's files stay untrusted drafts", async () => {
    let syncInput: Record<string, unknown> | undefined;
    await persistFinalizedWorkspaceSideEffects(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: "/workspace",
        touchedFiles: [{ path: "index.html", deleted: false }],
        hasPreferredArtifact: false,
        finalizationOutcome: { status: "completed" },
        timingMarks: createTurnTimingMarks(),
        autoPublishSites: false,
      },
      {
        syncWorkspace: async (_pool, input) => {
          syncInput = input as unknown as Record<string, unknown>;
          return {
            projectId: "project",
            synced: 1,
            syncedPaths: ["index.html"],
            confirmedPaths: ["index.html"],
            deletedPaths: [],
            deletedFolderPaths: [],
            createdFolderPaths: [],
            skipped: {},
          };
        },
      },
    );
    expect(syncInput).toMatchObject({ autoPublishSites: false });
  });

  test("main.ts keeps shared auto-publish behavior after engine snapshots are removed", async () => {
    const source = await readFile(join(import.meta.dir, "..", "..", "main.ts"), "utf-8");
    expect(source).not.toContain("payload.engine");
    expect(source.split("autoPublishSites: true").length - 1).toBe(2);
  });
});

describe("persistFailedTurnWorkspaceWrites", () => {
  test("persists only written files without a checkpoint or automatic site publication", async () => {
    let syncInput: Record<string, unknown> | undefined;
    const dependencies: FailedTurnWorkspaceWritesDependencies = {
      syncWorkspace: async (_pool, input) => {
        syncInput = input as unknown as Record<string, unknown>;
        return {
          projectId: "project",
          synced: 1,
          syncedPaths: ["index.html"],
          confirmedPaths: ["index.html"],
          deletedPaths: [],
          deletedFolderPaths: [],
          createdFolderPaths: [],
          skipped: {},
        };
      },
    };

    const result = await persistFailedTurnWorkspaceWrites(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: "/workspace",
        touchedFiles: [
          { path: "index.html", deleted: false },
          { path: "remove-me.html", deleted: true },
          { path: "empty-folder", deleted: false, kind: "directory" },
        ],
        timingMarks: createTurnTimingMarks(),
      },
      dependencies,
    );

    expect(result?.syncedPaths).toEqual(["index.html"]);
    expect(syncInput).toMatchObject({
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: "/workspace",
      sourceKind: "agent_write",
      allowEmpty: true,
      autoPublishSites: false,
      touchedFiles: [{ path: "index.html", deleted: false }],
    });
    expect(syncInput).not.toHaveProperty("checkpointId");
  });

  test("does nothing when the failed turn made no file writes", async () => {
    let syncCalls = 0;
    const result = await persistFailedTurnWorkspaceWrites(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: "/workspace",
        touchedFiles: [
          { path: "remove-me.html", deleted: true },
          { path: "empty-folder", deleted: false, kind: "directory" },
        ],
        timingMarks: createTurnTimingMarks(),
      },
      {
        syncWorkspace: async () => {
          syncCalls++;
          throw new Error("sync must not run");
        },
      },
    );

    // An empty completed sync, not null: null means "the save did not happen".
    expect(result).toMatchObject({ synced: 0, syncedPaths: [], confirmedPaths: [], deletedPaths: [] });
    expect(syncCalls).toBe(0);
  });

  test("a stopped turn that wrote no files settles complete, so no 'couldn't confirm' notice", async () => {
    const touchedFiles: TurnTouchedFile[] = [];
    const settleFailed = () =>
      persistFailedTurnWorkspaceWrites(
        {} as PgPool,
        fakeProjectEventBus(async () => {}),
        {
          taskId: TASK_ID,
          sessionId: SESSION_ID,
          cwdPath: "/workspace",
          touchedFiles,
          timingMarks: createTurnTimingMarks(),
        },
      );
    const result = await executePostProviderSettlement({
      receipt: buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: {
          completion: "completed",
          count: 0,
          bytes: 0,
          deleted: 0,
          changedPaths: [],
          deletedPaths: [],
          skipped: {},
          failedPaths: [],
        } satisfies WorkspaceBridgeResult,
        nullPullStatus: "pending",
        syncMode: "failed",
        touchedFiles,
        projectFilesStatus: "pending",
        projectFiles: null,
      }),
      persistReceipt: async (receipt) => receipt,
      settleFailed,
    });
    expect(result.durable).toBe(true);
    expect(result.receipt?.stage).toBe("complete");
    expect(result.receipt?.loss.certainty).toBe("none");
  });

  test("stays limited to provider failure and failed-mode settlement recovery", async () => {
    // Widening compensation for a post-turn failure must not widen a terminal
    // provider error, where the touched set records a turn that never finished
    // deciding. Two things keep the blast radius contained: this function still
    // filters (above), and onFailedTurnWorkspaceWrites still calls this one.
    const source = await readFile(join(import.meta.dir, "..", "..", "main.ts"), "utf-8");
    const handlerIndex = source.indexOf("async onFailedTurnWorkspaceWrites(");
    expect(handlerIndex).toBeGreaterThan(-1);
    const handler = source.slice(handlerIndex, source.indexOf("\n    },", handlerIndex));
    expect(handler).toContain("await persistFailedTurnWorkspaceWrites(");
    expect(handler).not.toContain("persistUnfinalizedTurnWorkspaceMutations");
    const recoveryIndex = source.indexOf("async onSettlementRecoveryWorkspace(");
    expect(recoveryIndex).toBeGreaterThan(-1);
    const recoveryHandler = source.slice(recoveryIndex, source.indexOf("\n    },", recoveryIndex));
    expect(recoveryHandler).toContain('if (mode === "failed")');
    expect(recoveryHandler).toContain("return persistFailedTurnWorkspaceWrites(");
    // Exactly these two named boundaries may use the conservative safe-write
    // policy. Successful settlement recovery must keep its full manifest path.
    expect(source.split("persistFailedTurnWorkspaceWrites(").length - 1).toBe(2);
  });
});

describe("runWithUnprojectedTurnWorkspaceMutationCompensation", () => {
  test("projects the turn's writes and rethrows when finalization throws before the projection", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];
    const finalizationError = new Error("Preferred artifact target is missing: images/logo.png");

    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput([{ path: "index.html", deleted: false }]),
      async () => {
        throw finalizationError;
      },
      recordingSyncWorkspace(syncInputs),
    );

    await expect(run).rejects.toBe(finalizationError);
    expect(syncInputs).toHaveLength(1);
    expect(syncInputs[0]).toMatchObject({
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: "/workspace",
      sourceKind: "agent_write",
      allowEmpty: true,
      autoPublishSites: false,
      touchedFiles: [{ path: "index.html", deleted: false }],
    });
    expect(syncInputs[0]).not.toHaveProperty("checkpointId");
  });

  test("compensation carries deletions and directories, not just writes", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];
    const touchedFiles: TurnTouchedFile[] = [
      { path: "index.html", deleted: false },
      { path: "images/logo.png", deleted: true },
      { path: "images", deleted: false, kind: "directory" },
      { path: "drafts", deleted: true, kind: "directory" },
    ];

    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput(touchedFiles),
      async () => {
        throw new Error("finalization exploded");
      },
      recordingSyncWorkspace(syncInputs),
    );

    await expect(run).rejects.toThrow("finalization exploded");
    expect(syncInputs).toHaveLength(1);
    // The whole touched set, unfiltered: prepareWorkspaceSync derives
    // deletedTouchedPaths, createdTouchedDirectoryPaths and
    // deletedTouchedDirectoryPaths from these exact entries, so dropping any of
    // them here is what silently disables a projection case downstream.
    expect(syncInputs[0]?.touchedFiles).toEqual(touchedFiles);
    expect(syncInputs[0]).toMatchObject({ autoPublishSites: false });
    expect(syncInputs[0]).not.toHaveProperty("checkpointId");
  });

  test("skips compensation entirely when the failing turn touched nothing", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];
    let publishCalls = 0;

    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {
        publishCalls++;
      }),
      compensationInput([]),
      async () => {
        throw new Error("finalization exploded");
      },
      recordingSyncWorkspace(syncInputs),
    );

    await expect(run).rejects.toThrow("finalization exploded");
    expect(syncInputs).toHaveLength(0);
    expect(publishCalls).toBe(0);
  });

  test("a delete-only turn still compensates — the incident case", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];

    // A Production task: the agent removed files with a shell rm and wrote
    // nothing, so a writes-only compensation had no work to do and the deletions
    // evaporated while the agent reported them as done.
    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput([{ path: "images/logo.png", deleted: true }]),
      async () => {
        throw new Error("finalization exploded");
      },
      recordingSyncWorkspace(syncInputs),
    );

    await expect(run).rejects.toThrow("finalization exploded");
    expect(syncInputs).toHaveLength(1);
    expect(syncInputs[0]?.touchedFiles).toEqual([{ path: "images/logo.png", deleted: true }]);
  });

  test("compensates an early return that never reached the projection", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];

    const result = await runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput([{ path: "index.html", deleted: false }]),
      async () => ({ returnedEarly: true }),
      recordingSyncWorkspace(syncInputs),
    );

    expect(result).toEqual({ returnedEarly: true });
    expect(syncInputs).toHaveLength(1);
    expect(syncInputs[0]?.touchedFiles).toEqual([{ path: "index.html", deleted: false }]);
  });

  test("does not re-sync when the projection already started and then threw", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];

    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput([{ path: "index.html", deleted: false }]),
      async (markWorkspaceProjectionAttempted) => {
        markWorkspaceProjectionAttempted();
        throw new Error("checkpoint write failed");
      },
      recordingSyncWorkspace(syncInputs),
    );

    await expect(run).rejects.toThrow("checkpoint write failed");
    expect(syncInputs).toHaveLength(0);
  });

  test("still compensates a turn that neither projected nor deferred", async () => {
    const syncInputs: Array<Record<string, unknown>> = [];

    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput([{ path: "slides/slide-01/index.html", deleted: true }]),
      async () => {
        throw new Error("Preferred artifact target is missing: images/logo.svg");
      },
      recordingSyncWorkspace(syncInputs),
    );

    await expect(run).rejects.toThrow("Preferred artifact target is missing");
    expect(syncInputs).toHaveLength(1);
  });

  test("keeps the finalization error when the compensating sync fails too", async () => {
    const finalizationError = new Error("Preferred download has no valid download route: deck.html");

    const run = runWithUnprojectedTurnWorkspaceMutationCompensation(
      {} as PgPool,
      fakeProjectEventBus(async () => {}),
      compensationInput([{ path: "index.html", deleted: false }]),
      async () => {
        throw finalizationError;
      },
      {
        syncWorkspace: async () => {
          throw new Error("compensating sync failed");
        },
      },
    );

    await expect(run).rejects.toBe(finalizationError);
  });

  test("every finalized outcome that reaches the projection syncs exactly once", async () => {
    const outcomes: Array<{
      label: string;
      finalizationOutcome: FinalizedWorkspaceSideEffectsInput["finalizationOutcome"];
      touchedFiles: readonly TurnTouchedFile[];
      expectedSyncCalls: number;
    }> = [
      {
        label: "completed",
        finalizationOutcome: { status: "completed" },
        touchedFiles: [{ path: "index.html", deleted: false }],
        expectedSyncCalls: 1,
      },
    ];

    for (const outcome of outcomes) {
      const syncInputs: Array<Record<string, unknown>> = [];
      const dependencies = recordingSyncWorkspace(syncInputs);
      await runWithUnprojectedTurnWorkspaceMutationCompensation(
        {} as PgPool,
        fakeProjectEventBus(async () => {}),
        compensationInput(outcome.touchedFiles),
        async (markWorkspaceProjectionAttempted) => {
          markWorkspaceProjectionAttempted();
          return persistFinalizedWorkspaceSideEffects(
            {} as PgPool,
            fakeProjectEventBus(async () => {}),
            {
              taskId: TASK_ID,
              sessionId: SESSION_ID,
              cwdPath: "/workspace",
              touchedFiles: outcome.touchedFiles,
              hasPreferredArtifact: true,
              finalizationOutcome: outcome.finalizationOutcome,
              timingMarks: createTurnTimingMarks(),
            },
            { ...dependencies, createCheckpointId: () => CHECKPOINT_ID, createCheckpoint: fakeCheckpoint },
          );
        },
        dependencies,
      );

      expect({ label: outcome.label, calls: syncInputs.length }).toEqual({
        label: outcome.label,
        calls: outcome.expectedSyncCalls,
      });
    }
  });

  test("main.ts marks the projection immediately before the finalized side effects", async () => {
    const source = await readFile(join(import.meta.dir, "..", "..", "main.ts"), "utf-8");
    const wrapperIndex = source.indexOf("runWithUnprojectedTurnWorkspaceMutationCompensation(\n");
    const markIndex = source.indexOf("markWorkspaceProjectionAttempted();");
    const sideEffectsIndex = source.indexOf("await persistFinalizedWorkspaceSideEffects(");

    expect(wrapperIndex).toBeGreaterThan(-1);
    expect(markIndex).toBeGreaterThan(wrapperIndex);
    expect(sideEffectsIndex).toBeGreaterThan(markIndex);
    // A second projection call site would need its own mark to stay exactly-once.
    expect(source.split("persistFinalizedWorkspaceSideEffects(").length - 1).toBe(1);
  });
});

function compensationInput(touchedFiles: readonly TurnTouchedFile[]) {
  return {
    taskId: TASK_ID,
    sessionId: SESSION_ID,
    cwdPath: "/workspace",
    touchedFiles,
    timingMarks: createTurnTimingMarks(),
  };
}

function recordingSyncWorkspace(
  syncInputs: Array<Record<string, unknown>>,
): UnprojectedTurnWorkspaceMutationCompensationDependencies {
  return {
    syncWorkspace: async (_pool, input) => {
      syncInputs.push(input as unknown as Record<string, unknown>);
      return {
        projectId: "project",
        synced: 1,
        syncedPaths: ["index.html"],
        confirmedPaths: ["index.html"],
        deletedPaths: [],
        deletedFolderPaths: [],
        createdFolderPaths: [],
        skipped: {},
      } satisfies WorkspaceSyncResult;
    },
  };
}

const fakeCheckpoint: NonNullable<FinalizedWorkspaceSideEffectsDependencies["createCheckpoint"]> = async (
  _pool,
  input,
) => ({
  id: input.id ?? CHECKPOINT_ID,
  task_id: input.taskId,
  session_id: input.sessionId ?? null,
  parent_checkpoint_id: null,
  cwd_snapshot_path: "/checkpoint",
  preview_path: null,
  triggered_by: input.triggeredBy ?? "user",
  note: input.note ?? null,
  created_at: new Date(0),
});

function fakeProjectEventBus(publish: ProjectEventBus["publish"]): ProjectEventBus {
  return {
    publish,
    async subscribe() {},
    async unsubscribe() {},
    async shutdown() {},
  };
}
