import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileNameCandidates, MAX_FILE_NAME_LENGTH } from "@/api/routes/files-helpers.ts";
import type { FilesMirrorRefreshResult } from "@/queue/turn-workspace-export.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import {
  isProjectVmRestartRefusal,
  PathRefusedError,
  PROJECT_DRIVE_FILES_SLOT_WAIT_MS,
  type ProjectDriveLease,
} from "@/sandbox/project-drive-access.ts";
import { validateSandboxTokenWithScope } from "@/sandbox/proxy/tokens.ts";
import { WorkerError } from "@/shared/errors.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { STREAM_TEMP_NAME_PATTERN, WRITE_TEMP_NAME_PATTERN } from "../drive-stored-file-fetch.ts";
import {
  configureDriveWriteThrough,
  copyFolderFromDriveIntoFiles,
  DRIVE_INLINE_WRITE_MAX_BYTES,
  DRIVE_PATH_EXISTS_CODE,
  DriveFolderCopyIncompleteError,
  DrivePathExistsError,
  DriveSourceGoneError,
  emptiedFolderCandidates,
  type FilesDriveWrite,
  openFilesWrite,
  PROJECT_COMPUTER_BUSY_MESSAGE,
  PROJECT_FILES_BUSY_MESSAGE,
} from "../drive-write-through.ts";

const PROJECT = "55555555-6666-4777-8888-999999999999";
const OTHER = "66666666-7777-4888-8999-000000000000";
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (value: Uint8Array | null) => (value ? new TextDecoder().decode(value) : null);

function setup(
  options: {
    onDrive?: string[];
    failRefresh?: boolean;
    bootstrapRunning?: boolean;
    bootstrapped?: boolean;
    refreshResult?: FilesMirrorRefreshResult;
  } = {},
) {
  const fake = createFakeProjectDriveAccess({ bootstrapped: options.bootstrapped ?? true });
  const refreshed: string[][] = [];
  const published: { projectId: string; paths: string[] }[] = [];
  const storeHolds = { taken: 0, released: 0, onTake: async () => {} };
  configureDriveWriteThrough({
    access: fake.access,
    isProjectOnDrive: async (projectId) => (options.onDrive ?? [PROJECT]).includes(projectId),
    holdStoreWrite: async () => {
      if (options.bootstrapRunning) {
        throw new WorkerError("This project's files are still being moved to its computer.", "PENDING", 503);
      }
      storeHolds.taken++;
      await storeHolds.onTake();
      return { [Symbol.asyncDispose]: async () => void storeHolds.released++ };
    },
    refreshMirror: async ({ paths }) => {
      if (options.failRefresh) throw new Error("refresh failed");
      refreshed.push([...paths].sort());
      return options.refreshResult;
    },
    publishChanged: async (projectId, paths) => {
      published.push({ projectId, paths: [...paths].sort() });
    },
    proxyOrigin: "https://worker.somic.test",
  });
  return { fake, refreshed, published, storeHolds };
}

async function withWrite(run: (drive: FilesDriveWrite) => Promise<void>): Promise<void> {
  await using filesWrite = await openFilesWrite(PROJECT);
  if (!filesWrite.drive) throw new Error("expected a Drive write");
  await run(filesWrite.drive);
}

afterEach(() => configureDriveWriteThrough(null));

