import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addedIgnoreEntriesMessage } from "@/agent/project-ignore-add.ts";
import {
  createTurnTouchedFileTracker,
  workspaceMutationPathFromToolUse,
  workspaceWriteShasFromToolResult,
} from "@/agent/turn-touched-files.ts";
import { matchesWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { ARTIFACT_MANIFEST_FILE } from "@/agent/workspace-platform-files.ts";
import { buildWorkspaceSavedOverByOthersNotice } from "@/agent/workspace-pull-truncation-notice.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { vercelChatUserForSession } from "@/sandbox/backends/vercel-chat-principal.ts";
import { DRIVE_BOOTSTRAP_PENDING_MESSAGE, DriveBootstrapPendingError } from "@/sandbox/drive-mirror-bootstrap.ts";
import { PROJECT_DRIVE_LEASE_REASONS, type ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import type { ProjectDriveRuntime } from "@/sandbox/project-drive-runtime.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  buildDriveCopyPendingNote,
  driveTurnEndNotice,
  findDriveOverwrites,
  findDriveShellChanges,
  prepareDriveTurnSettlement,
  readDriveOverwrites,
  settleDriveTurnFromMirror,
  settleProjectDriveTurn,
  settleProjectDriveTurnFromMirror,
  startProjectDriveTurn,
} from "../turn-project-drive.ts";
import { type FilesMirrorRow, refreshFilesMirror } from "../turn-workspace-export.ts";
import { memoryStore } from "./memory-files-mirror-store.ts";

const PROJECT = "88888888-8888-4888-8888-888888888888";
const publisher = { taskId: "99999999-9999-4999-8999-999999999999", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
const log = createLogger("turn-project-drive-test");
const enc = (text: string) => new TextEncoder().encode(text);

const NO_OVERWRITES = {
  overwrittenUnsavedPaths: [],
  overwrittenDeletedPaths: [],
  savedOverByOthersPaths: [],
  deletedByOthersPaths: [],
};

const row = (path: string, versionId: string, checksum: string): FilesMirrorRow => ({
  fileId: `id-${path}`,
  path,
  versionId,
  sizeBytes: 1,
  checksum,
  seen: null,
  stale: false,
});

async function harness() {
  const fake = createFakeProjectDriveAccess({ driveId: "drive_a" });
  await fake.access.writeBootstrappedDriveId(PROJECT, "drive_a");
  const files = memoryStore();
  const prepared: boolean[] = [];
  const state = {
    prepareError: null as Error | null,
    refreshError: null as Error | null,
    incomplete: false,
    refreshed: [] as string[][],
    published: [] as string[][],
    markedIncomplete: [] as string[],
    backgroundRefreshes: [] as string[],
    projectRefreshes: 0,
  };
  const runtime = {
    openTurnLease: async (projectId: string, woke: boolean) => ({
      ...(await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn })),
      woke,
    }),
    prepareTurn: async (lease: { woke: boolean }) => {
      if (state.prepareError) throw state.prepareError;
      prepared.push(lease.woke);
    },
    listLiveRows: (projectId: string, paths?: readonly string[]) =>
      files.store.listLiveRows(projectId, paths ? { kind: "paths", paths } : { kind: "project" }),
    listVersionChecksums: (projectId: string, fileIds: readonly string[]) =>
      files.store.listVersionChecksums(projectId, fileIds),
    refreshProject: async () => {
      state.projectRefreshes += 1;
      return {
        status: "refreshed",
        writtenPaths: [],
        trashedPaths: [],
        unreadablePaths: [],
        ignoreWarnings: [],
        ignoreUsable: true,
        tooLargePaths: [],
        stalePaths: [],
      };
    },
    refreshPaths: async (_lease: unknown, paths: readonly string[]) => {
      if (state.refreshError) throw state.refreshError;
      state.refreshed.push([...paths]);
      return {
        status: "refreshed",
        complete: !state.incomplete,
        writtenPaths: paths.filter((path) => !path.startsWith("old")),
        trashedPaths: paths.filter((path) => path.startsWith("old")),
        unreadablePaths: [],
        ignoreWarnings: [],
        ignoreUsable: true,
        tooLargePaths: [],
        stalePaths: [],
      };
    },
    publishTurnSites: async (sync: { syncedPaths: string[] }) => {
      state.published.push([...sync.syncedPaths]);
      return sync;
    },
    markFilesMirrorIncomplete: async (projectId: string) => {
      state.markedIncomplete.push(projectId);
    },
    refreshProjectInBackground: (projectId: string) => {
      state.backgroundRefreshes.push(projectId);
    },
  } as unknown as ProjectDriveRuntime;
  return { fake, files, prepared, state, runtime };
}

describe("findDriveOverwrites", () => {
  test("names a deleted file another writer changed, but not a saved-over Files version (it stays in Files history)", () => {
    const result = findDriveOverwrites({
      touched: [
        { path: "a.html", deleted: false },
        { path: "mine.html", deleted: false },
        { path: "untouched-elsewhere.html", deleted: false },
        { path: "new-elsewhere.html", deleted: false },
        { path: "gone.html", deleted: true },
        { path: "dir", deleted: false, kind: "directory" },
      ],
      startVersions: new Map([
        ["a.html", "v1"],
        ["mine.html", "v1"],
        ["untouched-elsewhere.html", "v1"],
        ["gone.html", "v1"],
      ]),
      startChecksums: new Map(),
      rowsNow: [
        // A teammate's Files edit: version moved, Drive now has this chat's later bytes.
        row("a.html", "v2", "teammate"),
        // Someone else's refresh mirrored this chat's own bytes: same as the Drive, not a conflict.
        row("mine.html", "v2", "this-chat"),
        row("untouched-elsewhere.html", "v1", "x"),
        row("new-elsewhere.html", "v9", "teammate"),
        row("gone.html", "v2", "teammate"),
      ],
      driveNow: new Map([
        ["a.html", "this-chat"],
        ["mine.html", "this-chat"],
        ["untouched-elsewhere.html", "y"],
        ["new-elsewhere.html", "this-chat"],
      ]),
      filesVersionShas: new Map(),
    });
    expect(result).toEqual({
      ...NO_OVERWRITES,
      overwrittenDeletedPaths: ["gone.html"],
    });
  });

  test("a teammate's upload that never reached the Drive is not something this chat saved over", () => {
    const result = findDriveOverwrites({
      // This chat created report.txt; a teammate's same-named upload landed in Files only, owed to the Drive.
      touched: [
        { path: "report.txt", deleted: false, writtenSha256: ["agent"] },
        { path: "notes.md", deleted: false, writtenSha256: ["agent"] },
      ],
      startVersions: new Map([["notes.md", "v1"]]),
      startChecksums: new Map(),
      rowsNow: [
        { ...row("report.txt", "v1", "upload"), notOnDrive: true },
        // An owed re-save with history: the Drive edit replaced a Files version, which Files keeps.
        { ...row("notes.md", "v2", "files-edit"), notOnDrive: true },
      ],
      driveNow: new Map([
        ["report.txt", "agent"],
        ["notes.md", "agent"],
      ]),
      filesVersionShas: new Map([
        ["report.txt", new Set(["upload"])],
        ["notes.md", new Set(["first", "files-edit"])],
      ]),
    });
    // The mirror moves the upload to a free name, so it keeps its bytes; notes.md's version is in Files history.
    expect(result).toEqual(NO_OVERWRITES);
  });

  test("tells the overwritten chat when the Drive no longer holds its last whole-file write", () => {
    const result = findDriveOverwrites({
      touched: [
        { path: "lost.html", deleted: false, writtenSha256: ["mine-1"] },
        { path: "kept.html", deleted: false, writtenSha256: ["mine-1", "mine-2"] },
        // An edit's bytes are unknown: never claimed as saved over.
        { path: "edited.html", deleted: false, writtenSha256: ["mine-1", null] },
      ],
      startVersions: new Map([
        ["lost.html", "v1"],
        ["kept.html", "v1"],
        ["edited.html", "v1"],
      ]),
      startChecksums: new Map(),
      rowsNow: [row("lost.html", "v1", "x"), row("kept.html", "v1", "x"), row("edited.html", "v1", "x")],
      driveNow: new Map([
        ["lost.html", "teammate"],
        ["kept.html", "mine-2"],
        ["edited.html", "after-edit"],
      ]),
      filesVersionShas: new Map(),
    });
    expect(result).toEqual({ ...NO_OVERWRITES, savedOverByOthersPaths: ["lost.html"] });
  });

  test("tells the chat whose change another chat deleted afterwards, and keeps the delete", () => {
    const result = findDriveOverwrites({
      // The Drive listing marks both paths deleted for this chat.
      touched: [
        { path: "gone.html", deleted: true, writtenSha256: ["mine-1"] },
        // This chat's own `rm`: its Files row stays live until this chat settles.
        { path: "mine.html", deleted: true, writtenSha256: ["mine-1"] },
      ],
      startVersions: new Map([
        ["gone.html", "v1"],
        ["mine.html", "v1"],
      ]),
      startChecksums: new Map(),
      // Another chat's turn end trashed gone.html's row before this chat settled.
      rowsNow: [row("mine.html", "v1", "x")],
      driveNow: new Map(),
      filesVersionShas: new Map(),
    });
    expect(result).toEqual({ ...NO_OVERWRITES, deletedByOthersPaths: ["gone.html"] });
    expect(driveTurnEndNotice(result, null)).toBe(
      "`gone.html` was deleted by another chat or a Files edit after this chat changed it. Its last saved copy is in Trash in Files for 30 days.",
    );
  });

  test("the overwritten chat hears it in plain words", () => {
    expect(buildWorkspaceSavedOverByOthersNotice([])).toBeNull();
    expect(buildWorkspaceSavedOverByOthersNotice(["x.html"])).toBe(
      "Another chat or a Files edit saved over `x.html` after this chat changed it, so this chat's change is no longer in the file.",
    );
    expect(buildWorkspaceSavedOverByOthersNotice(["a", "b"])).toBe(
      "Another chat or a Files edit saved over `a`, `b` after this chat changed them, so this chat's changes are no longer in those files.",
    );
  });

  test("a Files version holding bytes this chat wrote earlier in the turn is not someone else's change", () => {
    const result = findDriveOverwrites({
      // This chat wrote v-a, a teammate's refresh mirrored it, then this chat wrote v-b.
      touched: [{ path: "a.html", deleted: false, writtenSha256: ["sha-a", "sha-b"] }],
      startVersions: new Map(),
      startChecksums: new Map(),
      rowsNow: [row("a.html", "v2", "sha-a")],
      driveNow: new Map([["a.html", "sha-b"]]),
      filesVersionShas: new Map(),
    });
    expect(result).toEqual(NO_OVERWRITES);
  });
});

