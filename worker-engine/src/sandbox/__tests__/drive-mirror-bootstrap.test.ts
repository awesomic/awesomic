import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES } from "@/agent/workspace-file-limits.ts";
import { StoredFileStreamError } from "@/project-files/drive-stored-file-fetch.ts";
import {
  copyOwedFilesToDrive,
  DRIVE_BOOTSTRAP_PENDING,
  DRIVE_BOOTSTRAP_PENDING_MESSAGE,
  type DriveBootstrapDeps,
  DriveBootstrapPendingError,
  type DriveBootstrapRow,
  ensureDriveBootstrapped,
  NO_OFF_DRIVE_CHANGES,
  type OffDriveChanges,
  type OwedCopyDeps,
  oldCacheDriveName,
} from "../drive-mirror-bootstrap.ts";
import { PROJECT_DRIVE_LEASE_REASONS, VmUnavailableError } from "../project-drive-access.ts";
import { createFakeProjectDriveAccess } from "./fake-project-drive-access.ts";

const enc = (text: string) => new TextEncoder().encode(text);
const MIB = 1024 * 1024;

/** Fixture F6: an existing project with binaries, dotfiles, a huge file, `.git/`, a WAL database and ignored rows. */
const F6: Record<string, { text: string; size?: number }> = {
  "somic.runtime.json": { text: JSON.stringify({ ignore: ["secret-cache/", ".git/", "*-wal", "*-shm"] }) },
  "logo.png": { text: "\x89PNG binary" },
  ".env.example": { text: "KEY=" },
  "video/master.mov": { text: "huge", size: 600 * MIB },
  ".git/HEAD": { text: "ref: refs/heads/main" },
  ".git/objects/ab/cdef": { text: "object" },
  "app.db": { text: "sqlite" },
  "app.db-wal": { text: "wal" },
  "app.db-shm": { text: "shm" },
  "secret-cache/blob.bin": { text: "user-ignored" },
  "node_modules/react/index.js": { text: "junk row from before PR 0" },
};

async function setup(options: { projectId?: string; driveId?: string } = {}) {
  const projectId = options.projectId ?? crypto.randomUUID();
  const fake = createFakeProjectDriveAccess({ driveId: options.driveId ?? "drive_new" });
  const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh });
  const rows: DriveBootstrapRow[] = Object.entries(F6).map(([path, file], index) => ({
    fileId: `f${index}`,
    versionId: `v${index}`,
    path,
    sizeBytes: file.size ?? enc(file.text).byteLength,
    checksum: createHash("sha256").update(file.text).digest("hex"),
  }));
  const streamed: string[] = [];
  const deleted: string[] = [];
  const skipped: string[] = [];
  const state = {
    failAfter: Number.POSITIVE_INFINITY,
    deleteFails: false,
    now: 0,
    admitted: 0,
    offDrive: NO_OFF_DRIVE_CHANGES as OffDriveChanges,
  };
  const deps: DriveBootstrapDeps = {
    access: fake.access,
    listFilesRows: async () => rows.map((row) => ({ ...row })),
    listFolderPaths: async () => [],
    readOffDriveChanges: async () => state.offDrive,
    recordOwedRows: async (_projectId, rows) => {
      skipped.push(...rows.map((row) => row.path));
    },
    streamToDrive: async ({ lease: held, row, replace }) => {
      if (streamed.length >= state.failAfter) throw new VmUnavailableError();
      streamed.push(row.path);
      return held.writeFile(row.path, enc(F6[row.path]?.text ?? "x"), { exclusive: replace !== true });
    },
    withLock: async (_projectId, _waitMs, fn) => fn(),
    deleteDriveByName: async (name) => {
      if (state.deleteFails) throw new Error("drive api down");
      deleted.push(name);
      return "deleted";
    },
    now: () => state.now,
  };
  const run = () => ensureDriveBootstrapped({ lease, deps, waitMs: 1000 });
  return { projectId, fake, lease, deps, rows, streamed, deleted, skipped, state, run };
}

