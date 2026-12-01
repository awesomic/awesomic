import { afterEach, describe, expect, test } from "bun:test";
import type { AutoPublishStudioSiteArgs } from "@/api/lib/site-auto-publish.ts";
import type { PgPool } from "@/db/pool.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import type { FilesMirrorRefreshResult } from "@/queue/turn-workspace-export.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import type { WorkspaceSyncAutoPublishContext, WorkspaceSyncInput, WorkspaceSyncResult } from "../workspace-sync.ts";
import { publishPreparedWorkspaceSites } from "../workspace-sync-publish.ts";

const context: WorkspaceSyncAutoPublishContext = {
  teamId: "team-1",
  projectId: "project-1",
  userId: "user-1",
  candidates: [],
};

function poolWithFreeSite(publishRoot: string | null): PgPool {
  return {
    query: async (sql: string) => {
      if (sql.includes("site_domains")) return { rows: [{ id: "site-1" }], rowCount: 1 };
      if (sql.includes("SELECT publish_root")) return { rows: [{ publish_root: publishRoot }], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
}

function syncResult(syncedPaths: string[], deletedPaths: string[] = []): WorkspaceSyncResult {
  return {
    projectId: "project-1",
    synced: syncedPaths.length,
    syncedPaths,
    confirmedPaths: syncedPaths,
    deletedPaths,
    deletedFolderPaths: [],
    createdFolderPaths: [],
    skipped: {},
  } as unknown as WorkspaceSyncResult;
}

function syncInput(overrides: Partial<WorkspaceSyncInput>): WorkspaceSyncInput {
  return {
    taskId: "task-1",
    sessionId: "session-1",
    cwdPath: "/workspace",
    sourceKind: "agent_write",
    storage: {} as StorageDriver,
    autoPublishSites: true,
    autoPublishGeneratedSite: async () => {
      throw new Error("a folder site must not publish through a page candidate");
    },
    ...overrides,
  };
}

describe("a successful turn republishes a folder site it changed", () => {
  test("a changed page that is not the homepage republishes the folder once", async () => {
    const published: AutoPublishStudioSiteArgs[] = [];

    const result = await publishPreparedWorkspaceSites(
      poolWithFreeSite("out"),
      syncInput({
        autoPublishFolderSite: async (args) => {
          published.push(args);
          return { status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" };
        },
      }),
      syncResult(["out/about.html", "src/about.tsx"]),
      context,
    );

    expect(published.map(({ siteId, projectId, userId }) => ({ siteId, projectId, userId }))).toEqual([
      { siteId: "site-1", projectId: "project-1", userId: "user-1" },
    ]);
    expect(result.autoPublishResults).toEqual([
      { path: "out", status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" },
    ]);
  });

  test("a file deleted from the folder republishes it too", async () => {
    let publishes = 0;

    await publishPreparedWorkspaceSites(
      poolWithFreeSite("out"),
      syncInput({
        autoPublishFolderSite: async () => {
          publishes++;
          return { status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" };
        },
      }),
      syncResult([], ["out/old-page.html"]),
      context,
    );

    expect(publishes).toBe(1);
  });

  test("a change outside the folder does not republish it", async () => {
    let publishes = 0;

    const result = await publishPreparedWorkspaceSites(
      poolWithFreeSite("out"),
      syncInput({
        autoPublishFolderSite: async () => {
          publishes++;
          return { status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" };
        },
      }),
      syncResult(["src/about.tsx", "output/notes.md"]),
      context,
    );

    expect(publishes).toBe(0);
    expect(result.autoPublishResults).toBeUndefined();
  });

  test("a failed republish is reported, so the turn can tell the user", async () => {
    const result = await publishPreparedWorkspaceSites(
      poolWithFreeSite("out"),
      syncInput({
        autoPublishFolderSite: async () => {
          throw new Error("storage unavailable");
        },
      }),
      syncResult(["out/about.html"]),
      context,
    );

    expect(result.autoPublishFailures).toEqual([{ path: "out", message: "storage unavailable" }]);
    // A publish runs after the files are durable: it is a failed publish, never a skipped file.
    expect(result.skipped).toEqual({});
  });

  test("a failed site lookup is reported as a failed publish, not thrown at the turn", async () => {
    const pool = {
      query: async () => {
        throw new Error("connection terminated");
      },
    } as unknown as PgPool;

    const result = await publishPreparedWorkspaceSites(pool, syncInput({}), syncResult(["out/about.html"]), context);

    expect(result.autoPublishFailures).toEqual([{ path: "out/about.html", message: "connection terminated" }]);
    // A publish runs after the files are durable: it is a failed publish, never a skipped file.
    expect(result.skipped).toEqual({});
  });

  test("a site without a publish folder keeps publishing from its changed page", async () => {
    const sources: string[] = [];

    await publishPreparedWorkspaceSites(
      poolWithFreeSite(null),
      syncInput({
        autoPublishFolderSite: async () => {
          throw new Error("a page site must not publish as a folder");
        },
        autoPublishGeneratedSite: async (args) => {
          sources.push(args.sourceFileId);
          return { status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" };
        },
      }),
      syncResult(["index.html"]),
      { ...context, candidates: [{ path: "index.html", sourceFileId: "file-1" }] },
    );

    expect(sources).toEqual(["file-1"]);
  });
});

describe("a turn end on the project Drive republishes a folder site only when Files holds the whole folder", () => {
  afterEach(() => configureDriveWriteThrough(null));

  function onDrive(left: Partial<Pick<FilesMirrorRefreshResult, "skippedPaths" | "complete">>) {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    const refreshed: string[][] = [];
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async ({ paths }) => {
        refreshed.push([...paths]);
        return {
          status: "refreshed",
          complete: left.complete ?? true,
          trashSkipped: false,
          writtenPaths: [],
          trashedPaths: [],
          stalePaths: [],
          tooLargePaths: [],
          notOnDrivePaths: [],
          conflictPaths: [],
          skippedPaths: left.skippedPaths ?? [],
          unreadablePaths: [],
          ignoreWarnings: [],
          ignoreUsable: true,
        };
      },
      proxyOrigin: "https://worker.somic.test",
    });
    return { refreshed };
  }

  test("a whole folder republishes", async () => {
    const { refreshed } = onDrive({});
    let published = 0;

    const result = await publishPreparedWorkspaceSites(
      poolWithFreeSite("out"),
      syncInput({
        autoPublishFolderSite: async () => {
          published++;
          return { status: "published", publishId: "publish-1" } as never;
        },
      }),
      syncResult(["out/assets/app.js"]),
      context,
    );

    expect(refreshed).toEqual([["out"]]);
    expect(published).toBe(1);
    expect(result.autoPublishFailures ?? []).toEqual([]);
  });

  test("a folder Files could not take whole keeps the live site and reports the files left behind", async () => {
    onDrive({ skippedPaths: ["out/assets/App.js"] });
    let published = 0;

    const result = await publishPreparedWorkspaceSites(
      poolWithFreeSite("out"),
      syncInput({
        autoPublishFolderSite: async () => {
          published++;
          return { status: "published", publishId: "publish-1" } as never;
        },
      }),
      syncResult(["out/assets/App.js"]),
      context,
    );

    expect(published).toBe(0);
    expect(result.autoPublishFailures).toEqual([
      { path: "out", message: "Files could not take all of out from the project computer: out/assets/App.js" },
    ]);
  });
});