describe("overwrite notices on a shared project VM (the V4 real-local sequences)", () => {
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  /** A chat's touched manifest built from raw Cursor tool events, the way the turn loop records it. */
  function cursorEdits(edits: ReadonlyArray<{ path: string; before: string; after: string }>) {
    const tracker = createTurnTouchedFileTracker("/vercel/sandbox/artifacts/projects/p");
    for (const edit of edits) {
      const path = workspaceMutationPathFromToolUse("editToolCall", {
        path: `/vercel/sandbox/artifacts/projects/p/${edit.path}`,
        streamContent: "<h1>fragment",
      });
      const bytes = workspaceWriteShasFromToolResult({
        success: { afterFullFileContent: edit.after, beforeFullFileContent: edit.before },
      });
      if (path) {
        tracker.observe({
          path,
          deleted: false,
          writtenSha256: [bytes.writtenSha256],
          replacedSha256: [bytes.replacedSha256],
        });
      }
    }
    return tracker.snapshot();
  }
  const start = "<h1>Northwind Coffee — Fresh Roasts</h1>\n";
  const fromC = "<h1>Northwind Coffee — Roasted Today</h1>\n";
  const fromA = "<h1>Order Ahead at Northwind</h1>\n";
  const startVersions = new Map([["a.html", "v0"]]);
  const startChecksums = new Map([["a.html", sha(start)]]);

  test("the chat that saves over a teammate's Files version is not told: Files history keeps it", () => {
    // C saved first (mirrored as v1); A's edit then replaced C's bytes; B's read-only turn
    // refreshed a.html and mirrored A's bytes as v2 before A's turn ended.
    const a = findDriveOverwrites({
      touched: cursorEdits([{ path: "a.html", before: fromC, after: fromA }]),
      startVersions,
      startChecksums,
      rowsNow: [row("a.html", "v2", sha(fromA))],
      driveNow: new Map([["a.html", sha(fromA)]]),
      filesVersionShas: new Map([["a.html", new Set([sha(start), sha(fromC), sha(fromA)])]]),
    });
    expect(a).toEqual(NO_OVERWRITES);
  });

  test("the chat that saves over a sibling's Drive write that never reached Files is not promised a history", () => {
    // RL4 2a: X wrote a.html on the Drive mid-turn (not mirrored yet); Y's edit then replaced X's bytes.
    const y = findDriveOverwrites({
      touched: cursorEdits([{ path: "a.html", before: fromC, after: fromA }]),
      startVersions,
      startChecksums,
      rowsNow: [row("a.html", "v0", sha(start))],
      driveNow: new Map([["a.html", sha(fromA)]]),
      filesVersionShas: new Map([["a.html", new Set([sha(start)])]]),
    });
    expect(y).toEqual({ ...NO_OVERWRITES, overwrittenUnsavedPaths: ["a.html"] });
    expect(driveTurnEndNotice(y, null)).toBe(
      "This chat saved over `a.html` while another chat was changing it, so the other chat's version was replaced.",
    );
  });

  test("the chat whose save was replaced during its turn is told", () => {
    const c = findDriveOverwrites({
      touched: cursorEdits([{ path: "a.html", before: start, after: fromC }]),
      startVersions,
      startChecksums,
      rowsNow: [row("a.html", "v0", sha(start))],
      driveNow: new Map([["a.html", sha(fromA)]]),
      filesVersionShas: new Map(),
    });
    expect(c).toEqual({ ...NO_OVERWRITES, savedOverByOthersPaths: ["a.html"] });
  });

  test("a Files save over a Cursor partial edit tells the chat; repeating its own edits does not", () => {
    const filesSave = "<h1>Files save</h1>\n";
    const touched = cursorEdits([
      { path: "a.html", before: start, after: "<h1>Order Ahead</h1>\n" },
      { path: "b.html", before: "<footer>8-17</footer>", after: "<footer>8-18</footer>" },
      { path: "b.html", before: "<footer>8-18</footer>", after: "<footer>8-20</footer>" },
    ]);
    const result = findDriveOverwrites({
      touched,
      startVersions: new Map([
        ["a.html", "v0"],
        ["b.html", "b0"],
      ]),
      startChecksums: new Map([
        ["a.html", sha(start)],
        ["b.html", sha("<footer>8-17</footer>")],
      ]),
      rowsNow: [row("a.html", "vF", sha(filesSave)), row("b.html", "b0", sha("<footer>8-17</footer>"))],
      driveNow: new Map([
        ["a.html", sha(filesSave)],
        ["b.html", sha("<footer>8-20</footer>")],
      ]),
      filesVersionShas: new Map(),
    });
    expect(result).toEqual({ ...NO_OVERWRITES, savedOverByOthersPaths: ["a.html"] });
  });

  test("a read-only chat and a chat alone on the file hear nothing", () => {
    expect(
      findDriveOverwrites({
        touched: [],
        startVersions,
        startChecksums,
        rowsNow: [row("a.html", "v1", sha(fromC))],
        driveNow: new Map([["a.html", sha(fromA)]]),
        filesVersionShas: new Map(),
      }),
    ).toEqual(NO_OVERWRITES);
    expect(
      findDriveOverwrites({
        touched: cursorEdits([{ path: "a.html", before: start, after: fromC }]),
        startVersions,
        startChecksums,
        rowsNow: [row("a.html", "v0", sha(start))],
        driveNow: new Map([["a.html", sha(fromC)]]),
        filesVersionShas: new Map(),
      }),
    ).toEqual(NO_OVERWRITES);
  });
});