describe("openFilesWrite branch point", () => {
  test("projects off the project VM, projectless writes and an unwired worker keep writing to the store", async () => {
    expect((await openFilesWrite(PROJECT)).drive).toBeNull();
    const { fake, storeHolds } = setup({ onDrive: [PROJECT] });
    expect((await openFilesWrite(OTHER)).drive).toBeNull();
    expect((await openFilesWrite(null)).drive).toBeNull();
    expect(fake.state.openLeases).toBe(0);
    expect(storeHolds.taken).toBe(0);
  });

  test("a refused open (a drain, or a lock pool with no free connection) reads busy, never restarting, and changes nothing", async () => {
    // `DrainInProgressError` is what both raise: the lease's lock-pool wrapper
    // throws the same type a draining VM does (project-vm-lease.test.ts), so the
    // copy must be true for a pool that only ran out of connections.
    const { fake } = setup();
    fake.state.draining = true;
    const error = await openFilesWrite(PROJECT).catch((caught: WorkerError) => caught);
    expect(error).toBeInstanceOf(WorkerError);
    expect((error as WorkerError).message).toBe("This project's computer is busy. Try again in a minute.");
    expect((error as WorkerError).message).toBe(PROJECT_COMPUTER_BUSY_MESSAGE);
    expect((error as WorkerError).message).not.toMatch(/restart/i);
    // The code is unchanged, so a turn's attachment copy still defers on it.
    expect((error as WorkerError).code).toBe("PROJECT_DRIVE_DRAIN_IN_PROGRESS");
    expect(isProjectVmRestartRefusal(error)).toBe(true);
    expect((error as WorkerError).statusCode).toBe(503);
    expect(fake.state.openLeases).toBe(0);
  });

  test("a Files write bounds only its slot wait and turns a full slot queue into the busy 503", async () => {
    const { fake } = setup();
    {
      await using filesWrite = await openFilesWrite(PROJECT);
      expect(filesWrite.drive).not.toBeNull();
    }
    const [opened] = fake.state.openInputs;
    expect(opened?.slotWaitSignal).toBeInstanceOf(AbortSignal);
    expect(opened?.slotWaitSignal?.aborted).toBe(false);
    // The VM create or wake is never bounded by the slot wait.
    expect(opened?.signal).toBeUndefined();

    fake.state.busy = true;
    const error = await openFilesWrite(PROJECT).catch((caught: WorkerError) => caught);
    expect(error).toBeInstanceOf(WorkerError);
    expect((error as WorkerError).message).toBe("This project is busy saving files. Try again in a moment.");
    expect((error as WorkerError).message).toBe(PROJECT_FILES_BUSY_MESSAGE);
    expect((error as WorkerError).code).toBe("PROJECT_DRIVE_BUSY");
    expect((error as WorkerError).statusCode).toBe(503);
    expect(PROJECT_DRIVE_FILES_SLOT_WAIT_MS).toBe(30_000);
  });

  test("a saturated database pool while a write picks its path is the busy 503, never a raw 500", async () => {
    const { fake } = setup();
    const saturated = () => Promise.reject(new Error("timeout exceeded when trying to connect"));
    fake.access.readBootstrappedDriveId = saturated;
    const error = await openFilesWrite(PROJECT).catch((caught: WorkerError) => caught);
    expect(error).toBeInstanceOf(WorkerError);
    expect((error as WorkerError).message).toBe(PROJECT_FILES_BUSY_MESSAGE);
    expect((error as WorkerError).code).toBe("PROJECT_DRIVE_BUSY");
    expect((error as WorkerError).statusCode).toBe(503);
    // Any other failure is not dressed up as busy.
    fake.access.readBootstrappedDriveId = () => Promise.reject(new Error("relation does not exist"));
    await expect(openFilesWrite(PROJECT)).rejects.toThrow("relation does not exist");
  });

  test("before the first bootstrap a write goes to the store under the bootstrap lock, without waking the VM", async () => {
    const { fake, storeHolds } = setup({ bootstrapped: false });
    {
      await using filesWrite = await openFilesWrite(PROJECT);
      expect(filesWrite.drive).toBeNull();
      // The lock is held for the whole store write, so a bootstrap starts only after it and copies it.
      expect(storeHolds).toMatchObject({ taken: 1, released: 0 });
    }
    expect(storeHolds).toMatchObject({ taken: 1, released: 1 });
    expect(fake.state.openLeases).toBe(0);
    expect(fake.state.commands).toEqual([]);
  });

  test("while a bootstrap runs a write fails with the clean 503 and changes nothing", async () => {
    const { fake } = setup({ bootstrapped: false, bootstrapRunning: true });
    const error = await openFilesWrite(PROJECT).catch((caught: WorkerError) => caught);
    expect((error as WorkerError).statusCode).toBe(503);
    expect(fake.state.openLeases).toBe(0);
  });

  test("a write that waited out a bootstrap lands on the Drive it finished", async () => {
    const { fake, storeHolds } = setup({ bootstrapped: false });
    storeHolds.onTake = () => fake.access.writeBootstrappedDriveId(PROJECT, "drive_fake");
    await withWrite((drive) => drive.apply([{ kind: "write", path: "a.md", bytes: bytes("a") }]));
    expect(text(fake.fileBytes(PROJECT, "a.md"))).toBe("a");
    expect(storeHolds).toMatchObject({ taken: 1, released: 1 });
  });

  test("a recreated Drive (another id) takes the store write until its bootstrap; the lease is released", async () => {
    const { fake, storeHolds } = setup({ bootstrapped: false });
    await fake.access.writeBootstrappedDriveId(PROJECT, "drive_old");
    await using filesWrite = await openFilesWrite(PROJECT);
    expect(filesWrite.drive).toBeNull();
    expect(storeHolds.taken).toBe(1);
    expect(fake.state.openLeases).toBe(0);
  });

  test("a write on a recreated Drive that waited out its bootstrap lands on the new Drive", async () => {
    const { fake, storeHolds } = setup({ bootstrapped: false });
    await fake.access.writeBootstrappedDriveId(PROJECT, "drive_old");
    storeHolds.onTake = () => fake.access.writeBootstrappedDriveId(PROJECT, "drive_fake");
    await withWrite((drive) => drive.apply([{ kind: "write", path: "b.md", bytes: bytes("b") }]));
    expect(text(fake.fileBytes(PROJECT, "b.md"))).toBe("b");
    expect(storeHolds).toMatchObject({ taken: 1, released: 1 });
  });
});