describe("Files-to-Drive bootstrap", () => {
  test("copies everything except the project's own ignore entries, exactly as written; a big upload is owed", async () => {
    const { projectId, fake, run, deleted, skipped } = await setup();
    expect(await run()).toBe("bootstrapped");
    // The config names secret-cache/, .git/ and the WAL pair; node_modules/ it does not name, so it goes.
    expect(fake.paths(projectId).filter((path) => !path.endsWith("/") && F6[path])).toEqual(
      [".env.example", "app.db", "logo.png", "node_modules/react/index.js", "somic.runtime.json"].sort(),
    );
    // The 600 MiB upload never holds the turn: it is owed to the Drive (Files keeps it) and copied in the background.
    expect(skipped).toEqual(["video/master.mov"]);
    expect(await fake.access.readBootstrappedDriveId(projectId)).toBe("drive_new");
    expect(deleted).toEqual([oldCacheDriveName(projectId)]);
    expect(deleted[0]).toBe(`proj-${projectId}`);
  });

  test("an empty Files folder is made on the Drive; an ignored one is not", async () => {
    const { projectId, fake, lease, run, deps } = await setup();
    deps.listFolderPaths = async () => ["empty", "docs/drafts", "secret-cache/sub", "node_modules"];
    const made: string[] = [];
    const makeDirectory = lease.makeDirectory.bind(lease);
    lease.makeDirectory = async (path) => {
      made.push(path);
      return makeDirectory(path);
    };
    expect(await run()).toBe("bootstrapped");
    // node_modules/ holds a copied file, so only the empty folders need their own mkdir.
    expect(made).toEqual(["empty", "docs/drafts"]);
    expect(fake.paths(projectId)).toEqual(expect.arrayContaining(["empty", "docs", "docs/drafts"]));
    expect(fake.paths(projectId).some((path) => path.startsWith("secret-cache/"))).toBe(false);
  });

  test("parallel copy lanes copy every missing file once; a failure stops the rest and every lane settles first", async () => {
    const ok = await setup();
    let inFlight = 0;
    let peak = 0;
    const stream = ok.deps.streamToDrive;
    ok.deps.streamToDrive = async (input) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(1);
      try {
        return await stream(input);
      } finally {
        inFlight--;
      }
    };
    ok.deps.copyConcurrency = 3;
    expect(await ok.run()).toBe("bootstrapped");
    expect(peak).toBe(3);
    expect(new Set(ok.streamed).size).toBe(ok.streamed.length);

    const failing = await setup();
    failing.deps.copyConcurrency = 4;
    failing.state.failAfter = 3;
    let settledLanes = 0;
    const failStream = failing.deps.streamToDrive;
    failing.deps.streamToDrive = async (input) => {
      try {
        await Bun.sleep(1);
        return await failStream(input);
      } finally {
        settledLanes++;
      }
    };
    await expect(failing.run()).rejects.toBeInstanceOf(VmUnavailableError);
    const lanesAtReject = settledLanes;
    await Bun.sleep(10);
    expect(settledLanes).toBe(lanesAtReject);
    expect(await failing.fake.access.readBootstrappedDriveId(failing.projectId)).toBe(null);
  });

  test("back on its Drive, Files wins only on rows it changed or trashed off the Drive", async () => {
    const { projectId, fake, lease, run, state } = await setup();
    state.offDrive = {
      changedPaths: new Set(["app.db"]),
      trashedPaths: new Set(["removed-in-files.txt"]),
      mirrorIncomplete: false,
      left: true,
    };
    // Left on the Drive from before the project ran off it; Files changed meanwhile.
    await lease.writeFile("app.db", enc("stale bytes on the Drive"));
    await lease.writeFile("removed-in-files.txt", enc("deleted while off the Drive"));
    await lease.writeFile(".git/objects/zz/live", enc("history only the Drive has"));
    await lease.writeFile("app.db-wal", enc("live sidecar"));
    await lease.writeFile("node_modules/x/index.js", enc("installed"));
    expect(await run()).toBe("bootstrapped");
    const text = (path: string) => new TextDecoder().decode(fake.fileBytes(projectId, path) ?? new Uint8Array());
    expect(text("app.db")).toBe("sqlite");
    expect(fake.paths(projectId)).not.toContain("removed-in-files.txt");
    // Never on what the config hides (git history, live SQLite sidecars), nor on Drive files Files never held.
    expect(text(".git/objects/zz/live")).toBe("history only the Drive has");
    expect(text("app.db-wal")).toBe("live sidecar");
    expect(text("node_modules/x/index.js")).toBe("installed");
  });

  test("the return keeps Drive files Files never held and Drive bytes Files did not change off the Drive", async () => {
    const { projectId, fake, lease, run, state } = await setup();
    state.offDrive = { changedPaths: new Set(), trashedPaths: new Set(), mirrorIncomplete: false, left: true };
    // A build's output the turn-end mirror never saw, an over-cap render.
    await lease.writeFile("dist/out.js", enc("built in the background"));
    await lease.writeFile("renders/big.mp4", enc("over the Files cap"));
    // Drive bytes newer than Files: the agent rewrote it after the last mirror.
    await lease.writeFile("app.db", enc("the agent's newer bytes"));
    expect(await run()).toBe("bootstrapped");
    const text = (path: string) => new TextDecoder().decode(fake.fileBytes(projectId, path) ?? new Uint8Array());
    expect(text("dist/out.js")).toBe("built in the background");
    expect(text("renders/big.mp4")).toBe("over the Files cap");
    expect(text("app.db")).toBe("the agent's newer bytes");
  });

  test("a stale row never overwrites the Drive; a large file Files changed off the Drive does", async () => {
    const { projectId, fake, lease, rows, run, state } = await setup();
    const stale = rows.find((row) => row.path === "logo.png");
    if (stale) stale.stale = true;
    state.offDrive = {
      changedPaths: new Set(["logo.png", "video/master.mov"]),
      trashedPaths: new Set(),
      mirrorIncomplete: false,
      left: true,
    };
    await lease.writeFile("logo.png", enc("newer over-cap bytes only the Drive has"));
    await lease.writeFile("video/master.mov", enc("the old master"));
    expect(await run()).toBe("bootstrapped");
    const text = (path: string) => new TextDecoder().decode(fake.fileBytes(projectId, path) ?? new Uint8Array());
    expect(text("logo.png")).toBe("newer over-cap bytes only the Drive has");
    // The user's 600 MiB upload made off the Drive streams onto it like any other file.
    expect(text("video/master.mov")).toBe("huge");
  });

  test("an incomplete mirror still removes what Files trashed off the Drive", async () => {
    const { projectId, fake, lease, run, state } = await setup();
    state.offDrive = {
      changedPaths: new Set(),
      trashedPaths: new Set(["removed-in-files.txt"]),
      mirrorIncomplete: true,
      left: true,
    };
    await lease.writeFile("removed-in-files.txt", enc("trashed by the user while off the Drive"));
    await lease.writeFile("never-mirrored.txt", enc("a Drive file the capped scan missed"));
    expect(await run()).toBe("bootstrapped");
    expect(fake.paths(projectId)).not.toContain("removed-in-files.txt");
    expect(fake.paths(projectId)).toContain("never-mirrored.txt");
  });

  test("a file Files moved off the Drive leaves its old Drive path; never after a capped scan", async () => {
    for (const mirrorIncomplete of [false, true]) {
      const { projectId, fake, lease, rows, run, state } = await setup();
      const moved = rows.find((row) => row.path === "logo.png");
      if (moved) moved.path = "brand/logo.png";
      state.offDrive = { changedPaths: new Set(), trashedPaths: new Set(), mirrorIncomplete, left: true };
      await lease.writeFile("logo.png", enc(F6["logo.png"]?.text ?? ""));
      await lease.writeFile("copy-of-env.txt", enc("not moved: no Files row arrives with these bytes"));
      expect(await run()).toBe("bootstrapped");
      expect(fake.paths(projectId)).toContain("brand/logo.png");
      expect(fake.paths(projectId).includes("logo.png")).toBe(mirrorIncomplete);
      expect(fake.paths(projectId)).toContain("copy-of-env.txt");
    }
  });

  test("while Files may lag the Drive, a Drive file with no Files row is never inferred moved away", async () => {
    const { projectId, fake, lease, rows, run, state } = await setup();
    const moved = rows.find((row) => row.path === "logo.png");
    if (moved) moved.path = "brand/logo.png";
    state.offDrive = {
      changedPaths: new Set(),
      trashedPaths: new Set(),
      mirrorIncomplete: false,
      left: true,
      refreshPending: true,
    };
    await lease.writeFile("logo.png", enc(F6["logo.png"]?.text ?? ""));
    expect(await run()).toBe("bootstrapped");
    expect(fake.paths(projectId)).toEqual(expect.arrayContaining(["brand/logo.png", "logo.png"]));
  });

  test("a Files-wins overwrite that fails keeps the bootstrap pending instead of marking it done", async () => {
    const { projectId, lease, deps, run, state, skipped } = await setup();
    state.offDrive = {
      changedPaths: new Set(["app.db"]),
      trashedPaths: new Set(),
      mirrorIncomplete: false,
      left: true,
    };
    await lease.writeFile("app.db", enc("stale bytes on the Drive"));
    const stream = deps.streamToDrive;
    deps.streamToDrive = async (input) => {
      if (input.replace) throw new Error("stored file stream failed (exit 23)");
      return stream(input);
    };
    await expect(run()).rejects.toBeInstanceOf(DriveBootstrapPendingError);
    expect(await deps.access.readBootstrappedDriveId(projectId)).toBe(null);
    expect(skipped).not.toContain("app.db");
  });

  test("the Drive is listed metadata first; only the candidates are hashed", async () => {
    const { lease, rows, run, state } = await setup();
    const moved = rows.find((row) => row.path === "logo.png");
    if (moved) moved.path = "brand/logo.png";
    state.offDrive = {
      changedPaths: new Set(["app.db"]),
      trashedPaths: new Set(),
      mirrorIncomplete: false,
      left: true,
    };
    await lease.writeFile("app.db", enc("sqlit!"));
    await lease.writeFile("logo.png", enc(F6["logo.png"]?.text ?? ""));
    await lease.writeFile("node_modules/x/index.js", enc("installed"));
    const scans: Array<{ paths?: readonly string[]; hashMaxBytes: number; signal?: AbortSignal }> = [];
    const scan = lease.scan.bind(lease);
    lease.scan = async (input) => {
      scans.push(input);
      return scan(input);
    };
    expect(await run()).toBe("bootstrapped");
    expect(scans[0]?.hashMaxBytes).toBe(-1);
    expect(scans[0]?.signal).toBeDefined();
    expect([...(scans[1]?.paths ?? [])].sort()).toEqual(["app.db", "logo.png"]);
    expect(scans).toHaveLength(2);
  });

  test("a Drive listing that runs out of time is a pending bootstrap, not a failed attach", async () => {
    const { projectId, lease, deps, run } = await setup();
    lease.scan = async (input) => {
      const reason = new DOMException("The operation timed out.", "TimeoutError");
      const timedOut = AbortSignal.abort(reason);
      // The listing's own signal fired: what the VM command reports is a plain error.
      Object.defineProperty(input.signal ?? {}, "aborted", { value: timedOut.aborted });
      throw new Error("command aborted");
    };
    await expect(run()).rejects.toBeInstanceOf(DriveBootstrapPendingError);
    expect(await deps.access.readBootstrappedDriveId(projectId)).toBe(null);
  });

  test("the config replaces the Drive's copy only when Files changed it off the Drive", async () => {
    for (const changed of [false, true]) {
      const { projectId, fake, lease, run, state } = await setup();
      state.offDrive = {
        changedPaths: new Set(changed ? ["somic.runtime.json"] : []),
        trashedPaths: new Set(),
        mirrorIncomplete: false,
        left: true,
      };
      await lease.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: ["agent-edited/"] })));
      expect(await run()).toBe("bootstrapped");
      const config = new TextDecoder().decode(fake.fileBytes(projectId, "somic.runtime.json") ?? new Uint8Array());
      expect(config.includes("agent-edited/")).toBe(!changed);
    }
  });

  test("a project that never left its Drive is not reconciled again", async () => {
    const { projectId, fake, lease, run } = await setup();
    expect(await run()).toBe("bootstrapped");
    await lease.writeFile("app.db", enc("the agent's newer bytes"));
    expect(await run()).toBe("ready");
    expect(new TextDecoder().decode(fake.fileBytes(projectId, "app.db") ?? new Uint8Array())).toBe(
      "the agent's newer bytes",
    );
  });

  test("one file the Drive cannot take stays owed; the bootstrap copies the rest and finishes", async () => {
    const { projectId, fake, deps, run, skipped } = await setup();
    const stream = deps.streamToDrive;
    deps.streamToDrive = async (input) => {
      if (input.row.path === "logo.png") throw new Error("stored file stream failed (exit 23)");
      return stream(input);
    };
    expect(await run()).toBe("bootstrapped");
    expect(await fake.access.readBootstrappedDriveId(projectId)).toBe("drive_new");
    expect(fake.paths(projectId)).not.toContain("logo.png");
    expect(fake.paths(projectId)).toContain(".env.example");
    // Recorded before the bootstrap is marked done, so the mirror keeps it in Files.
    expect(skipped).toEqual(["video/master.mov", "logo.png"]);

    // A VM that stops answering is a failed run, not a skipped file: nothing is marked done.
    const gone = await setup();
    gone.deps.streamToDrive = async () => {
      throw new Error("socket hang up");
    };
    gone.lease.readFile = async () => {
      throw new Error("socket hang up");
    };
    await expect(gone.run()).rejects.toThrow("socket hang up");
    expect(await gone.fake.access.readBootstrappedDriveId(gone.projectId)).toBeNull();
    expect(gone.skipped).toEqual([]);
  });

  // The turn job crash log said "stored file stream failed (exit 56)" for a VM
  // that had stopped answering: the probe rethrew the copy's error, not its own.
  test("a VM that stops answering fails the bootstrap with the probe's own error, not a copy's", async () => {
    const gone = await setup();
    const stream = gone.deps.streamToDrive;
    gone.deps.streamToDrive = async (input) => {
      if (input.row.path === "somic.runtime.json") return stream(input);
      throw new StoredFileStreamError(56);
    };
    // The ignore setting is read before the copies; only the probe after them meets the dead VM.
    const readFile = gone.lease.readFile.bind(gone.lease);
    gone.lease.readFile = async (path, options) => {
      if (path.startsWith(".somic-probe-")) throw new VmUnavailableError();
      return readFile(path, options);
    };
    await expect(gone.run()).rejects.toBeInstanceOf(VmUnavailableError);
    expect(await gone.fake.access.readBootstrappedDriveId(gone.projectId)).toBeNull();
  });

  test("the id is written last: a run killed halfway re-runs and copies only the rest", async () => {
    const { projectId, fake, run, state, streamed } = await setup();
    state.failAfter = 4;
    await expect(run()).rejects.toBeInstanceOf(VmUnavailableError);
    expect(await fake.access.readBootstrappedDriveId(projectId)).toBeNull();
    const firstPass = [...streamed];
    state.failAfter = Number.POSITIVE_INFINITY;
    expect(await run()).toBe("bootstrapped");
    const secondPass = streamed.slice(firstPass.length);
    expect(secondPass.filter((path) => path !== "somic.runtime.json" && firstPass.includes(path))).toEqual([]);
  });

  test("a matching id skips; a recreated Drive (new id) bootstraps again", async () => {
    const first = await setup({ driveId: "drive_1" });
    await first.run();
    const before = first.streamed.length;
    expect(await first.run()).toBe("ready");
    expect(first.streamed.length).toBe(before);

    const recreated = createFakeProjectDriveAccess({ driveId: "drive_2" });
    await recreated.access.writeBootstrappedDriveId(first.projectId, "drive_1");
    const lease = await recreated.access.open({
      projectId: first.projectId,
      reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh,
    });
    expect(
      await ensureDriveBootstrapped({ lease, deps: { ...first.deps, access: recreated.access }, waitMs: 1000 }),
    ).toBe("bootstrapped");
    expect(await recreated.access.readBootstrappedDriveId(first.projectId)).toBe("drive_2");
  });

  test("on the 30-minute timeout it stops with the column unchanged", async () => {
    const { projectId, fake, deps, lease, state } = await setup();
    const slow: DriveBootstrapDeps = {
      ...deps,
      streamToDrive: async (input) => {
        state.now += 31 * 60_000;
        return deps.streamToDrive(input);
      },
    };
    const error = await ensureDriveBootstrapped({ lease, deps: slow, waitMs: 1000 }).catch((e) => e);
    expect(error).toBeInstanceOf(DriveBootstrapPendingError);
    expect(error.code).toBe("PROJECT_DRIVE_BOOTSTRAP_PENDING");
    expect(await fake.access.readBootstrappedDriveId(projectId)).toBeNull();
    expect(DRIVE_BOOTSTRAP_PENDING).toBe("PROJECT_DRIVE_BOOTSTRAP_PENDING");
    expect(DRIVE_BOOTSTRAP_PENDING_MESSAGE).toBe(
      "This project's files are still being moved to its computer. Try again in a few minutes.",
    );
  });

  test("a failed old-cache delete retries at the next attach and only ever names proj-<id>", async () => {
    const { projectId, run, state, deleted } = await setup();
    state.deleteFails = true;
    expect(await run()).toBe("bootstrapped");
    expect(deleted).toEqual([]);
    state.deleteFails = false;
    expect(await run()).toBe("ready");
    expect(await run()).toBe("ready");
    expect(deleted).toEqual([`proj-${projectId}`]);
    expect(() => oldCacheDriveName("pdrive-x")).toThrow();
  });

  test("never pipes bytes as runAsApp stdin; the in-VM fetch lane carries them", async () => {
    const { fake, lease, deps } = await setup();
    const inVm: DriveBootstrapDeps = {
      ...deps,
      streamToDrive: async ({ lease: held, row }) => {
        await held.runAsApp({ cmd: "somic-fetch-version", args: [row.fileId, row.versionId ?? "", row.path] });
        return "written";
      },
    };
    expect(await ensureDriveBootstrapped({ lease, deps: inVm, waitMs: 1000 })).toBe("bootstrapped");
    expect(fake.state.commands.length).toBeGreaterThan(0);
  });
});

