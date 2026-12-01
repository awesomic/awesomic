import { describe, expect, test } from "bun:test";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { ProjectVmMoveRefreshError } from "@/sandbox/project-vm-errors.ts";
import {
  createProjectRuntimeMove,
  isWorkspaceSyncDurableForRuntimeMove,
  PROJECT_RUNTIME_MOVE_REFUSALS,
} from "../project-runtime-move.ts";

const PROJECT = "11111111-2222-4333-8444-555555555555";

function harness(
  from: "vercel" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER,
  options: {
    active?: boolean;
    bytes?: number;
    bytesAfterRetire?: number;
    refresh?: Partial<{
      status: "not_bootstrapped" | "refreshed";
      complete: boolean;
      trashSkipped: boolean;
      conflicts: string[];
      skippedPaths: string[];
    }>;
    retireVercelError?: boolean;
    projectLost?: boolean;
    lifecycleLost?: boolean;
    targetWriteError?: boolean;
    targetWriteFailures?: number;
    projectLockUnavailable?: boolean;
    lifecycleLockUnavailable?: boolean;
    loseProjectDuringVercelRetire?: boolean;
    loseLifecycleDuringVercelRetire?: boolean;
    loseProjectDuringPersist?: boolean;
    finalVercelRefreshError?: boolean;
    noCloudRunnerServer?: boolean;
    cloudRunnerAlreadyDeleted?: boolean;
    cloudRunnerServers?: Array<{
      id: string;
      status: string;
      final_pull?: string | null;
      runner_url?: string | null;
      never_provisioned_empty?: boolean;
    }>;
    retainAuthorityAfterRetire?: boolean;
    retireDeleting?: boolean;
    neverProvisionedCloudRunner?: boolean;
    staleInTransaction?: boolean;
    activeInTransaction?: boolean;
    configured?: boolean;
    ensureOutcome?: string;
    ensureProvider?: typeof RUNTIME_PROVIDER_CLOUD_RUNNER | "digitalocean";
    liveRunnerProviders?: Array<typeof RUNTIME_PROVIDER_CLOUD_RUNNER | "digitalocean">;
    retireGuard?: "active_session" | "pending_settlement" | "dev_server_stop" | "dev_server_operation" | "final_pull";
  } = {},
) {
  const calls: string[] = [];
  const sqls: string[] = [];
  const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  const runtimeServers = options.cloudRunnerServers
    ? options.cloudRunnerServers.map((server) => ({
        final_pull: null,
        runner_url: "https://runner.test",
        never_provisioned_empty: false,
        ...server,
      }))
    : options.noCloudRunnerServer
      ? []
      : [
          {
            id: "server-1",
            status: options.cloudRunnerAlreadyDeleted ? "deleted" : "active",
            final_pull: null,
            never_provisioned_empty: false,
          },
        ];
  let targetWriteFailures = options.targetWriteFailures ?? (options.targetWriteError ? Number.POSITIVE_INFINITY : 0);
  const query = async (sql: string, params: readonly unknown[] = []) => {
    sqls.push(sql);
    queries.push({ sql, params });
    if (sql.includes("SELECT target FROM project_runtime_target")) return { rows: [{ target: from }], rowCount: 1 };
    if (sql.includes("COUNT(pf.id)")) {
      return {
        rows: [
          {
            exists: true,
            name: "Design project",
            status: "active",
            active: options.active ?? false,
            file_count: "3",
            total_bytes: String(
              calls.includes("retire-vercel")
                ? (options.bytesAfterRetire ?? options.bytes ?? 100)
                : (options.bytes ?? 100),
            ),
            stale_count: "2",
            live_runner_providers: options.liveRunnerProviders ?? [],
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("SELECT name, status FROM projects")) {
      return {
        rows: [{ name: options.staleInTransaction ? "Renamed during move" : "Design project", status: "active" }],
        rowCount: 1,
      };
    }
    if (sql.includes("SELECT 1 FROM agent_sessions s JOIN tasks t")) {
      return { rows: options.activeInTransaction ? [{}] : [], rowCount: options.activeInTransaction ? 1 : 0 };
    }
    if (sql.includes("FROM runtime_servers")) {
      const rows = /SELECT 1 FROM runtime_servers\s/.test(sql)
        ? runtimeServers.filter((server) => server.status !== "deleted").slice(0, 1)
        : runtimeServers;
      return { rows, rowCount: rows.length };
    }
    const summary = sql.trim().split(/\s+/).slice(0, 4).join(" ");
    calls.push(summary);
    if (targetWriteFailures > 0 && sql.includes("INSERT INTO project_runtime_target")) {
      targetWriteFailures -= 1;
      throw new Error("write failed");
    }
    return { rows: [], rowCount: 0 };
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => calls.push("release-client") }),
  };
  const deps = {
    pool,
    withProjectTurnLock: async (_projectId: string, work: (fence: { isLost(): boolean }) => Promise<unknown>) => {
      calls.push("project-lock");
      if (options.projectLockUnavailable) return null;
      return work({
        isLost: () =>
          Boolean(options.projectLost) ||
          (Boolean(options.loseProjectDuringVercelRetire) && calls.includes("retire-vercel")) ||
          (Boolean(options.loseProjectDuringPersist) && calls.includes("persist-start")),
      });
    },
    withVercelComputer: async (_projectId: string, work: (computer: unknown) => Promise<unknown>) => {
      calls.push("vercel-lock");
      if (options.lifecycleLockUnavailable) return null;
      return work({
        retire: async (projectLockLost: () => boolean) => {
          calls.push("retire-vercel");
          if (projectLockLost()) throw new Error("project lock lost");
          if (options.finalVercelRefreshError) throw new ProjectVmMoveRefreshError(new Error("refresh failed"));
          calls.push("refresh");
          if (options.retireVercelError) throw new Error("delete failed");
          return {
            status: options.refresh?.status ?? "refreshed",
            complete: options.refresh?.complete ?? true,
            trashSkipped: options.refresh?.trashSkipped ?? false,
            writtenPaths: [],
            trashedPaths: [],
            stalePaths: ["old.txt"],
            tooLargePaths: ["large.bin"],
            notOnDrivePaths: [],
            conflictPaths: options.refresh?.conflicts ?? [],
            skippedPaths: options.refresh?.skippedPaths ?? [],
            unreadablePaths: [],
            ignoreWarnings: [],
            ignoreUsable: true,
          };
        },
        isLost: () =>
          options.lifecycleLost || (options.loseLifecycleDuringVercelRetire && calls.includes("retire-vercel")),
      });
    },
    ensureCloudRunner: async () => {
      calls.push(`ensure-${RUNTIME_PROVIDER_CLOUD_RUNNER}`);
      return {
        outcome: options.ensureOutcome ?? "ready",
        attachment: { server: { provider: options.ensureProvider ?? RUNTIME_PROVIDER_CLOUD_RUNNER } },
      };
    },
    isCloudRunnerConfigured: () => options.configured ?? true,
    retireCloudRunner: async (
      id: string,
      after: (input: { serverId: string; projectId: string }) => Promise<boolean>,
      assertHeld: () => void,
    ) => {
      calls.push("retire-start");
      calls.push(`retire:${id}`);
      assertHeld();
      const server = runtimeServers.find((candidate) => candidate.id === id);
      if (!server || server.status === "deleted") return { outcome: "already_deleted", serverId: id };
      if (options.retireGuard) {
        return { outcome: "kept", serverId: id, guard: options.retireGuard, pendingAgeMs: 0 };
      }
      if (options.retireDeleting) return { outcome: "deleting", serverId: id };
      if (options.neverProvisionedCloudRunner && server.status === "provision_failed") {
        server.never_provisioned_empty = true;
        server.status = "deleted";
        return { outcome: "deleted", serverId: id };
      }
      if (!(await after({ serverId: id, projectId: PROJECT }))) {
        return { outcome: "kept", serverId: id, guard: "final_pull", pendingAgeMs: 0 };
      }
      calls.push(`delete-${RUNTIME_PROVIDER_CLOUD_RUNNER}`);
      if (!options.retainAuthorityAfterRetire) {
        server.final_pull = "pulled";
        server.status = "deleted";
      }
      return { outcome: "deleted", serverId: id };
    },
    persistPulledWorkspace: async (_serverId: string, _projectId: string, assertHeld: () => void) => {
      calls.push("persist-start");
      assertHeld();
      calls.push("persist-files");
      return true;
    },
  };
  return { move: createProjectRuntimeMove(deps as never), calls, sqls, queries };
}

describe("project runtime move", () => {
  test("keeps the operator refusal contract closed", () => {
    expect(PROJECT_RUNTIME_MOVE_REFUSALS).toEqual([
      "already_on_target",
      "active_session",
      "files_too_large",
      "project_turn_lock",
      "vercel_lifecycle_lock",
      "drive_refresh",
      "stale_preview",
      "runner_attached",
      `${RUNTIME_PROVIDER_CLOUD_RUNNER}_not_configured`,
      `${RUNTIME_PROVIDER_CLOUD_RUNNER}_unavailable`,
      `${RUNTIME_PROVIDER_CLOUD_RUNNER}_removal_pending`,
      "active_session_guard",
      "pending_settlement",
      "dev_server_stop",
      "dev_server_operation",
      "final_pull",
    ]);
  });

  test("accepts already-durable paths but refuses oversized or unpersisted final-pull paths", () => {
    expect(
      isWorkspaceSyncDurableForRuntimeMove(
        {
          projectId: PROJECT,
          skippedFiles: [{ path: "same.txt", reason: "unchanged" }],
          unownedDeletionPaths: [],
          skippedNeverProjectedUploadPaths: [],
        },
        PROJECT,
      ),
    ).toBe(true);
    expect(
      isWorkspaceSyncDurableForRuntimeMove(
        {
          projectId: PROJECT,
          skippedFiles: [{ path: "large.bin", reason: "oversized" }],
          unownedDeletionPaths: [],
          skippedNeverProjectedUploadPaths: [],
        },
        PROJECT,
      ),
    ).toBe(false);
    for (const reason of ["attachment_reserved", "duplicate_content"]) {
      expect(
        isWorkspaceSyncDurableForRuntimeMove(
          {
            projectId: PROJECT,
            skippedFiles: [{ path: "canonical.txt", reason }],
            unownedDeletionPaths: [],
            skippedNeverProjectedUploadPaths: [],
          },
          PROJECT,
        ),
      ).toBe(false);
    }
    expect(
      isWorkspaceSyncDurableForRuntimeMove(
        {
          projectId: PROJECT,
          skippedFiles: [],
          unownedDeletionPaths: ["deleted.txt"],
          skippedNeverProjectedUploadPaths: [],
        },
        PROJECT,
      ),
    ).toBe(false);
  });

  test("preview uses stored stale metadata and refuses active work", async () => {
    const { move } = harness("vercel", { active: true });
    const preview = await move.preview(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(preview.staleFileCount).toBe(2);
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["active_session"]);
  });

  test("preview uses the shared busy statuses including compacting", async () => {
    const { move, queries } = harness("vercel");
    await move.preview(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER);
    const factsQuery = queries.find((entry) => entry.sql.includes("COUNT(pf.id)"));
    expect(factsQuery?.params[1]).toContain("compacting");
  });

  test("preview lists each blocker exactly once in stable order", async () => {
    const { move } = harness("vercel", { active: true, bytes: 16 * 1024 * 1024 * 1024 + 1 });
    const preview = await move.preview(PROJECT, "vercel");
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual([
      "already_on_target",
      "active_session",
      "files_too_large",
    ]);
  });

  test(`an unconfigured ${CLOUD_RUNNER_NAME} lane leaves a Vercel project on Vercel`, async () => {
    const { move, calls } = harness("vercel", { configured: false });
    const preview = await move.preview(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(preview.blockers).toEqual([
      {
        code: `${RUNTIME_PROVIDER_CLOUD_RUNNER}_not_configured`,
        message: `${CLOUD_RUNNER_NAME} is not available here, so the project stays on Vercel.`,
      },
    ]);
    await expect(move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, preview.expected)).rejects.toThrow(
      "stays on Vercel",
    );
    expect(calls).not.toContain("retire-vercel");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("a DigitalOcean-attached project is refused before preview or execution can change its target", async () => {
    const { move, calls } = harness("vercel", { liveRunnerProviders: ["digitalocean"] });
    const preview = await move.preview(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(preview.blockers).toEqual([
      {
        code: "runner_attached",
        message: "Disconnect or cancel the project's existing runner setup before changing computers.",
      },
    ]);

    await expect(move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, preview.expected)).rejects.toThrow(
      "runner setup",
    );
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("a file the mirror skipped as a case-only twin counts as one that stayed on the old computer", async () => {
    const { move } = harness("vercel", { refresh: { skippedPaths: ["readme.md"] } });
    const result = await move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, {
      name: "Design project",
      status: "active",
    });
    expect(result.filesStayedOnOldComputer).toBe(3);
  });

  test(`Vercel to ${CLOUD_RUNNER_NAME} refreshes, atomically changes authority and resets sessions, then deletes and ensures`, async () => {
    const { move, calls, sqls } = harness("vercel");
    const result = await move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, {
      name: "Design project",
      status: "active",
    });
    expect(result.filesStayedOnOldComputer).toBe(2);
    expect(calls.indexOf("refresh")).toBeLessThan(
      calls.findIndex((call) => call.startsWith("UPDATE project_drive_state")),
    );
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
    expect(calls.some((call) => call.startsWith("UPDATE agent_sessions"))).toBe(true);
    const reset = sqls.find((sql) => sql.includes("UPDATE agent_sessions"));
    expect(reset).toContain("provider_session_id = NULL");
    expect(reset).toContain("provider_options ->> $2::text = 'thin'");
    expect(reset).toContain("- $2::text - $3::text");
    expect(calls.indexOf("retire-vercel")).toBeLessThan(
      calls.findIndex((call) => call.startsWith("INSERT INTO project_runtime_target")),
    );
    expect(calls.indexOf("retire-vercel")).toBeLessThan(calls.indexOf(`ensure-${RUNTIME_PROVIDER_CLOUD_RUNNER}`));
  });

  test(`a foreign attachment returned after ${CLOUD_RUNNER_NAME} setup is unavailable`, async () => {
    const { move } = harness("vercel", { ensureProvider: "digitalocean" });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("could not be prepared");
  });

  test(`${CLOUD_RUNNER_NAME} to Vercel persists the final pull before deletion and only then changes target`, async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER);
    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    const targetWrite = calls.findIndex((call) => call.startsWith("INSERT INTO project_runtime_target"));
    expect(calls.indexOf("persist-files")).toBeLessThan(calls.indexOf(`delete-${RUNTIME_PROVIDER_CLOUD_RUNNER}`));
    expect(calls.indexOf(`delete-${RUNTIME_PROVIDER_CLOUD_RUNNER}`)).toBeLessThan(targetWrite);
  });

  test("loss after Files persistence starts stops its mutation and target commit", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { loseProjectDuringPersist: true });
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "project write is in progress",
    );
    expect(calls).toContain("persist-start");
    expect(calls).not.toContain("persist-files");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("refuses incomplete and conflicting refreshes before retirement", async () => {
    for (const refresh of [
      { complete: false },
      { conflicts: ["index.html"] },
      { status: "not_bootstrapped" as const },
    ]) {
      const { move, calls } = harness("vercel", { refresh });
      await expect(
        move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
      ).rejects.toThrow("Files could not catch up");
      expect(calls).toContain("retire-vercel");
      expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
    }
  });

  test("a Vercel retirement failure leaves target unchanged", async () => {
    const { move, calls } = harness("vercel", { retireVercelError: true });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("delete failed");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("lost project and lifecycle leases refuse before destructive work", async () => {
    const project = harness("vercel", { projectLost: true });
    await expect(
      project.move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("project write is in progress");
    expect(project.calls).not.toContain("retire-vercel");

    const lifecycle = harness("vercel", { lifecycleLost: true });
    await expect(
      lifecycle.move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("Vercel computer is busy");
    expect(lifecycle.calls).not.toContain("retire-vercel");
  });

  test("loss during Vercel retirement refuses before target mutation", async () => {
    for (const options of [{ loseProjectDuringVercelRetire: true }, { loseLifecycleDuringVercelRetire: true }]) {
      const { move, calls } = harness("vercel", options);
      await expect(
        move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
      ).rejects.toThrow();
      expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
    }
  });

  test("a final Vercel refresh failure after retirement starts leaves authority unchanged", async () => {
    const { move, calls } = harness("vercel", { finalVercelRefreshError: true });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("Files could not catch up");
    expect(calls).toContain("retire-vercel");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test(`move-back succeeds when ${CLOUD_RUNNER_NAME} has no server history`, async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { noCloudRunnerServer: true });
    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls).not.toContain("retire-start");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
  });

  test("move-back projects the newest idle-deleted runner's proven final pull", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [{ id: "idle-deleted", status: "deleted", final_pull: "pulled" }],
    });
    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls).not.toContain("retire-start");
    expect(calls.filter((call) => call === "persist-files")).toHaveLength(1);
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
  });

  test("a newer unmarked runner that served turns blocks an older final-pull marker", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        { id: "newer-unmarked", status: "deleted", runner_url: "https://runner.test" },
        { id: "older-pulled", status: "deleted", final_pull: "pulled" },
      ],
    });

    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "latest files could not be saved",
    );
    expect(calls).not.toContain("persist-files");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("a newer proven-empty runner permits the older final-pull marker", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        { id: "newer-empty", status: "deleted", final_pull: "empty" },
        { id: "older-pulled", status: "deleted", final_pull: "pulled" },
      ],
    });

    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls.filter((call) => call === "persist-files")).toHaveLength(1);
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
  });

  test("a newer unmarked runner with no heartbeat blocks an older final-pull marker", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        { id: "newer-create-failure", status: "deleted", runner_url: null },
        { id: "older-pulled", status: "deleted", final_pull: "pulled" },
      ],
    });

    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "latest files could not be saved",
    );
    expect(calls).not.toContain("persist-files");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("a newer never-provisioned runner permits the older final-pull marker", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        {
          id: "newer-create-failure",
          status: "deleted",
          runner_url: null,
          never_provisioned_empty: true,
        },
        { id: "older-pulled", status: "deleted", final_pull: "pulled" },
      ],
    });

    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls.filter((call) => call === "persist-files")).toHaveLength(1);
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
  });

  test("move-back still refuses a deleted row with no final-pull or empty proof", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { cloudRunnerAlreadyDeleted: true });
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "latest files could not be saved",
    );
    expect(calls).not.toContain("persist-files");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("a pulled and deleted runner remains moveable after the first target transaction fails", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { targetWriteFailures: 1 });
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "write failed",
    );
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).resolves.toMatchObject({
      to: "vercel",
    });
    expect(calls.filter((call) => call === "retire-start")).toHaveLength(1);
    expect(calls.filter((call) => call === "persist-files")).toHaveLength(2);
  });

  test(`move-back accepts a positively never-provisioned ${CLOUD_RUNNER_NAME} setup failure without persistence`, async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [{ id: "failed-empty", status: "provision_failed" }],
      neverProvisionedCloudRunner: true,
    });
    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls).toContain("retire:failed-empty");
    expect(calls).not.toContain("persist-start");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
  });

  test("a live proven-empty setup failure does not delay an older final-pull projection", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        { id: "newer-failed", status: "provision_failed" },
        { id: "older-pulled", status: "deleted", final_pull: "pulled" },
      ],
      neverProvisionedCloudRunner: true,
    });

    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls).toContain("retire:newer-failed");
    expect(calls.filter((call) => call === "persist-files")).toHaveLength(1);
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(true);
  });

  test("a never-provisioned empty proof survives target transaction failure and retry", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [{ id: "failed-empty", status: "provision_failed" }],
      neverProvisionedCloudRunner: true,
      targetWriteFailures: 1,
    });
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "write failed",
    );
    const persistenceAttemptsAfterFailure = calls.filter((call) => call === "persist-start").length;
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).resolves.toMatchObject({
      to: "vercel",
    });
    expect(calls.filter((call) => call === "persist-start")).toHaveLength(persistenceAttemptsAfterFailure);
  });

  test(`a newer deleted row cannot hide an older attached ${CLOUD_RUNNER_NAME} server`, async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        { id: "new-deleted", status: "deleted" },
        { id: "old-attached", status: "active" },
      ],
    });
    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls).not.toContain("retire:new-deleted");
    expect(calls).toContain("retire:old-attached");
  });

  test(`move-back retires every non-deleted ${CLOUD_RUNNER_NAME} authority before committing`, async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, {
      cloudRunnerServers: [
        { id: "new-failed", status: "provision_failed" },
        { id: "old-attached", status: "active" },
      ],
    });
    await move.execute(PROJECT, "vercel", { name: "Design project", status: "active" });
    expect(calls.filter((call) => call === "retire-start")).toHaveLength(2);
    expect(calls).toContain("retire:new-failed");
    expect(calls).toContain("retire:old-attached");
    const targetWrite = calls.findIndex((call) => call.startsWith("INSERT INTO project_runtime_target"));
    expect(calls.lastIndexOf(`delete-${RUNTIME_PROVIDER_CLOUD_RUNNER}`)).toBeLessThan(targetWrite);
  });

  test(`move-back refuses target commit while any ${CLOUD_RUNNER_NAME} authority still exists`, async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { retainAuthorityAfterRetire: true });
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "old computer is still being removed",
    );
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("move-back reports a deleting runner in plain words", async () => {
    const { move, calls } = harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { retireDeleting: true });
    await expect(move.execute(PROJECT, "vercel", { name: "Design project", status: "active" })).rejects.toThrow(
      "old computer is still being removed",
    );
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("a post-retire size increase reports the size refusal", async () => {
    const { move } = harness("vercel", { bytesAfterRetire: 16 * 1024 * 1024 * 1024 + 1 });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("over 16 GB");
  });

  test("transaction failure rolls back target and session reset together", async () => {
    const { move, calls } = harness("vercel", { targetWriteError: true });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("write failed");
    expect(calls.some((call) => call.startsWith("ROLLBACK"))).toBe(true);
    expect(calls).not.toContain(`ensure-${RUNTIME_PROVIDER_CLOUD_RUNNER}`);
  });

  test("the target transaction locks and refuses expected state that changed after retirement", async () => {
    const { move, calls, sqls } = harness("vercel", { staleInTransaction: true });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("changed after the confirmation");
    expect(sqls.some((sql) => sql.includes("FOR UPDATE"))).toBe(true);
    expect(calls.some((call) => call.startsWith("ROLLBACK"))).toBe(true);
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("the target transaction refuses a session admitted after the outside check", async () => {
    const { move, calls } = harness("vercel", { activeInTransaction: true });
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Design project", status: "active" }),
    ).rejects.toThrow("running or queued");
    expect(calls).toContain("retire-vercel");
    expect(calls.some((call) => call.startsWith("INSERT INTO project_runtime_target"))).toBe(false);
  });

  test("stale expected project state refuses before retirement", async () => {
    const { move, calls } = harness("vercel");
    await expect(
      move.execute(PROJECT, RUNTIME_PROVIDER_CLOUD_RUNNER, { name: "Old name", status: "active" }),
    ).rejects.toThrow("changed after the confirmation");
    expect(calls).not.toContain("retire-vercel");
  });

  test("each remaining closed refusal is reachable", async () => {
    const expected = { name: "Design project", status: "active" as const };
    const cases: Array<{
      move: ReturnType<typeof harness>["move"];
      target: "vercel" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER;
      message: string;
    }> = [
      { move: harness("vercel").move, target: "vercel", message: "already uses" },
      {
        move: harness("vercel", { active: true }).move,
        target: RUNTIME_PROVIDER_CLOUD_RUNNER,
        message: "running or queued",
      },
      {
        move: harness("vercel", { bytes: 16 * 1024 * 1024 * 1024 + 1 }).move,
        target: RUNTIME_PROVIDER_CLOUD_RUNNER,
        message: "over 16 GB",
      },
      {
        move: harness("vercel", { projectLockUnavailable: true }).move,
        target: RUNTIME_PROVIDER_CLOUD_RUNNER,
        message: "project write is in progress",
      },
      {
        move: harness("vercel", { lifecycleLockUnavailable: true }).move,
        target: RUNTIME_PROVIDER_CLOUD_RUNNER,
        message: "Vercel computer is busy",
      },
      {
        move: harness("vercel", { ensureOutcome: "transient" }).move,
        target: RUNTIME_PROVIDER_CLOUD_RUNNER,
        message: "could not be prepared",
      },
      ...(
        ["active_session", "pending_settlement", "dev_server_stop", "dev_server_operation", "final_pull"] as const
      ).map((retireGuard) => ({
        move: harness(RUNTIME_PROVIDER_CLOUD_RUNNER, { retireGuard }).move,
        target: "vercel" as const,
        message:
          retireGuard === "active_session"
            ? "became active"
            : retireGuard === "pending_settlement"
              ? "still saving"
              : retireGuard === "dev_server_stop"
                ? "could not be stopped"
                : retireGuard === "dev_server_operation"
                  ? "still in progress"
                  : "latest files could not be saved",
      })),
    ];
    for (const entry of cases) {
      await expect(entry.move.execute(PROJECT, entry.target, expected)).rejects.toThrow(entry.message);
    }
  });
});