describe("Drive changes", () => {
  test("writes land on the Drive, last writer wins, and the mirror refreshes those paths", async () => {
    const { fake, refreshed } = setup();
    await withWrite((drive) => drive.apply([{ kind: "write", path: "docs/a.md", bytes: bytes("one") }]));
    await withWrite((drive) => drive.apply([{ kind: "write", path: "docs/a.md", bytes: bytes("two") }]));
    expect(text(fake.fileBytes(PROJECT, "docs/a.md"))).toBe("two");
    expect(refreshed).toEqual([["docs/a.md"], ["docs/a.md"]]);
    expect(fake.state.openLeases).toBe(0);
  });

  test("a store step that fails after the Drive change still refreshes Files from the Drive", async () => {
    // The Drive is the truth: when the writer's transaction rolls back after
    // its Drive change, dispose mirrors the touched paths, so Files converges
    // on the Drive (a delete trashes the row and keeps its versions).
    const { fake, refreshed } = setup();
    await withWrite((drive) => drive.apply([{ kind: "write", path: "keep.md", bytes: bytes("v1") }]));
    const rollback = withWrite(async (drive) => {
      await drive.apply([{ kind: "write", path: "keep.md", bytes: bytes("v2") }]);
      await drive.apply([{ kind: "delete", paths: ["keep.md"] }]);
      throw new Error("insert failed; transaction rolled back");
    });
    await expect(rollback).rejects.toThrow("rolled back");
    expect(fake.paths(PROJECT)).toEqual([]);
    expect(refreshed).toEqual([["keep.md"], ["keep.md"]]);
    expect(fake.state.openLeases).toBe(0);
  });

  test("rename and folder create run on the Drive", async () => {
    const { fake, refreshed } = setup();
    await withWrite(async (drive) => {
      await drive.apply([
        { kind: "write", path: "a/x.txt", bytes: bytes("x") },
        { kind: "rename", from: "a", to: "b" },
        { kind: "make_directory", path: "empty" },
      ]);
    });
    expect(fake.paths(PROJECT)).toEqual(["b", "b/x.txt", "empty"]);
    expect(refreshed).toEqual([["a", "a/x.txt", "b", "empty"]]);
  });

  test("a rename never replaces a Drive path: an existing target is a 409 and both files stay", async () => {
    const { fake } = setup();
    await withWrite((drive) =>
      drive.apply([
        { kind: "write", path: "a.txt", bytes: bytes("mine") },
        { kind: "write", path: "node_modules/b.txt", bytes: bytes("not in Files") },
      ]),
    );
    const error = await withWrite((drive) =>
      drive.apply([{ kind: "rename", from: "a.txt", to: "node_modules/b.txt" }]),
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(DrivePathExistsError);
    expect(error.statusCode).toBe(409);
    expect(text(fake.fileBytes(PROJECT, "a.txt"))).toBe("mine");
    expect(text(fake.fileBytes(PROJECT, "node_modules/b.txt"))).toBe("not in Files");
  });

  test("a rename whose durable update fails is renamed back on the Drive", async () => {
    const { fake } = setup();
    await withWrite((drive) => drive.apply([{ kind: "write", path: "a.txt", bytes: bytes("a") }]));
    const failure = new Error("name taken in Files");
    let duringUpdate: string[] = [];
    const error = await withWrite(async (drive) => {
      await drive.renameThen(
        "a.txt",
        "b.txt",
        async () => {
          duringUpdate = fake.paths(PROJECT);
          throw failure;
        },
        async () => ["a.txt"],
      );
    }).catch((caught) => caught);
    expect(error).toBe(failure);
    expect(duringUpdate).toEqual(["b.txt"]);
    expect(fake.paths(PROJECT)).toEqual(["a.txt"]);
  });

  // A file still owed to the Drive (a deferred big upload) has no Drive source yet:
  // Files renames it alone, and the owed copy lands at the new path.
  test("a rename of a file not on the Drive yet renames it in Files only", async () => {
    const { fake, refreshed } = setup();
    let committed = false;
    await withWrite(async (drive) => {
      await drive.renameThen(
        "big.mov",
        "launch.mov",
        async () => {
          committed = true;
        },
        async () => [],
      );
    });
    expect(committed).toBe(true);
    expect(fake.paths(PROJECT)).toEqual([]);
    expect(refreshed).toEqual([["big.mov", "launch.mov"]]);
  });

  // The source was deleted on the Drive after Files listed it: no ghost rename.
  test("a rename whose Drive source was deleted is refused and Files is refreshed from the Drive", async () => {
    const { refreshed } = setup();
    let committed = false;
    const error = await withWrite((drive) =>
      drive.renameThen(
        "a.txt",
        "b.txt",
        async () => {
          committed = true;
        },
        async () => ["a.txt"],
      ),
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(DriveSourceGoneError);
    expect(error.statusCode).toBe(404);
    expect(committed).toBe(false);
    // The refresh of the source trashes the row the Drive no longer has.
    expect(refreshed).toEqual([["a.txt"]]);
  });

  test("a missing source whose expected rows are all ignored still renames in Files", async () => {
    const { refreshed } = setup();
    await withWrite((drive) =>
      drive.apply([
        { kind: "write", path: "somic.runtime.json", bytes: bytes(JSON.stringify({ ignore: ["node_modules/"] })) },
      ]),
    );
    let committed = false;
    await withWrite((drive) =>
      drive.renameThen(
        "node_modules",
        "deps",
        async () => {
          committed = true;
        },
        async () => ["node_modules/x.js"],
      ),
    );
    expect(committed).toBe(true);
    expect(refreshed.at(-1)).toEqual(["deps", "node_modules"]);
  });

  test("a symlink, .studio/, .. and an absolute path are refused with nothing written", async () => {
    const { fake } = setup();
    fake.plantSymlink(PROJECT, "auth");
    for (const path of ["auth/token.json", ".studio/preview", "../other/x", "/etc/passwd"]) {
      await expect(
        withWrite((drive) => drive.apply([{ kind: "write", path, bytes: bytes("evil") }])),
      ).rejects.toBeInstanceOf(PathRefusedError);
    }
    expect(fake.paths(PROJECT)).toEqual(["auth"]);
    expect(fake.state.openLeases).toBe(0);
  });

  test("restore over an existing Drive path is the existing 409", async () => {
    const { fake } = setup();
    await withWrite((drive) => drive.apply([{ kind: "write", path: "a.txt", bytes: bytes("drive") }]));
    const error = await withWrite((drive) =>
      drive.apply([{ kind: "write", path: "a.txt", bytes: bytes("files"), exclusive: true }]),
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(DrivePathExistsError);
    expect(error.code).toBe(DRIVE_PATH_EXISTS_CODE);
    expect(error.statusCode).toBe(409);
    expect(text(fake.fileBytes(PROJECT, "a.txt"))).toBe("drive");
  });

  test("a failed refresh does not fail the write and still releases the lease", async () => {
    const { fake, published } = setup({ failRefresh: true });
    await withWrite((drive) => drive.apply([{ kind: "write", path: "a.txt", bytes: bytes("x") }]));
    expect(text(fake.fileBytes(PROJECT, "a.txt"))).toBe("x");
    expect(fake.state.openLeases).toBe(0);
    expect(published).toEqual([{ projectId: PROJECT, paths: ["a.txt"] }]);
  });

  // The mirror refresh announces only rows it changed, and a Files write already
  // changed its own row, so a teammate's open Files page never heard a rename.
  test("every Files write announces the paths it touched: rename, move and delete included", async () => {
    const { published } = setup();
    await withWrite((drive) => drive.apply([{ kind: "write", path: "logo.png", bytes: bytes("png") }]));
    await withWrite((drive) =>
      drive.renameThen(
        "logo.png",
        "brand.png",
        async () => {},
        async () => [],
      ),
    );
    await withWrite((drive) => drive.apply([{ kind: "make_directory", path: "docs" }]));
    await withWrite((drive) => drive.apply([{ kind: "rename", from: "brand.png", to: "docs/brand.png" }]));
    await withWrite((drive) => drive.apply([{ kind: "delete", paths: ["docs/brand.png"] }]));
    await withWrite(async () => {});
    expect(published).toEqual([
      { projectId: PROJECT, paths: ["logo.png"] },
      { projectId: PROJECT, paths: ["brand.png", "logo.png"] },
      { projectId: PROJECT, paths: ["docs"] },
      { projectId: PROJECT, paths: ["brand.png", "docs/brand.png"] },
      { projectId: PROJECT, paths: ["docs/brand.png"] },
    ]);
  });
});

describe("folder delete", () => {
  async function seed(drive: FilesDriveWrite, paths: string[]) {
    await drive.apply(paths.map((path) => ({ kind: "write" as const, path, bytes: bytes(path) })));
  }

  test("removes exactly the trashed rows' paths and only folders left empty", async () => {
    const { fake } = setup();
    await withWrite(async (drive) => {
      await seed(drive, ["site/a/one.txt", "site/b/two.txt", "site/b/drive-only.txt", "keep.txt"]);
      await drive.apply([{ kind: "delete", paths: ["site/a/one.txt", "site/b/two.txt"], folder: "site" }]);
    });
    expect(fake.paths(PROJECT)).toEqual(["keep.txt", "site", "site/b", "site/b/drive-only.txt"]);
  });

  test("removes the whole folder when every file had a row", async () => {
    const { fake } = setup();
    await withWrite(async (drive) => {
      await seed(drive, ["site/a/one.txt", "site/two.txt"]);
      await drive.apply([{ kind: "delete", paths: ["site/a/one.txt", "site/two.txt"], folder: "site" }]);
    });
    expect(fake.paths(PROJECT)).toEqual([]);
  });

  test("rows under an ignored path change the store only; the Drive's node_modules survives", async () => {
    const { fake } = setup();
    await withWrite(async (drive) => {
      await seed(drive, ["somic.runtime.json", "app/node_modules/x/index.js", "app/src/a.ts"]);
    });
    await fake.access.open({ projectId: PROJECT, reason: "files_write" }).then(async (lease) => {
      await lease.writeFile("somic.runtime.json", bytes(JSON.stringify({ ignore: ["node_modules/"] })));
      await lease.release();
    });
    await withWrite((drive) =>
      drive.apply([{ kind: "delete", paths: ["app/node_modules/x/index.js", "app/src/a.ts"], folder: "app" }]),
    );
    expect(fake.paths(PROJECT)).toContain("app/node_modules/x/index.js");
    expect(fake.paths(PROJECT)).not.toContain("app/src/a.ts");
  });

  test("emptied folder candidates stay inside the deleted folder, deepest first", () => {
    expect(emptiedFolderCandidates("a", ["a/b/c/d.txt", "a/e.txt", "z/y.txt"])).toEqual(["a/b/c", "a/b", "a"]);
  });
});

describe("streamed stored bytes", () => {
  const headers: Array<{ text: string; mode: number; leftBehind: boolean }> = [];
  /**
   * Runs the real fetch script with a `curl` shim: the shim records the header
   * file it was handed (content and mode), and the bytes land on the fake Drive.
   */
  function streamInto(leaseOf: () => ProjectDriveLease, content: string, fake: ReturnType<typeof setup>["fake"]) {
    fake.state.runAsApp = async (command) => {
      const work = mkdtempSync(join(tmpdir(), "stream-fetch-"));
      try {
        const tempRoot = join(work, "tmp");
        mkdirSync(tempRoot);
        const shim = join(work, "bin");
        mkdirSync(shim);
        writeFileSync(
          join(shim, "curl"),
          `#!/bin/sh\nout=""; hdr=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; @*) hdr="\${1#@}" ;; esac; shift; done\ncp "$hdr" "${work}/seen"; stat -f %Lp "$hdr" > "${work}/mode" 2>/dev/null || stat -c %a "$hdr" > "${work}/mode"; printf %s "${content}" > "${work}/out"; mkdir -p "$(dirname "$out")"; : > "$out"\n`,
        );
        chmodSync(join(shim, "curl"), 0o755);
        const env = { ...command.env, TMPDIR: tempRoot, PATH: `${shim}:/usr/bin:/bin` };
        const proc = Bun.spawn([command.cmd, ...command.args], { cwd: work, env, stdout: "pipe", stderr: "pipe" });
        const exitCode = await proc.exited;
        if (exitCode !== 0) return { exitCode, stdout: "", stderr: await new Response(proc.stderr).text() };
        headers.push({
          text: readFileSync(join(work, "seen"), "utf8"),
          mode: Number.parseInt(readFileSync(join(work, "mode"), "utf8").trim(), 8),
          leftBehind: readdirSync(tempRoot).length > 0,
        });
        const out = command.args[3];
        if (!out) throw new Error("no output path");
        await leaseOf().writeFile(out, new Uint8Array(readFileSync(join(work, "out"))));
        return { exitCode: 0, stdout: "", stderr: "" };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
  }

  test("the VM pulls the bytes with no stdin, the token only in a private temp header file, then renames", async () => {
    const { fake, refreshed } = setup();
    let lease: ProjectDriveLease | null = null;
    streamInto(() => lease as unknown as ProjectDriveLease, "big bytes", fake);
    await withWrite(async (drive) => {
      lease = drive.lease;
      await drive.apply([
        { kind: "write_stored", path: "uploads/big.bin", fileId: "f1", storageKey: "k/v1", sizeBytes: 9 },
      ]);
    });
    expect(text(fake.fileBytes(PROJECT, "uploads/big.bin"))).toBe("big bytes");
    // Nothing of the token header ever touches the Drive.
    expect(fake.paths(PROJECT)).toEqual(["uploads", "uploads/big.bin"]);
    expect(refreshed).toEqual([["uploads/big.bin"]]);
    const command = fake.state.commands[0]?.input;
    expect(command?.args.join(" ")).not.toContain("sbx_");
    expect(command?.env?.TMPDIR).toBe((lease as unknown as ProjectDriveLease).tempRoot);
    const header = headers.at(-1);
    expect(header?.mode).toBe(0o600);
    expect(header?.leftBehind).toBe(false);
    const token = (header?.text ?? "").replace(/^Authorization: Bearer /, "").trim();
    expect(command?.args.join(" ")).not.toContain(token);
    const scope = validateSandboxTokenWithScope(token, "project.files.stream");
    expect(JSON.parse(scope?.runScope ?? "{}")).toEqual({
      projectId: PROJECT,
      fileId: "f1",
      storageKey: "k/v1",
      sizeBytes: 9,
    });
  });

  test("an exclusive streamed restore over an existing path is refused and leaves no temp file", async () => {
    const { fake } = setup();
    let lease: ProjectDriveLease | null = null;
    streamInto(() => lease as unknown as ProjectDriveLease, "stored", fake);
    await withWrite((drive) => drive.apply([{ kind: "write", path: "a.bin", bytes: bytes("drive") }]));
    await expect(
      withWrite(async (drive) => {
        lease = drive.lease;
        await drive.apply([
          { kind: "write_stored", path: "a.bin", fileId: "f1", storageKey: "k", sizeBytes: 6, exclusive: true },
        ]);
      }),
    ).rejects.toBeInstanceOf(DrivePathExistsError);
    expect(fake.paths(PROJECT)).toEqual(["a.bin"]);
    expect(text(fake.fileBytes(PROJECT, "a.bin"))).toBe("drive");
  });

  // Importers used to pick a name from Files and write with replace: a
  // Drive-only file (an agent's file Files never lists) was silently replaced.
  test("an import lands under the next free name and never replaces a Drive-only file", async () => {
    const { fake, refreshed } = setup();
    let lease: ProjectDriveLease | null = null;
    streamInto(() => lease as unknown as ProjectDriveLease, "imported", fake);
    await withWrite((drive) => drive.apply([{ kind: "write", path: "docs/logo.png", bytes: bytes("agent") }]));
    let name = "";
    await withWrite(async (drive) => {
      lease = drive.lease;
      const file = { fileId: "f1", storageKey: "k", sizeBytes: 8 };
      name = await drive.writeStoredUnderFreeName(file, { folder: "docs", name: "logo.png", taken: ["LOGO (1).png"] });
    });
    expect(name).toBe("logo (2).png");
    expect(text(fake.fileBytes(PROJECT, "docs/logo.png"))).toBe("agent");
    expect(text(fake.fileBytes(PROJECT, "docs/logo (2).png"))).toBe("imported");
    expect(fake.paths(PROJECT).filter((path) => path.includes(".somic-stream-"))).toEqual([]);
    expect(refreshed.at(-1)).toEqual(["docs/logo (2).png"]);
  });

  test("an import named like a rename outcome is still placed and mirrored", async () => {
    const { fake, refreshed } = setup();
    let lease: ProjectDriveLease | null = null;
    streamInto(() => lease as unknown as ProjectDriveLease, "imported", fake);
    let name = "";
    await withWrite(async (drive) => {
      lease = drive.lease;
      name = await drive.writeStoredUnderFreeName(
        { fileId: "f1", storageKey: "k", sizeBytes: 8 },
        { folder: null, name: "absent", taken: [] },
      );
    });
    expect(name).toBe("absent");
    expect(text(fake.fileBytes(PROJECT, "absent"))).toBe("imported");
    expect(refreshed.at(-1)).toEqual(["absent"]);
  });

  test("large in-memory bytes are never sent inline", async () => {
    setup();
    const big = new Uint8Array(DRIVE_INLINE_WRITE_MAX_BYTES + 1);
    await expect(withWrite((drive) => drive.apply([{ kind: "write", path: "big.bin", bytes: big }]))).rejects.toThrow(
      "stream it from storage",
    );
  });

  test("a streamed file's temp name never grows with the file's own name", async () => {
    const { fake } = setup();
    const longName = `${"n".repeat(230)}.bin`;
    await withWrite((drive) =>
      drive.apply([{ kind: "write_stored", path: `docs/${longName}`, fileId: "f1", storageKey: "k", sizeBytes: 1 }]),
    ).catch(() => undefined);
    const temp = String(fake.state.commands[0]?.input.args[3]);
    expect(temp).toMatch(/^docs\/\.somic-stream-[0-9a-f-]{36}\.part$/);
  });

  test("a failed fetch leaves no temp file and fails the write", async () => {
    const { fake } = setup();
    fake.state.runAsApp = async () => ({ exitCode: 22, stdout: "", stderr: "404" });
    await expect(
      withWrite((drive) =>
        drive.apply([{ kind: "write_stored", path: "a.bin", fileId: "f1", storageKey: "k", sizeBytes: 1 }]),
      ),
    ).rejects.toThrow("exit 22");
    expect(fake.paths(PROJECT)).toEqual([]);
  });
});

describe("copying a folder from the Drive into Files", () => {
  const refreshed = (overrides: Partial<FilesMirrorRefreshResult> = {}): FilesMirrorRefreshResult => ({
    status: "refreshed",
    complete: true,
    trashSkipped: false,
    writtenPaths: [],
    trashedPaths: [],
    stalePaths: [],
    tooLargePaths: [],
    notOnDrivePaths: [],
    conflictPaths: [],
    skippedPaths: [],
    unreadablePaths: [],
    ignoreWarnings: [],
    ignoreUsable: true,
    ...overrides,
  });

  test("refreshes exactly that folder and releases its lease", async () => {
    const { fake, refreshed: calls } = setup({ refreshResult: refreshed() });

    expect(await copyFolderFromDriveIntoFiles(PROJECT, "out")).toBe(true);
    expect(calls).toEqual([["out"]]);
    expect(fake.state.openLeases).toBe(0);
  });

  test("a project whose Files are its truth copies nothing", async () => {
    expect(await copyFolderFromDriveIntoFiles(PROJECT, "out")).toBe(false);
    const { refreshed: calls } = setup({ onDrive: [OTHER] });
    expect(await copyFolderFromDriveIntoFiles(PROJECT, "out")).toBe(false);
    setup({ refreshResult: refreshed({ status: "not_bootstrapped" }) });
    expect(await copyFolderFromDriveIntoFiles(PROJECT, "out")).toBe(false);
    expect(calls).toEqual([]);
  });

  const none = { unreadable: [], tooLarge: [], caseTwins: [], unsafeNames: [], changing: [] };
  test.each([
    ["a capped listing", refreshed({ complete: false }), none],
    ["a concurrent writer", refreshed({ conflictPaths: ["out/a.css"] }), { ...none, changing: ["out/a.css"] }],
    ["a case-only twin", refreshed({ skippedPaths: ["out/App.js"] }), { ...none, caseTwins: ["out/App.js"] }],
    [
      "a backslash in a name",
      refreshed({ skippedPaths: ["out/a\\b.png"] }),
      { ...none, unsafeNames: ["out/a\\b.png"] },
    ],
    [
      "an over-cap file Files holds an old version of",
      refreshed({ stalePaths: ["out/v.mp4"] }),
      { ...none, tooLarge: ["out/v.mp4"] },
    ],
    [
      "an over-cap file Files has no row for",
      refreshed({ tooLargePaths: ["out/big.bin"] }),
      { ...none, tooLarge: ["out/big.bin"] },
    ],
    [
      "an unreadable file and folder",
      refreshed({ complete: false, unreadablePaths: ["out/.well-known/", "out/x.js"] }),
      { ...none, unreadable: ["out/.well-known/", "out/x.js"] },
    ],
  ] as const)("%s leaves Files behind the Drive, so the copy throws and names the files by reason", async (_name, result, leftBehind) => {
    const { fake } = setup({ refreshResult: result });

    const copy = copyFolderFromDriveIntoFiles(PROJECT, "out");

    await expect(copy).rejects.toBeInstanceOf(DriveFolderCopyIncompleteError);
    await expect(copy).rejects.toMatchObject({ folder: "out", leftBehind });
    expect(fake.state.openLeases).toBe(0);
  });

  test("a Files save still owed to the Drive is newer than the Drive, so the copy succeeds", async () => {
    setup({ refreshResult: refreshed({ notOnDrivePaths: ["out/hero.png"] }) });

    expect(await copyFolderFromDriveIntoFiles(PROJECT, "out")).toBe(true);
  });

  test("a refresh that reports nothing is not proof of a whole copy", async () => {
    setup();

    await expect(copyFolderFromDriveIntoFiles(PROJECT, "out")).rejects.toBeInstanceOf(DriveFolderCopyIncompleteError);
  });

  test("a failed refresh still releases its lease", async () => {
    const { fake } = setup({ failRefresh: true });

    await expect(copyFolderFromDriveIntoFiles(PROJECT, "out")).rejects.toThrow("refresh failed");
    expect(fake.state.openLeases).toBe(0);
  });
});

describe("placeStagedIfUnchanged", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const stage = (drive: FilesDriveWrite, path: string, value: string) =>
    drive.stageBytes({ path, bytes: bytes(value), teamId: "team-1", storage: {} as StorageDriver });

  test("keeps another chat's write that landed on the staged file during the swap beside the page, in Files", async () => {
    const { fake, refreshed } = setup();
    const open = fake.access.open;
    fake.access.open = async (input) => {
      const lease = await open(input);
      lease.replaceIfUnchanged = async () => "changed_temp_kept";
      return lease;
    };
    const plant = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
    // More taken names than an importer would try: their write still finds a free one.
    for (let n = 1; n <= 25; n++) await plant.writeFile(`site/index (${n}).html`, bytes("someone else's"));
    await plant.release();
    let temp = "";
    await withWrite(async (drive) => {
      // The staged temp now holds the other chat's write.
      temp = await stage(drive, "site/index.html", "theirs, landed mid-swap");
      expect(await drive.placeStagedIfUnchanged(temp, "site/index.html", sha256("read"))).toBe("changed");
    });
    expect(fake.fileBytes(PROJECT, temp)).toBeNull();
    expect(text(fake.fileBytes(PROJECT, "site/index (26).html"))).toBe("theirs, landed mid-swap");
    expect(text(fake.fileBytes(PROJECT, "site/index (1).html"))).toBe("someone else's");
    expect(refreshed.flat()).toContain("site/index (26).html");
  });

  test("a replace whose answer was lost and left no temp reports a refusal, never a stranded write", async () => {
    const { fake, refreshed } = setup();
    const open = fake.access.open;
    fake.access.open = async (input) => {
      const lease = await open(input);
      // The command finished the replace (its temp is gone) but its answer never came back.
      lease.replaceIfUnchanged = async (from) => {
        await lease.remove(from);
        return "changed_temp_kept";
      };
      return lease;
    };
    const logged: string[] = [];
    // CI runs with LOG_LEVEL=error; this test asserts a warn line, so it sets its own level.
    const restoreLogLevel = overrideLogLevelForTest("warn");
    const stderr = spyOn(process.stderr, "write").mockImplementation((line) => {
      logged.push(String(line));
      return true;
    });
    try {
      await withWrite(async (drive) => {
        const temp = await stage(drive, "site/index.html", "mine");
        expect(await drive.placeStagedIfUnchanged(temp, "site/index.html", sha256("read"))).toBe("changed");
      });
    } finally {
      stderr.mockRestore();
      restoreLogLevel();
    }
    // Nothing was moved beside the page: the folder holds no file.
    expect(fake.paths(PROJECT)).toEqual(["site"]);
    expect(refreshed.flat()).toContain("site/index.html");
    const entries = logged.map((line) => JSON.parse(line) as { level: string; msg: string });
    expect(entries.filter((entry) => entry.level === "error")).toEqual([]);
    expect(entries.map((entry) => entry.msg)).toContain(
      "A conditional Drive replace left no temp to keep; the save may have landed",
    );
  });

  test("swaps from a temp the stale-temp sweep never removes, and keeps it there when moving it beside the page fails", async () => {
    const { fake } = setup();
    let swappedFrom = "";
    const open = fake.access.open;
    fake.access.open = async (input) => {
      const lease = await open(input);
      lease.replaceIfUnchanged = async (from) => {
        swappedFrom = from;
        return "changed_temp_kept";
      };
      return lease;
    };
    // The Drive stops answering once the swap is done.
    fake.state.beforeRename = async (from) => {
      if (from === swappedFrom) throw new Error("drive unreachable");
    };
    const logged: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation((line) => {
      logged.push(String(line));
      return true;
    });
    let staged = "";
    try {
      await withWrite(async (drive) => {
        staged = await stage(drive, "site/index.html", "theirs, landed mid-swap");
        await expect(drive.placeStagedIfUnchanged(staged, "site/index.html", sha256("read"))).rejects.toThrow(
          "drive unreachable",
        );
      });
    } finally {
      stderr.mockRestore();
    }
    expect(new Bun.Glob(`site/${STREAM_TEMP_NAME_PATTERN}`).match(staged)).toBe(true);
    expect(new Bun.Glob(`site/${WRITE_TEMP_NAME_PATTERN}`).match(swappedFrom)).toBe(true);
    expect(fake.fileBytes(PROJECT, staged)).toBeNull();
    expect(text(fake.fileBytes(PROJECT, swappedFrom))).toBe("theirs, landed mid-swap");
    const entries = logged.map((line) => JSON.parse(line) as { level: string; msg: string; temp?: string });
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "error",
        msg: "A concurrent Drive write could not be moved beside the page; it stays at its temp name",
        temp: swappedFrom,
      }),
    );
  });

  test.each([
    ["p", "a short page name"],
    ["p".repeat(240), "a page name at the length limit"],
  ])("keeps a mid-swap write under a name of its own when every numbered name is taken (%#: %s)", async (stem) => {
    const { fake, refreshed } = setup();
    const open = fake.access.open;
    fake.access.open = async (input) => {
      const lease = await open(input);
      lease.replaceIfUnchanged = async () => "changed_temp_kept";
      return lease;
    };
    const page = `${stem.slice(0, MAX_FILE_NAME_LENGTH - ".html".length)}.html`;
    const plant = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
    for (const name of Array.from(fileNameCandidates(page)).slice(1)) await plant.writeFile(name, bytes("taken"));
    await plant.release();
    let temp = "";
    await withWrite(async (drive) => {
      temp = await stage(drive, page, "theirs");
      expect(await drive.placeStagedIfUnchanged(temp, page, sha256("read"))).toBe("changed");
    });
    expect(fake.fileBytes(PROJECT, temp)).toBeNull();
    const kept = fake.paths(PROJECT).filter((path) => / \([0-9a-f]{8}\)\.html$/.test(path));
    expect(kept).toHaveLength(1);
    expect(kept[0]?.length ?? Infinity).toBeLessThanOrEqual(MAX_FILE_NAME_LENGTH);
    expect(text(fake.fileBytes(PROJECT, kept[0] ?? ""))).toBe("theirs");
    expect(refreshed.flat()).toContain(kept[0] ?? "");
  });

  test("places a page the ignore setting keeps off the Drive, and refuses a page another chat deleted", async () => {
    const { fake, refreshed } = setup();
    const lease = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
    await lease.writeFile("somic.runtime.json", bytes(JSON.stringify({ ignore: ["drafts/"] })));
    await lease.release();
    await withWrite(async (drive) => {
      const ignored = await stage(drive, "drafts/page.html", "mine");
      expect(await drive.placeStagedIfUnchanged(ignored, "drafts/page.html", sha256("read"))).toBe("renamed");
      const deleted = await stage(drive, "page.html", "mine");
      expect(await drive.placeStagedIfUnchanged(deleted, "page.html", sha256("read"))).toBe("changed");
      expect(fake.fileBytes(PROJECT, deleted)).toBeNull();
    });
    expect(text(fake.fileBytes(PROJECT, "drafts/page.html"))).toBe("mine");
    expect(fake.fileBytes(PROJECT, "page.html")).toBeNull();
    // Files learns the page is gone instead of keeping a copy the Drive no longer has.
    expect(refreshed.flat()).toContain("page.html");
  });

  test("an ignored page lands over a different Drive copy, which Files never shows, so a refusal could never clear", async () => {
    const { fake } = setup();
    const theirs = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
    await theirs.writeFile("somic.runtime.json", bytes(JSON.stringify({ ignore: ["dist/"] })));
    // An agent rebuilt the page on the Drive; the mirror never brings it into Files.
    await theirs.writeFile("dist/index.html", bytes("rebuilt by an agent"));
    await theirs.release();
    let temp = "";
    await withWrite(async (drive) => {
      temp = await stage(drive, "dist/index.html", "mine");
      expect(await drive.placeStagedIfUnchanged(temp, "dist/index.html", sha256("read"))).toBe("renamed");
    });
    expect(text(fake.fileBytes(PROJECT, "dist/index.html"))).toBe("mine");
    expect(fake.fileBytes(PROJECT, temp)).toBeNull();
    expect(fake.paths(PROJECT).filter((path) => path.startsWith("dist/"))).toEqual(["dist/index.html"]);
  });
});