describe("big uploads on a slow store", () => {
  /** A store that takes time in proportion to size: the 600 MiB upload ~300 ms, a small file ~1 ms. */
  function slowStream(deps: DriveBootstrapDeps): DriveBootstrapDeps["streamToDrive"] {
    const stream = deps.streamToDrive;
    return async (input) => {
      await Bun.sleep(Math.max(1, (input.row.sizeBytes / MIB) * 0.5));
      return stream(input);
    };
  }
  const text = (bytes: Uint8Array | null | undefined) => new TextDecoder().decode(bytes ?? new Uint8Array());

  test("the first reply never waits for a big upload; it lands afterwards in the background", async () => {
    const { projectId, fake, lease, deps, rows, run, skipped } = await setup();
    deps.streamToDrive = slowStream(deps);
    const started = performance.now();
    expect(await run()).toBe("bootstrapped");
    // Every regular file is copied well before the 600 MiB upload could have streamed (~300 ms).
    expect(performance.now() - started).toBeLessThan(150);
    expect(fake.paths(projectId)).toContain("logo.png");
    expect(fake.paths(projectId)).not.toContain("video/master.mov");
    expect(skipped).toEqual(["video/master.mov"]);

    const cleared: string[] = [];
    const owed = rows.filter((row) => skipped.includes(row.path));
    const outcome = await copyOwedFilesToDrive(lease, owed, {
      streamToDrive: deps.streamToDrive,
      clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
      olderVersionDigests: async () => new Set(),
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ landed: 1, failed: 0 });
    expect(text(fake.fileBytes(projectId, "video/master.mov"))).toBe("huge");
    expect(cleared).toEqual(["video/master.mov"]);
  });

  test("a big copy that fails stays owed and visible, and the next attach lands it", async () => {
    const { projectId, fake, lease, deps, rows } = await setup();
    const big = rows.find((row) => row.path === "video/master.mov");
    if (!big) throw new Error("fixture lacks the big upload");
    const cleared: string[] = [];
    let attempts = 0;
    const slow = slowStream(deps);
    const flaky: OwedCopyDeps = {
      streamToDrive: async (input) => {
        attempts++;
        if (attempts > 1) return slow(input);
        await Bun.sleep(20);
        throw new Error("TimeoutError: The operation timed out.");
      },
      clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
      olderVersionDigests: async () => new Set(),
      signal: new AbortController().signal,
    };
    expect(await copyOwedFilesToDrive(lease, [big], flaky)).toEqual({ landed: 0, failed: 1 });
    // Not cleared: Files keeps the copy and the mirror keeps its row; nothing was skipped silently.
    expect(cleared).toEqual([]);
    expect(fake.paths(projectId)).not.toContain("video/master.mov");

    expect(await copyOwedFilesToDrive(lease, [big], flaky)).toEqual({ landed: 1, failed: 0 });
    expect(cleared).toEqual(["video/master.mov"]);
    expect(text(fake.fileBytes(projectId, "video/master.mov"))).toBe("huge");
  });

  test("the owed copies stop at their cap and hand it to every stream; what did not land stays owed", async () => {
    const { lease, rows } = await setup();
    const cap = new AbortController();
    const signals: AbortSignal[] = [];
    const cleared: string[] = [];
    const run = copyOwedFilesToDrive(lease, rows.slice(0, 3), {
      streamToDrive: async ({ signal }) => {
        signals.push(signal);
        cap.abort();
        throw new Error("The operation was aborted.");
      },
      clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
      olderVersionDigests: async () => new Set(),
      signal: cap.signal,
    });
    await expect(run).rejects.toThrow();
    expect(signals).toEqual([cap.signal]);
    expect(cleared).toEqual([]);
  });

  test("a file already at the owed path of a row with history is never replaced: it is newer Drive truth", async () => {
    const { projectId, fake, lease, deps, rows } = await setup();
    const big = rows.find((row) => row.path === "video/master.mov");
    if (!big) throw new Error("fixture lacks the big upload");
    await lease.writeFile("video/master.mov", enc("the agent's own cut"));
    const firstDigest = createHash("sha256").update("the first export").digest("hex");
    const cleared: string[] = [];
    const outcome = await copyOwedFilesToDrive(lease, [big], {
      streamToDrive: deps.streamToDrive,
      clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
      olderVersionDigests: async () => new Set([firstDigest]),
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ landed: 1, failed: 0 });
    expect(text(fake.fileBytes(projectId, "video/master.mov"))).toBe("the agent's own cut");
    expect(cleared).toEqual(["video/master.mov"]);
  });

  // A row whose only save never reached the Drive (an upload whose placement
  // timed out) has no Drive edit: a different file at its path is another file.
  for (const onDrive of ["another file", "its own bytes"] as const) {
    test(`an owed first save meeting ${onDrive} at its path: ${onDrive === "another file" ? "stays owed, nothing replaced" : "landed"}`, async () => {
      const { projectId, fake, lease, deps, rows } = await setup();
      const big = rows.find((row) => row.path === "video/master.mov");
      if (!big) throw new Error("fixture lacks the big upload");
      const there = onDrive === "another file" ? "the agent's own cut" : "huge";
      await lease.writeFile("video/master.mov", enc(there));
      const cleared: string[] = [];
      const outcome = await copyOwedFilesToDrive(lease, [big], {
        streamToDrive: deps.streamToDrive,
        clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
        olderVersionDigests: async () => new Set(),
        signal: new AbortController().signal,
      });
      expect(text(fake.fileBytes(projectId, "video/master.mov"))).toBe(there);
      // Still owed, the mirror moves the row to a free name and the next attach copies it there.
      expect(outcome).toEqual(onDrive === "another file" ? { landed: 0, failed: 0 } : { landed: 1, failed: 0 });
      expect(cleared).toEqual(onDrive === "another file" ? [] : ["video/master.mov"]);
    });
  }

  // A Drive file too big for the scan to hash: another size is another file, and
  // equal length is not equal bytes, so the copy hashes that one file to tell.
  const BIG = GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES + 1;
  for (const onDrive of ["another size", "other bytes of its length", "its own bytes"] as const) {
    test(`an owed first save over the hash cap meeting ${onDrive}: ${onDrive === "its own bytes" ? "landed" : "stays owed"}`, async () => {
      const { projectId, fake, lease, deps, rows } = await setup();
      const big = rows.find((row) => row.path === "video/master.mov");
      if (!big) throw new Error("fixture lacks the big upload");
      const upload = new Uint8Array(BIG).fill(1);
      const there = {
        "another size": new Uint8Array(BIG + 1).fill(2),
        "other bytes of its length": new Uint8Array(BIG).fill(2),
        "its own bytes": upload,
      }[onDrive];
      await lease.writeFile("video/master.mov", there);
      const cleared: string[] = [];
      await copyOwedFilesToDrive(
        lease,
        [{ ...big, sizeBytes: BIG, checksum: createHash("sha256").update(upload).digest("hex") }],
        {
          streamToDrive: deps.streamToDrive,
          clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
          olderVersionDigests: async () => new Set(),
          signal: new AbortController().signal,
        },
      );
      expect(fake.fileBytes(projectId, "video/master.mov")).toEqual(there);
      expect(cleared).toEqual(onDrive === "its own bytes" ? ["video/master.mov"] : []);
    });
  }

  test("a re-save made while the VM slept replaces the row's own older version at its path", async () => {
    const { projectId, fake, lease, deps, rows } = await setup();
    const big = rows.find((row) => row.path === "video/master.mov");
    if (!big) throw new Error("fixture lacks the big upload");
    // The Drive still holds the export from before the VM slept: the same row's earlier version.
    await lease.writeFile("video/master.mov", enc("the first export"));
    const firstDigest = createHash("sha256").update("the first export").digest("hex");
    const cleared: string[] = [];
    const outcome = await copyOwedFilesToDrive(lease, [big], {
      streamToDrive: deps.streamToDrive,
      clearOwedRows: async (_projectId, landed) => void cleared.push(...landed.map((row) => row.path)),
      olderVersionDigests: async (_projectId, row) => new Set(row.fileId === big.fileId ? [firstDigest] : []),
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ landed: 1, failed: 0 });
    // Later save wins: the owed re-export is on the Drive, so the next refresh keeps it in Files.
    expect(text(fake.fileBytes(projectId, "video/master.mov"))).toBe("huge");
    expect(cleared).toEqual(["video/master.mov"]);
  });
});