describe("a turn on the project Drive", () => {
  test("starts after the bootstrap gate, never writes the project's config, and records the starting versions", async () => {
    const { fake, files, prepared, runtime } = await harness();
    files.put("index.html", enc("<h1>v1</h1>"));
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: true, publisher });
    expect(prepared).toEqual([true]);
    expect(fake.fileBytes(PROJECT, "somic.runtime.json")).toBeNull();
    expect([...turn.startVersions.keys()]).toEqual(["index.html"]);
  });

  test("carries the project's ignore rules, so the turn end skips what Files never mirrors", async () => {
    const { fake, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile(
      "somic.runtime.json",
      enc(JSON.stringify({ ignore: ["node_modules/", ".awesomic/oss-tmp/"] })),
    );
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    expect(matchesWorkspaceIgnoreRules("node_modules", turn.ignore, true)).toBe(true);
    expect(matchesWorkspaceIgnoreRules(".awesomic/oss-tmp", turn.ignore, true)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("src", turn.ignore, true)).toBe(false);
  });

  test("an ignore setting that cannot be read still starts the turn, and its entries are not skipped", async () => {
    const { fake, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("somic.runtime.json", enc("{ not json"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    // Files mirrors those paths too, so the turn end shares them as before.
    expect(matchesWorkspaceIgnoreRules("node_modules", turn.ignore, true)).toBe(false);
  });

  test("past the gate, the starting versions and the git check run at once", async () => {
    const { fake, runtime } = await harness();
    let gitProbeStarted: () => void = () => {};
    const gitProbe = new Promise<void>((resolve) => {
      gitProbeStarted = resolve;
    });
    fake.state.runAsApp = async (command) => {
      if (command.args[2] === "somic-git-probe") gitProbeStarted();
      return { exitCode: 0, stdout: "yes\n", stderr: "" };
    };
    const listLiveRows = runtime.listLiveRows;
    // The row listing finishes only once the git check has started: sequential setup never gets there.
    runtime.listLiveRows = async (...args: Parameters<typeof listLiveRows>) => {
      const started = await Promise.race([gitProbe.then(() => true), Bun.sleep(500).then(() => false)]);
      if (!started) throw new Error("the git check waited for the row listing");
      return listLiveRows(...args);
    };
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: true, publisher });
    expect(turn.gitRepository).toBe(true);
  });

  test("a file still being copied onto the Drive is named to the agent, not met as a bare 'No such file'", async () => {
    const { fake, files, runtime } = await harness();
    files.put("webflow/site-export-1.zip", enc("zip"));
    files.put("webflow/site-export-2.zip", enc("zip"));
    files.put("index.html", enc("<h1>v1</h1>"));
    const listLiveRows = runtime.listLiveRows;
    // Both zips are owed to the Drive; the second one has landed since (it is on the Drive now).
    runtime.listLiveRows = async (...args: Parameters<typeof listLiveRows>) =>
      (await listLiveRows(...args)).map((row) => ({ ...row, notOnDrive: row.path.endsWith(".zip") }));
    const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    await lease.writeFile("webflow/site-export-2.zip", enc("zip"));
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    expect(turn.owedPaths).toEqual(["webflow/site-export-1.zip"]);
    const note = buildDriveCopyPendingNote(turn.owedPaths);
    expect(note).toContain("still being copied onto this computer");
    expect(note).toContain("- webflow/site-export-1.zip");
    expect(note).not.toContain("site-export-2.zip");
    expect(buildDriveCopyPendingNote([])).toBe("");
    const many = buildDriveCopyPendingNote(Array.from({ length: 25 }, (_, i) => `f${i}.zip`));
    expect(many.split("\n")).toHaveLength(22);
    expect(many).toContain("- and 5 more");
  });

  test("a bootstrap that is still running fails the turn with the plain copy", async () => {
    const { state, runtime } = await harness();
    state.prepareError = new DriveBootstrapPendingError();
    await expect(startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher })).rejects.toThrow(
      DRIVE_BOOTSTRAP_PENDING_MESSAGE,
    );
  });

  test("only a replaced change that is no Files version is named", async () => {
    const { files, runtime } = await harness();
    files.put("a.html", enc("start"));
    files.put("b.html", enc("start"));
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    // A sibling chat changed both on the Drive; only b.html's change was mirrored to Files.
    files.put("b.html", enc("sibling"));
    await turn.lease.writeFile("a.html", enc("mine"));
    await turn.lease.writeFile("b.html", enc("mine"));
    const edit = (path: string) => ({
      path,
      deleted: false,
      writtenSha256: [hex("mine")],
      replacedSha256: [hex("sibling")],
    });
    expect(await readDriveOverwrites(runtime, turn, [edit("a.html"), edit("b.html")])).toEqual({
      ...NO_OVERWRITES,
      overwrittenUnsavedPaths: ["a.html"],
    });
  });

  test("a teammate's Files edit that this chat then saved over is not named: Files history keeps it", async () => {
    const { files, runtime } = await harness();
    files.put("a.html", enc("start"));
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    files.put("a.html", enc("teammate edit"));
    await turn.lease.writeFile("a.html", enc("this chat's later save"));
    expect(await readDriveOverwrites(runtime, turn, [{ path: "a.html", deleted: false }])).toEqual(NO_OVERWRITES);
  });

  test("a chat that saved over a teammate's Files edit with a shell command is not named either", async () => {
    const { files, runtime } = await harness();
    files.put("a.html", enc("start"));
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    files.put("a.html", enc("teammate edit"));
    // `sed -i` / `cp`: no tool reports the path, only the Drive listing finds it.
    await turn.lease.writeFile("a.html", enc("this chat's shell save"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    expect(await readDriveOverwrites(runtime, turn, [])).toEqual(NO_OVERWRITES);
    expect(prepared.touchedFiles.map((file) => file.path)).toContain("a.html");
    expect(await readDriveOverwrites(runtime, turn, prepared.touchedFiles)).toEqual(NO_OVERWRITES);
  });

  test("the turn-end settlement never asks the user about an incomplete mirror and never fails the turn", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const touched = [{ path: "a.html", deleted: false }];
    const settle = () => settleProjectDriveTurn(runtime, turn, { touchedFiles: touched, autoPublish: true, log });
    expect((await settle()).mirrorNotice).toBe(null);
    // A capped refresh Studio could not shrink: the Files-page banner says so, the chat stays quiet.
    state.incomplete = true;
    expect((await settle()).mirrorNotice).toBe(null);
    state.refreshError = new Error("vm gone");
    const failed = await settle();
    expect(failed.mirrorNotice).toBe(null);
    expect(failed.sync).toMatchObject({ projectId: PROJECT, synced: 0, syncedPaths: [] });
    // Files is marked behind, so the Files page says so until a whole-project refresh catches it up.
    expect(state.markedIncomplete).toEqual([PROJECT]);
  });

  test("the settlement mirrors only the touched paths and auto-publishes only a successful turn", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const touchedFiles = [
      { path: "src/a.ts", deleted: false },
      { path: "old.txt", deleted: true },
      { path: "src/a.ts", deleted: false },
    ];
    const done = await settleProjectDriveTurn(runtime, turn, { touchedFiles, autoPublish: true, log });
    expect(done.sync).toMatchObject({ synced: 1, syncedPaths: ["src/a.ts"], deletedPaths: ["old.txt"] });
    await settleProjectDriveTurn(runtime, turn, { touchedFiles, autoPublish: false, log });
    await settleProjectDriveTurn(runtime, turn, { touchedFiles: [], autoPublish: true, log });
    expect(state.refreshed).toEqual([
      ["src/a.ts", "old.txt"],
      ["src/a.ts", "old.txt"],
    ]);
    expect(state.published).toEqual([["src/a.ts"]]);
  });

  test("the worker's turn end adds the shell edits to the touched set and settles both outcomes from the mirror", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("dist/app.js", enc("built by npm run build"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [{ path: "index.html", deleted: false }],
      log,
    });
    expect(prepared.touchedFiles.map((file) => file.path)).toEqual(["dist/app.js", "index.html"]);
    expect(prepared.mirrorNotice()).toBeNull();
    state.incomplete = true;
    expect(await prepared.settleSuccessful()).toMatchObject({ workspaceSync: { synced: 2 } });
    expect(prepared.mirrorNotice()).toBeNull();
    expect((await prepared.settleFailed()).synced).toBe(2);
    // Only the successful outcome auto-publishes.
    expect(state.published).toHaveLength(1);
  });

  test("a successful Drive turn puts its generated video's file card on the ordering chat, from what Files mirrored", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "drive-video-card-"));
    try {
      const { runtime } = await harness();
      const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
      // The imagegen MCP wrote the video onto the Drive; this host folder never holds a copy.
      await turn.lease.writeFile("videos/clip.mp4", enc("video bytes"));
      const cwdPath = join(artifactsRoot, "projects", PROJECT);
      const chatContextRoot = join(artifactsRoot, ".somic-chat-contexts", PROJECT, "chat-a");
      await mkdir(chatContextRoot, { recursive: true });
      const prepared = await prepareDriveTurnSettlement(runtime, turn, {
        cwdPath,
        toolTouchedFiles: [],
        log,
        generatedVideos: {
          sessionId: publisher.sessionId,
          chatContextRoot,
          videos: [
            { workspacePath: "videos/clip.mp4", label: "clip.mp4" },
            { workspacePath: "videos/never-landed.mp4", label: "never-landed.mp4" },
          ],
        },
      });
      const manifestPath = join(chatContextRoot, ARTIFACT_MANIFEST_FILE);

      await prepared.settleFailed();
      expect(await Bun.file(manifestPath).exists()).toBe(false);

      await prepared.settleSuccessful();
      expect(await Bun.file(manifestPath).json()).toEqual({
        downloads: [{ type: "download", path: "videos/clip.mp4", label: "clip.mp4", mimeType: "video/mp4" }],
      });
      expect(await Bun.file(join(cwdPath, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("shell edits the tools never reported are found from one metadata-only Drive listing", async () => {
    const { fake, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    // The project's own ignore list: only the paths it names are skipped.
    await seed.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: ["node_modules/"] })));
    await seed.writeFile("kept.txt", enc("same"));
    await seed.writeFile("resized.txt", enc("short"));
    await seed.writeFile("removed.txt", enc("gone soon"));
    await seed.writeFile("node_modules/old/i.js", enc("ignored"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("resized.txt", enc("much longer now"));
    await turn.lease.writeFile("dist/new.js", enc("built"));
    await turn.lease.writeFile("node_modules/pkg/i.js", enc("installed"));
    await turn.lease.remove("removed.txt");
    await turn.lease.remove("node_modules/old/i.js");
    const scans: number[] = [];
    const lease = turn.lease;
    const listing = {
      ...turn,
      lease: {
        ...lease,
        scan: (input: Parameters<typeof lease.scan>[0]) => {
          scans.push(input.hashMaxBytes);
          return lease.scan(input);
        },
      },
    };
    const changes = (await findDriveShellChanges(listing)).files;
    expect(scans).toEqual([-1]);
    expect(changes).toEqual([
      { path: "dist/new.js", deleted: false },
      { path: "resized.txt", deleted: false },
      { path: "removed.txt", deleted: true },
    ]);
    // A changed change time is a write even at the same size; an incomplete listing claims no delete.
    await turn.lease.writeFile("kept.txt", enc("SAME"));
    const capped = {
      ...listing,
      lease: {
        ...listing.lease,
        scan: async (input: Parameters<typeof lease.scan>[0]) => ({ ...(await lease.scan(input)), complete: false }),
      },
    };
    expect((await findDriveShellChanges(capped)).files.map((change) => change.path)).toEqual([
      "dist/new.js",
      "kept.txt",
      "resized.txt",
    ]);
  });

  test("a folder the turn swapped for a link is not a delete of what it held, and the listing stays complete", async () => {
    const { fake, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("skills/qa/SKILL.md", enc("skill"));
    await seed.writeFile("removed.txt", enc("gone soon"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.remove("skills/qa/SKILL.md");
    await turn.lease.remove("skills/qa");
    fake.plantSymlink(PROJECT, "skills/qa", { linksFolder: true });
    await turn.lease.remove("removed.txt");
    const changes = await findDriveShellChanges(turn);
    expect(changes.complete).toBe(true);
    expect(changes.files).toEqual([{ path: "removed.txt", deleted: true }]);
  });

  test("cp -p or unzip -o of a same-size file is a write even when the Drive's ctime does not move", async () => {
    const { fake, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("a.txt", enc("AAAA"));
    await seed.writeFile("b.txt", enc("BBBB"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const uploadedAt = turn.startDrive?.files.get("a.txt")?.mtimeMs ?? 0;
    // The live Drive: the copy set mtime to 2020 and left ctime at the upload time.
    const lease = turn.lease;
    const copied = {
      ...turn,
      lease: {
        ...lease,
        scan: async (input: Parameters<typeof lease.scan>[0]) => {
          const scan = await lease.scan(input);
          return {
            ...scan,
            entries: scan.entries.map((entry) =>
              entry.path === "a.txt" ? { ...entry, mtimeMs: Date.UTC(2020, 0, 1), ctimeMs: uploadedAt } : entry,
            ),
          };
        },
      },
    };
    expect((await findDriveShellChanges(copied)).files).toEqual([{ path: "a.txt", deleted: false }]);
  });

  test("a turn whose Drive listing hits the folder cap adds the generated folders to ignore and catches the project up in the background", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("somic.runtime.json", enc(JSON.stringify({ dev_command: "bun dev", ignore: ["tmp/"] })));
    // 5,001 installed package folders, over MAX_BRIDGE_DIRECTORIES.
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`node_modules/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("zz/after-the-cap.txt", enc("missed by the capped listing"));
    await turn.lease.writeFile("index.html", enc("the tool's write"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [{ path: "index.html", deleted: false }],
      log,
    });
    expect(state.markedIncomplete).toEqual([PROJECT]);
    // A background whole-project refresh would hit the same cap: none starts.
    expect(state.backgroundRefreshes).toEqual([]);
    await prepared.settleSuccessful();
    const config = await turn.lease.readFile("somic.runtime.json", { maxBytes: 64 * 1024 });
    expect(JSON.parse(new TextDecoder().decode(config ?? new Uint8Array()))).toEqual({
      dev_command: "bun dev",
      ignore: ["tmp/", "node_modules/"],
    });
    // The touched paths and the edited config are this turn's writes; the capped listing may have missed
    // `zz/after-the-cap.txt`, so the background refresh catches the project up, apart from this turn's publish.
    expect(state.refreshed).toEqual([["index.html", "somic.runtime.json"]]);
    expect(state.published).toEqual([["index.html", "somic.runtime.json"]]);
    expect(state.projectRefreshes).toBe(0);
    expect(state.backgroundRefreshes).toEqual([PROJECT]);
    expect(prepared.mirrorNotice()).toBe(
      addedIgnoreEntriesMessage({ file: "somic.runtime.json", entries: ["node_modules/"] }),
    );
  });

  test("a project still over the cap after Studio's entries keeps every file the turn wrote", async () => {
    const { fake, files, runtime } = await harness();
    const real = (lease: ProjectDriveLease, scope: Parameters<typeof refreshFilesMirror>[0]["scope"]) =>
      refreshFilesMirror({ lease, access: fake.access, store: files.store, scope });
    const realRuntime = {
      ...runtime,
      refreshPaths: (lease: ProjectDriveLease, paths: readonly string[]) => real(lease, { kind: "paths", paths }),
      refreshProject: (lease: ProjectDriveLease) => real(lease, { kind: "project" }),
    } as unknown as ProjectDriveRuntime;
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    // Generated folders Studio adds, and ordinary folders that keep the project over the cap after it.
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`.git/objects/p${i}/o`, enc("x"));
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`assets/p${i}/a.txt`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime: realRuntime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("zz/new.html", enc("written by a tool"));
    const prepared = await prepareDriveTurnSettlement(realRuntime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [{ path: "zz/new.html", deleted: false }],
      log,
    });
    await prepared.settleSuccessful();
    expect(prepared.mirrorNotice()).toBe(addedIgnoreEntriesMessage({ file: "somic.runtime.json", entries: [".git/"] }));
    expect(files.rows.has("zz/new.html")).toBe(true);
    // The config the chat names is in Files too, though the rescan still stops at the cap.
    expect(JSON.parse(new TextDecoder().decode(files.rows.get("somic.runtime.json")?.bytes))).toEqual({
      ignore: [".git/"],
    });
  });

  test("a config Studio changed is told in the chat even when the refresh after it fails", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    state.refreshError = new Error("vm gone");
    const settled = await settleProjectDriveTurn(runtime, turn, {
      touchedFiles: [{ path: "a.html", deleted: false }],
      autoPublish: true,
      log,
      listing: { capped: true, ignoreHints: ["node_modules/"], unreadablePaths: [], othersChanged: 0 },
    });
    expect(settled.mirrorNotice).toBe(
      addedIgnoreEntriesMessage({ file: "somic.runtime.json", entries: ["node_modules/"] }),
    );
    expect(state.markedIncomplete).toEqual([PROJECT]);
  });

  test("the background catch-up starts only after this turn's own paths settled", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const order: string[] = [];
    const tracked = {
      ...runtime,
      refreshPaths: async (...args: Parameters<typeof runtime.refreshPaths>) => {
        order.push("paths");
        return runtime.refreshPaths(...args);
      },
      refreshProjectInBackground: (...args: Parameters<typeof runtime.refreshProjectInBackground>) => {
        order.push("background");
        runtime.refreshProjectInBackground(...args);
      },
    } as ProjectDriveRuntime;
    await settleProjectDriveTurn(tracked, turn, {
      touchedFiles: [{ path: "index.html", deleted: false }],
      autoPublish: true,
      log,
      listing: { capped: true, ignoreHints: ["node_modules/"], unreadablePaths: [], othersChanged: 0 },
    });
    // A catch-up that mirrored `index.html` first would leave this turn nothing to confirm or publish.
    expect(order).toEqual(["paths", "background"]);
    expect(state.published).toEqual([["index.html", "somic.runtime.json"]]);
  });

  test("other chats' changes held back by a capped listing are caught up even when Studio added nothing", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: ["!node_modules/keep/"] })));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await settleProjectDriveTurn(runtime, turn, {
      touchedFiles: [],
      autoPublish: false,
      log,
      listing: { capped: true, ignoreHints: ["node_modules/"], unreadablePaths: [], othersChanged: 3 },
    });
    expect(state.backgroundRefreshes).toEqual([PROJECT]);
  });

  test("a concurrent write kept beside the config joins the paths the turn end refreshes", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await settleDriveTurnFromMirror(runtime, turn.lease, {
      touchedFiles: [{ path: "a.html", deleted: false }],
      publisher,
      autoPublish: false,
      ignoreEdit: { added: null, keptPath: "somic.runtime (1).json" },
    });
    expect(state.refreshed).toEqual([["a.html", "somic.runtime (1).json"]]);
    expect(state.projectRefreshes).toBe(0);
  });

  test("a listing that is incomplete only because a folder is unreadable changes no config", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("node_modules/react/index.js", enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const lease = turn.lease;
    const unreadable = {
      ...turn,
      lease: {
        ...lease,
        scan: async (input: Parameters<typeof lease.scan>[0]) => ({
          ...(await lease.scan(input)),
          complete: false,
          unreadablePaths: ["private/"],
        }),
      },
    };
    const prepared = await prepareDriveTurnSettlement(runtime, unreadable, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    await prepared.settleSuccessful();
    expect(await lease.readFile("somic.runtime.json", { maxBytes: 1024 })).toBeNull();
    expect(state.projectRefreshes).toBe(0);
    expect(state.backgroundRefreshes).toEqual([]);
  });

  test("a capped listing Studio cannot shrink changes no config and asks nothing of the user", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    // The user keeps node_modules/ on purpose: Studio never adds it back over their `!`.
    await seed.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: ["!node_modules/"] })));
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`node_modules/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("a.txt", enc("a"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [{ path: "a.txt", deleted: false }],
      log,
    });
    await prepared.settleSuccessful();
    const config = await turn.lease.readFile("somic.runtime.json", { maxBytes: 64 * 1024 });
    expect(JSON.parse(new TextDecoder().decode(config ?? new Uint8Array()))).toEqual({ ignore: ["!node_modules/"] });
    expect(state.projectRefreshes).toBe(0);
    expect(state.refreshed).toEqual([["a.txt"]]);
    expect(state.markedIncomplete).toEqual([PROJECT]);
    expect(prepared.mirrorNotice()).toBeNull();
  });

  test("a file the reply shows reaches Files even when the capped listing missed the shell write", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    // Ordinary folders, none Studio would add to ignore: the cap stays.
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`assets/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    // A browser screenshot saved by a shell command, past the listing's cap.
    await turn.lease.writeFile("zz/shots/02-ring.png", enc("png"));
    await turn.lease.writeFile("zz/removed.png", enc("png"));
    // Proof the listing missed this folder: an unreferenced sibling stays out.
    await turn.lease.writeFile("zz/shots/03-unreferenced.png", enc("png"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [{ path: "zz/removed.png", deleted: true }],
      // A mis-cased name, a missing file and a folder never join the touched set:
      // Files scopes rows ignoring case, so the refresh would trash `zz/shots/02-ring.png` for `ZZ/...`.
      replyReferencedPaths: [
        "zz/shots/02-ring.png",
        "zz/removed.png",
        "ZZ/Shots/02-Ring.png",
        "zz/gone.png",
        "zz/shots",
      ],
      log,
    });
    // The tool's own delete of a referenced path still wins.
    expect(prepared.touchedFiles).toEqual([
      { path: "zz/removed.png", deleted: true },
      { path: "zz/shots/02-ring.png", deleted: false },
    ]);
    await prepared.settleSuccessful();
    expect(state.refreshed).toEqual([["zz/shots/02-ring.png"], ["zz/removed.png", "zz/shots/02-ring.png"]]);
  });

  test("the page the reply shows brings its images even after many draft pages fill the read limit", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`node_modules/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const drafts = Array.from({ length: 25 }, (_, i) => `drafts/d${i}.html`);
    for (const draft of drafts) await turn.lease.writeFile(draft, enc('<img src="../zz/draft.png">'));
    await turn.lease.writeFile("report/index.html", enc('<img src="../zz/final.png">'));
    await turn.lease.writeFile("zz/final.png", enc("png"));
    await turn.lease.writeFile("zz/draft.png", enc("png"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [...drafts, "report/index.html"].map((path) => ({ path, deleted: false })),
      replyReferencedPaths: ["report/index.html"],
      log,
    });
    // The reply's page is read first, so its image goes in the early mirror.
    expect(state.refreshed[0]).toContain("zz/final.png");
    expect(prepared.touchedFiles.map((file) => file.path)).toContain("zz/final.png");
  });

  test("a shell-made report brings its images even when 40 draft pages fill both read passes", async () => {
    const { fake, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`node_modules/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const drafts = Array.from({ length: 40 }, (_, i) => `drafts/d${i}.html`);
    for (const draft of drafts) await turn.lease.writeFile(draft, enc("<p>draft</p>"));
    // `python make_report.py`: the listing reaches the page before its cap, not its image.
    await turn.lease.writeFile("a-report/index.html", enc('<img src="../zz/shots/one.png">'));
    await turn.lease.writeFile("zz/shots/one.png", enc("png"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: drafts.map((path) => ({ path, deleted: false })),
      log,
    });
    expect(prepared.touchedFiles.map((file) => file.path)).toContain("zz/shots/one.png");
  });

  test("a page a shell command wrote brings its images even when the capped listing missed them", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`node_modules/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    // `python make_report.py`: no tool reports the page; the listing reaches it before the cap.
    await turn.lease.writeFile("a-report/index.html", enc('<img src="../zz/shots/one.png">'));
    await turn.lease.writeFile("zz/shots/one.png", enc("png"));
    await turn.lease.writeFile("zz/shots/unreferenced.png", enc("png"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    const touched = prepared.touchedFiles.map((file) => file.path);
    expect(touched).toContain("a-report/index.html");
    expect(touched).toContain("zz/shots/one.png");
    expect(touched).not.toContain("zz/shots/unreferenced.png");
    expect(state.markedIncomplete).toEqual([PROJECT]);
  });

  test("a page's images reach Files with the page even when the capped listing missed them", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`node_modules/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    // Screenshots a shell command saved past the listing's cap, and the page that shows them.
    await turn.lease.writeFile("zz/flow/screens/a 1.png", enc("png"));
    await turn.lease.writeFile("zz/shared.css", enc(".hero{background:url('bg/hero%20a.jpg')}"));
    await turn.lease.writeFile("zz/bg/hero a.jpg", enc("jpg"));
    await turn.lease.writeFile("zz/flow/screens/unreferenced.png", enc("png"));
    await turn.lease.writeFile(
      "zz/flow/index.html",
      enc(
        '<link rel="stylesheet" href="../shared.css"><img src="screens/a%201.png" alt="a">' +
          '<img src="screens/missing.png"><img src="../../../escape.png"><img src="https://x.test/y.png">',
      ),
    );
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [{ path: "zz/flow/index.html", deleted: false }],
      // A malformed linked page the Drive refuses must not cost the valid page its images.
      replyReferencedPaths: ["zz//broken.html"],
      log,
    });
    // Decoded once (`%20` → space), joined to the page's folder; missing, escaping and remote refs stay out.
    // The stylesheet's own background comes along, resolved from the stylesheet's folder.
    expect(state.refreshed[0]?.slice().sort()).toEqual([
      "zz/bg/hero a.jpg",
      "zz/flow/screens/a 1.png",
      "zz/shared.css",
    ]);
    expect(prepared.touchedFiles.map((file) => file.path)).not.toContain("zz/flow/screens/unreferenced.png");
  });

  test("imagegen and reply images reach Files before the capped listing runs, and count as the turn's writes", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    // Ordinary folders, none Studio would add to ignore: the cap stays and no config is written.
    for (let i = 0; i <= 5_000; i++) await seed.writeFile(`assets/p${i}/i.js`, enc("x"));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const variants = [1, 2, 3, 4].map((n) => `images/box/box-${n}.png`);
    for (const path of variants) await turn.lease.writeFile(path, enc("png"));
    await turn.lease.writeFile("signup/step-1.png", enc("png"));
    const order: string[] = [];
    const scan = turn.lease.scan;
    turn.lease.scan = async (input) => {
      if (!input.paths) order.push("listing");
      return scan(input);
    };
    const refreshPaths = runtime.refreshPaths;
    const inFiles = new Set<string>();
    runtime.refreshPaths = async (...args) => {
      order.push(`refresh ${args[1].join(",")}`);
      const refreshed = await refreshPaths(...args);
      if (refreshed.status !== "refreshed") return refreshed;
      // An unchanged file is not written twice.
      const writtenPaths = refreshed.writtenPaths.filter((path) => !inFiles.has(path));
      for (const path of writtenPaths) inFiles.add(path);
      return { ...refreshed, writtenPaths };
    };
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      replyReferencedPaths: ["signup/step-1.png"],
      generatedImagePaths: [...variants, "images/box/missing.png"],
      log,
    });
    const early = ["signup/step-1.png", ...variants];
    expect(order).toEqual([`refresh ${early.join(",")}`, "listing"]);
    const settled = await prepared.settleSuccessful();
    // The settlement's own refresh rewrites nothing new; the early writes still drive site publish and the receipt.
    expect(state.published).toEqual([[...early].sort()]);
    expect(settled.workspaceSync.syncedPaths).toEqual([...early].sort());
  });

  test("a turn whose end listing fails marks Files behind and catches up in the background", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    turn.lease.scan = async () => {
      throw new Error("VM unreachable");
    };
    // The refresh clears the mark when it catches up: the mark must already be
    // written when it starts, or a fast refresh's clear is overwritten.
    const markedWhenRefreshStarted: string[][] = [];
    const startRefresh = runtime.refreshProjectInBackground;
    runtime.refreshProjectInBackground = (...args) => {
      markedWhenRefreshStarted.push([...state.markedIncomplete]);
      startRefresh(...args);
    };
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    expect(state.markedIncomplete).toEqual([PROJECT]);
    expect(state.backgroundRefreshes).toEqual([PROJECT]);
    expect(markedWhenRefreshStarted).toEqual([[PROJECT]]);
    // A failed listing is not a capped one: the chat gets no `ignore` advice.
    await prepared.settleSuccessful();
    expect(prepared.mirrorNotice()).toBeNull();
  });

  test("a complete listing marks nothing and adds no note", async () => {
    const { state, runtime } = await harness();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("a.txt", enc("a"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    await prepared.settleSuccessful();
    expect(state.markedIncomplete).toEqual([]);
    expect(prepared.mirrorNotice()).toBeNull();
  });

  test("a second chat never takes the first chat's unmirrored files as its own changes", async () => {
    const { fake, files, runtime } = await harness();
    // Chat one left 500 files on the Drive that Files has not mirrored yet.
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (let i = 0; i < 500; i++) await seed.writeFile(`backlog/f${i}.txt`, enc(`${i}`));
    await seed.release();
    expect(files.rows.size).toBe(0);
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("mine.txt", enc("chat two"));
    expect((await findDriveShellChanges(turn)).files).toEqual([{ path: "mine.txt", deleted: false }]);
  });

  test("a chat running beside a 10k-file build checks only its own files at turn end; the build's go to the background", async () => {
    const { fake, state, runtime } = await harness();
    const SIBLING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    fake.state.writerUid = vercelChatUserForSession(SIBLING).uid;
    await seed.writeFile("sibling-owned.md", enc("written by the build chat"));
    await seed.writeFile("sibling-old.txt", enc("the build chat removes this"));
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const sibling = await startProjectDriveTurn({
      runtime,
      projectId: PROJECT,
      woke: false,
      publisher: { ...publisher, sessionId: SIBLING },
    });
    // The build chat (its own uid) writes 10k files and removes its own file.
    for (let i = 0; i < 10_000; i++) await seed.writeFile(`build-out/f${i}.js`, enc(`${i}`));
    await seed.remove("sibling-old.txt");
    // This chat (its own uid) writes 5 files, and appends to the build chat's file: the owner stays the build chat.
    fake.state.writerUid = vercelChatUserForSession(publisher.sessionId).uid;
    for (let i = 0; i < 5; i++) await turn.lease.writeFile(`notes/n${i}.md`, enc(`${i}`));
    fake.state.writerUid = vercelChatUserForSession(SIBLING).uid;
    await turn.lease.writeFile("sibling-owned.md", enc("written by the build chat + this chat's append"));
    await seed.release();
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    expect(prepared.touchedFiles.map((file) => file.path)).toEqual([0, 1, 2, 3, 4].map((i) => `notes/n${i}.md`));
    await prepared.settleSuccessful();
    expect(state.refreshed).toEqual([[0, 1, 2, 3, 4].map((i) => `notes/n${i}.md`)]);
    // The build's files and the append to its file still reach Files: the background refresh owns them.
    expect(state.backgroundRefreshes).toEqual([PROJECT]);
    // The build chat's own turn end claims its own 10k files and its delete.
    const siblingChanges = await findDriveShellChanges(sibling);
    expect(siblingChanges.files).toHaveLength(10_002);
    expect(siblingChanges.files).toContainEqual({ path: "sibling-old.txt", deleted: true });
    expect(siblingChanges.files).toContainEqual({ path: "sibling-owned.md", deleted: false });
    expect(siblingChanges.files.some((file) => file.path.startsWith("notes/"))).toBe(false);
  });

  test("this chat's own shell edit after its tool write is never reported as saved over by another chat", async () => {
    const { fake, runtime } = await harness();
    const SIBLING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    // The tool writes, then the chat's own formatter rewrites the file on the Drive.
    fake.state.writerUid = vercelChatUserForSession(publisher.sessionId).uid;
    await turn.lease.writeFile("a.ts", enc("formatted by this chat"));
    const touched = [{ path: "a.ts", deleted: false, writtenSha256: [sha("written by the tool")] }];
    expect((await readDriveOverwrites(runtime, turn, touched)).savedOverByOthersPaths).toEqual([]);
    // A sibling chat replacing it is still reported.
    fake.state.writerUid = vercelChatUserForSession(SIBLING).uid;
    await turn.lease.writeFile("a.ts", enc("the sibling's save"));
    expect((await readDriveOverwrites(runtime, turn, touched)).savedOverByOthersPaths).toEqual(["a.ts"]);
  });

  test("a sibling's turn end mirroring this chat's in-progress shell edit is not 'changed elsewhere', and saving over the sibling's Files version is silent", async () => {
    const { fake, files, runtime } = await harness();
    const SIBLING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const mine = vercelChatUserForSession(publisher.sessionId).uid;
    const mirrorNow = async () =>
      refreshFilesMirror({ lease: turn.lease, access: fake.access, store: files.store, scope: { kind: "project" } });
    files.put("app/globals.css", enc("turn 1"));
    fake.state.writerUid = mine;
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("app/globals.css", enc("turn 1"));
    // This chat edits the file in place (`sed -i`, `perl -i`): no tool reports its bytes.
    await turn.lease.writeFile("app/globals.css", enc("mid-turn edit"));
    // The sibling's turn end hands others' changes to the background refresh, which mirrors this chat's bytes.
    expect((await mirrorNow()).writtenPaths).toEqual(["app/globals.css"]);
    await turn.lease.writeFile("app/globals.css", enc("final edit"));
    const touched = [{ path: "app/globals.css", deleted: false }];
    expect(await readDriveOverwrites(runtime, turn, touched)).toEqual(NO_OVERWRITES);

    // The sibling itself wrote the file mid-turn; its version reached Files (and its history), then this chat saved over it.
    fake.state.writerUid = vercelChatUserForSession(SIBLING).uid;
    await turn.lease.writeFile("app/globals.css", enc("the sibling's save"));
    await mirrorNow();
    fake.state.writerUid = mine;
    await turn.lease.writeFile("app/globals.css", enc("this chat's later save"));
    expect(await readDriveOverwrites(runtime, turn, touched)).toEqual(NO_OVERWRITES);
  });

  test("a turn alone on the project hands nothing to the background refresh", async () => {
    const { fake, state, runtime } = await harness();
    fake.state.writerUid = vercelChatUserForSession(publisher.sessionId).uid;
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("mine.txt", enc("mine"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    expect(prepared.touchedFiles).toEqual([{ path: "mine.txt", deleted: false }]);
    expect(state.backgroundRefreshes).toEqual([]);
  });

  test("a stopped turn settles only its own paths, never the project's mirror backlog", async () => {
    const { fake, state, runtime } = await harness();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (let i = 0; i < 500; i++) await seed.writeFile(`backlog/f${i}.txt`, enc(`${i}`));
    await seed.release();
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    await turn.lease.writeFile("half-done.ts", enc("stopped mid-edit"));
    const prepared = await prepareDriveTurnSettlement(runtime, turn, {
      cwdPath: "/host/project",
      toolTouchedFiles: [],
      log,
    });
    // A Stop settles the failed outcome: one path to mirror, not 501.
    expect((await prepared.settleFailed()).synced).toBe(1);
    expect(state.refreshed).toEqual([["half-done.ts"]]);
  });

  test("a failed turn-start listing never fails the turn; its end then claims no shell edits", async () => {
    const { fake, runtime } = await harness();
    const openTurnLease = runtime.openTurnLease;
    runtime.openTurnLease = async (...args: Parameters<typeof openTurnLease>) => ({
      ...(await openTurnLease(...args)),
      scan: async () => {
        throw new Error("VM unreachable");
      },
    });
    const turn = await startProjectDriveTurn({ runtime, projectId: PROJECT, woke: false, publisher });
    expect(turn.startDrive).toBeNull();
    const seed = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("x.txt", enc("x"));
    expect((await findDriveShellChanges(turn)).files).toEqual([]);
  });
});

describe("a project turn off its Drive", () => {
  const source = readFileSync(new URL("../agent-worker.ts", import.meta.url), "utf8");

  test("routes by the one Drive rule, then prepares the host folder under the project lease before seeding it", () => {
    const rule = source.indexOf("const projectOnDrive = projectRunsOnDrive({");
    const route = source.indexOf("projectMode: projectOnDrive,");
    const lease = source.indexOf("projectTreeTurnLease = turnLocks.projectLease;");
    const prepare = source.indexOf(
      "await deps.projectDrive?.prepareCopyRuntimeTree(taskProjectId, session.cwd_path, ac.signal)",
    );
    const seed = source.indexOf("(deps.seedWorkspace ?? seedWorkspaceFromTask)(deps.pool, {");
    expect(rule).toBeGreaterThan(-1);
    expect(route).toBeGreaterThan(rule);
    expect(prepare).toBeGreaterThan(lease);
    expect(lease).toBeGreaterThan(route);
    expect(seed).toBeGreaterThan(prepare);
    expect(source.slice(lease, prepare)).toContain(
      "if (!preTurnErr && taskProjectId && claimedWorkspaceModelEnabled && !projectOnDrive)",
    );
  });

  test("a Drive turn's seed writes no project file into the host copy", () => {
    const seed = source.indexOf("(deps.seedWorkspace ?? seedWorkspaceFromTask)(deps.pool, {");
    expect(seed).toBeGreaterThan(source.indexOf("const projectOnDrive = projectRunsOnDrive({"));
    expect(source.slice(seed, source.indexOf("});", seed))).toContain("projectTreeOnDrive: projectOnDrive,");
  });
});

describe("the turn end on a project VM", () => {
  const source = readFileSync(new URL("../agent-worker.ts", import.meta.url), "utf8");

  test("the turn-end notice tells each side of an overwrite, then an incomplete mirror", () => {
    const saved = driveTurnEndNotice({ ...NO_OVERWRITES, savedOverByOthersPaths: ["a.html"] }, null);
    expect(saved).toBe(buildWorkspaceSavedOverByOthersNotice(["a.html"]));
    const mirrorNote = addedIgnoreEntriesMessage({ file: "somic.runtime.json", entries: ["node_modules/"] });
    const both = driveTurnEndNotice({ ...NO_OVERWRITES, overwrittenUnsavedPaths: ["b.html"] }, mirrorNote);
    expect(both).toContain("`b.html`");
    expect(both?.endsWith(mirrorNote)).toBe(true);
    // A failed overwrite check still lets the mirror note through, and silence stays silent.
    expect(driveTurnEndNotice(null, mirrorNote)).toBe(mirrorNote);
    expect(driveTurnEndNotice(null, null)).toBeNull();
  });

  test("a Drive turn settles from the mirror with no save lock, no host pull of the project and no save path", () => {
    const lock = source.indexOf("if (lockProjectTreeWindow && !projectDriveTurn) {");
    const pull = source.indexOf("const pull = await pullTurnWorkspace({");
    const overwrites = source.indexOf(
      "readDriveOverwrites(deps.projectDrive, projectDriveTurn, driveSettlement.touchedFiles)",
    );
    const shell = source.indexOf("await prepareDriveTurnSettlement(deps.projectDrive, projectDriveTurn, {");
    const receipt = source.indexOf("const pulledReceipt = await settlementPersistence.persistReceipt(");
    const save = source.indexOf("const postProviderSettlement = await executePostProviderSettlement");
    const driveNotice = source.indexOf(
      "const driveNotice = driveSettlement && driveTurnEndNotice(driveOverwrites, driveSettlement.mirrorNotice());",
    );
    expect(lock).toBeGreaterThan(-1);
    expect(pull).toBeGreaterThan(lock);
    // Shell edits join the touched set first, so a path only a shell command wrote gets its overwrite notice.
    expect(shell).toBeGreaterThan(pull);
    expect(overwrites).toBeGreaterThan(shell);
    // The overwrite check reads Files before this turn's own settlement changes any version, and shell
    // edits join the touched set before the durable receipt, so a recovery mirrors them too.
    expect(receipt).toBeGreaterThan(overwrites);
    expect(save).toBeGreaterThan(receipt);
    expect(driveNotice).toBeGreaterThan(save);
    // Both outcomes settle a Drive turn through the mirror, never the host save path.
    expect(source).toContain("settleFailed: driveSettlement\n          ? driveSettlement.settleFailed");
    expect(source).toContain("settleSuccessful: driveSettlement\n          ? driveSettlement.settleSuccessful");
    expect(source).toContain("const workspacePullNotice = projectDriveTurn\n        ? null");
    // The git hint asks the Drive, not the host cache, and only on a Drive turn.
    expect(source).toContain("const driveGitRepository = projectDriveTurn?.gitRepository;");
    expect(source).toContain(
      "...(driveGitRepository !== undefined ? { workspaceHasGitRepository: driveGitRepository } : {}),",
    );
  });
});

describe("settlement recovery of a Drive turn", () => {
  const source = readFileSync(new URL("../agent-worker.ts", import.meta.url), "utf8");

  test("Files takes the touched paths from the Drive on a lease of its own, never from the host copy", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_a" });
    const refreshed: string[][] = [];
    const runtime = {
      openMirrorLease: (projectId: string) =>
        fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh }),
      refreshPaths: async (_lease: unknown, paths: readonly string[]) => {
        refreshed.push([...paths]);
        return {
          status: "refreshed",
          writtenPaths: ["a.html"],
          trashedPaths: ["old.txt"],
          unreadablePaths: [],
          ignoreWarnings: [],
          ignoreUsable: true,
          tooLargePaths: [],
          stalePaths: [],
        };
      },
      publishTurnSites: async (sync: { syncedPaths: string[] }) => {
        published.push([...sync.syncedPaths]);
        return sync;
      },
    } as unknown as ProjectDriveRuntime;
    const published: string[][] = [];
    const touchedFiles = [
      { path: "a.html", deleted: false },
      { path: "old.txt", deleted: true },
      { path: "a.html", deleted: false },
    ];
    const result = await settleProjectDriveTurnFromMirror(runtime, {
      projectId: PROJECT,
      touchedFiles,
      wholeProject: false,
      publisher,
      autoPublish: true,
    });
    await settleProjectDriveTurnFromMirror(runtime, {
      projectId: PROJECT,
      touchedFiles,
      wholeProject: false,
      publisher,
      autoPublish: false,
    });
    expect(refreshed).toEqual([
      ["a.html", "old.txt"],
      ["a.html", "old.txt"],
    ]);
    // A failed turn's recovery never auto-publishes.
    expect(published).toEqual([["a.html"]]);
    expect(result).toMatchObject({ projectId: PROJECT, synced: 1, syncedPaths: ["a.html"], deletedPaths: ["old.txt"] });
    expect(fake.state.openLeases).toBe(0);
  });

  test("a Drive that is not bootstrapped fails the projection instead of reporting Files saved", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_a" });
    const runtime = {
      openMirrorLease: (projectId: string) =>
        fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh }),
      refreshPaths: async () => ({ status: "not_bootstrapped", writtenPaths: [], trashedPaths: [] }),
    } as unknown as ProjectDriveRuntime;
    await expect(
      settleProjectDriveTurnFromMirror(runtime, {
        projectId: PROJECT,
        touchedFiles: [{ path: "a.html", deleted: false }],
        wholeProject: false,
        publisher,
        autoPublish: true,
      }),
    ).rejects.toThrow("not bootstrapped");
    expect(fake.state.openLeases).toBe(0);
  });

  test("a turn that crashed before its manifest was recorded settles the whole project from the Drive", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_a" });
    const scopes: string[] = [];
    const runtime = {
      openMirrorLease: (projectId: string) =>
        fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh }),
      refreshProject: async () => {
        scopes.push("project");
        return {
          status: "refreshed",
          writtenPaths: ["shell-made.html"],
          trashedPaths: [],
          unreadablePaths: [],
          ignoreWarnings: [],
          ignoreUsable: true,
          tooLargePaths: [],
          stalePaths: [],
        };
      },
      refreshPaths: async () => {
        scopes.push("paths");
        return {
          status: "refreshed",
          writtenPaths: [],
          trashedPaths: [],
          unreadablePaths: [],
          ignoreWarnings: [],
        };
      },
      publishTurnSites: async (sync: unknown) => sync,
    } as unknown as ProjectDriveRuntime;
    const result = await settleProjectDriveTurnFromMirror(runtime, {
      projectId: PROJECT,
      touchedFiles: [],
      wholeProject: true,
      publisher,
      autoPublish: true,
    });
    expect(scopes).toEqual(["project"]);
    expect(result).toMatchObject({ syncedPaths: ["shell-made.html"] });
    expect(fake.state.openLeases).toBe(0);
  });

  test("recovery and redelivery route a Drive project's projection through the mirror", () => {
    const resume = source.indexOf("settleWorkspace: deps.onSettlementRecoveryWorkspace");
    const drive = source.indexOf("if (settlementProjectVmId && deps.projectDrive && settlementOnDrive) {", resume);
    const mirror = source.indexOf("return settleProjectDriveTurnFromMirror(deps.projectDrive, {", drive);
    const host = source.indexOf("return deps.onSettlementRecoveryWorkspace?.({", mirror);
    expect(resume).toBeGreaterThan(-1);
    expect(drive).toBeGreaterThan(resume);
    expect(mirror).toBeGreaterThan(drive);
    expect(host).toBeGreaterThan(mirror);
  });
});
