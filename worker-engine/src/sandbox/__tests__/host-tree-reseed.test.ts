import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDirectoryFdTemporaryName } from "@/agent/directory-fd.ts";
import {
  type HostReseedRow,
  HostTreeReseedIncompleteError,
  parseHostReseedRecord,
  readHostReseedRecord,
  reseedHostTreeFromFiles,
  writeHostReseedRecord,
} from "../host-tree-reseed.ts";

const PROJECT = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const LEFT_AT = "2026-10-07T12:34:56.789Z";

let artifacts: string;
let cwdPath: string;
let outside: string;

beforeEach(() => {
  artifacts = mkdtempSync(join(tmpdir(), "host-reseed-"));
  cwdPath = join(artifacts, "projects", PROJECT);
  outside = mkdtempSync(join(tmpdir(), "host-reseed-outside-"));
  mkdirSync(cwdPath, { recursive: true });
});

afterEach(() => {
  rmSync(artifacts, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function host(path: string, text: string): void {
  mkdirSync(dirname(join(cwdPath, path)), { recursive: true });
  writeFileSync(join(cwdPath, path), text);
}

const hostText = (path: string) => readFileSync(join(cwdPath, path), "utf8");

/** Files rows from path → text; `checksum: false` drops the row's checksum. */
function files(entries: Record<string, string>, options: { badChecksum?: string } = {}) {
  const bytes = new Map<string, string>();
  const rows: HostReseedRow[] = Object.entries(entries).map(([path, text], index) => {
    bytes.set(`file-${index}`, text);
    return {
      fileId: `file-${index}`,
      versionId: `version-${index}`,
      path,
      sizeBytes: Buffer.byteLength(text),
      checksum: path === options.badChecksum ? sha("something else") : sha(text),
    };
  });
  const opened: string[] = [];
  return {
    rows,
    opened,
    openStoredBytes: async (row: HostReseedRow) => {
      opened.push(row.path);
      const text = bytes.get(row.fileId);
      return text === undefined ? null : (new Response(text).body as ReadableStream<Uint8Array>);
    },
  };
}

const missingObject = Object.assign(new Error("The specified key does not exist."), { code: "NoSuchKey" });

function reseed(
  source: ReturnType<typeof files>,
  extra: {
    trashedPaths?: string[];
    folderPaths?: string[];
    signal?: AbortSignal;
    leftDriveAt?: Date;
    configFilesChangedAt?: Date | null;
    /** Digests of every stored version Files holds for the project, current or older. */
    storedDigests?: string[];
  } = {},
) {
  return reseedHostTreeFromFiles({
    projectId: PROJECT,
    cwdPath,
    // By default the project left its Drive after every host file the test wrote.
    leftDriveAt: extra.leftDriveAt ?? new Date(Date.now() + 1_000),
    configFilesChangedAt: extra.configFilesChangedAt ?? null,
    isStoredInFiles: async (digest) => (extra.storedDigests ?? []).includes(digest),
    rows: source.rows,
    folderPaths: extra.folderPaths ?? [],
    trashedPaths: new Set(extra.trashedPaths ?? []),
    openStoredBytes: source.openStoredBytes,
    isMissingStoredBytes: (error) => error === missingObject,
    signal: extra.signal,
  });
}

const leftoverTemps = (dir = cwdPath) => readdirSync(dir).filter(isDirectoryFdTemporaryName);

describe("reseedHostTreeFromFiles", () => {
  test("Files wins on stale and missing files, a trashed-only path goes, an unknown host file stays", async () => {
    host("index.html", "pre-drive page");
    host("gone.txt", "trashed on the Drive");
    host("mine.txt", "a host file Files never knew");
    const source = files({ "index.html": "drive-era page", "src/app.ts": "new on the Drive" });

    const result = await reseed(source, { trashedPaths: ["gone.txt"] });

    expect(hostText("index.html")).toBe("drive-era page");
    expect(hostText("src/app.ts")).toBe("new on the Drive");
    expect(existsSync(join(cwdPath, "gone.txt"))).toBe(false);
    expect(hostText("mine.txt")).toBe("a host file Files never knew");
    expect(result).toMatchObject({
      written: 2,
      removed: 1,
      conflicts: [],
      unreadable: [],
      ignoreSettingUnusable: false,
    });
    expect(leftoverTemps()).toEqual([]);
  });

  test("a host file already equal to Files is not rewritten", async () => {
    host("same.txt", "same bytes");
    const before = statSync(join(cwdPath, "same.txt")).ino;
    const source = files({ "same.txt": "same bytes" });

    const result = await reseed(source);

    expect(statSync(join(cwdPath, "same.txt")).ino).toBe(before);
    expect(source.opened).toEqual([]);
    expect(result.written).toBe(0);
  });

  test("a row without a checksum is always rewritten from Files", async () => {
    host("same.txt", "same bytes");
    const source = files({ "same.txt": "same bytes" });
    (source.rows[0] as { checksum: string | null }).checksum = null;

    expect((await reseed(source)).written).toBe(1);
    expect(hostText("same.txt")).toBe("same bytes");
  });

  test("the config comes from Files first, so its current ignore entries keep ignored paths untouched", async () => {
    // The stale host config ignores nothing; Files' config ignores cache/.
    host("somic.runtime.json", JSON.stringify({ ignore: [] }));
    host("cache/stale.bin", "host build output");
    host("cache/trashed.bin", "host build output");
    const source = files({
      "somic.runtime.json": JSON.stringify({ ignore: ["cache/"] }),
      "cache/stale.bin": "a different copy in Files",
      "cache/new.bin": "only in Files",
    });

    const result = await reseed(source, { trashedPaths: ["cache/trashed.bin"], folderPaths: ["cache/sub"] });

    expect(JSON.parse(hostText("somic.runtime.json"))).toEqual({ ignore: ["cache/"] });
    expect(hostText("cache/stale.bin")).toBe("host build output");
    expect(hostText("cache/trashed.bin")).toBe("host build output");
    expect(existsSync(join(cwdPath, "cache/new.bin"))).toBe(false);
    expect(existsSync(join(cwdPath, "cache/sub"))).toBe(false);
    expect(result).toMatchObject({ written: 1, removed: 0 });
  });

  test("the ignore file the config names also comes from Files before it is read", async () => {
    host(".gitignore", "");
    host("dist/out.js", "host build");
    const source = files({
      "somic.runtime.json": JSON.stringify({ ignore: ".gitignore" }),
      ".gitignore": "dist/\n",
      "dist/out.js": "a different build in Files",
    });

    await reseed(source);

    expect(hostText(".gitignore")).toBe("dist/\n");
    expect(hostText("dist/out.js")).toBe("host build");
  });

  test("a trashed config is removed before the ignore entries are read", async () => {
    host("somic.runtime.json", JSON.stringify({ ignore: ["cache/"] }));
    host("cache/old.bin", "stale");
    const source = files({ "cache/old.bin": "current" });

    await reseed(source, { trashedPaths: ["somic.runtime.json"] });

    expect(existsSync(join(cwdPath, "somic.runtime.json"))).toBe(false);
    expect(hostText("cache/old.bin")).toBe("current");
  });

  test("an unusable ignore setting still lets Files win: stale files are replaced and trashed ones removed", async () => {
    host("kept.txt", "pre-drive");
    host("trashed.txt", "pre-drive");
    const source = files({
      "somic.runtime.json": JSON.stringify({ ignore: ".missing-ignore" }),
      "kept.txt": "drive-era",
      "added.txt": "drive-era",
    });

    const result = await reseed(source, { trashedPaths: ["trashed.txt"] });

    expect(result.ignoreSettingUnusable).toBe(true);
    expect(hostText("kept.txt")).toBe("drive-era");
    expect(hostText("added.txt")).toBe("drive-era");
    expect(existsSync(join(cwdPath, "trashed.txt"))).toBe(false);
  });

  test("a live row in another case keeps a trashed path", async () => {
    host("README.md", "host readme");
    const source = files({ "readme.md": "files readme" });

    const result = await reseed(source, { trashedPaths: ["README.md"] });

    expect(hostText("readme.md")).toBe("files readme");
    expect(result.removed).toBe(0);
  });

  test("a symlinked host folder is never followed out of the project", async () => {
    symlinkSync(outside, join(cwdPath, "linked"));
    writeFileSync(join(outside, "kept.txt"), "outside");
    const source = files({ "linked/escape.txt": "must not leave the project", "linked/kept.txt": "overwrite?" });

    const result = await reseed(source, { trashedPaths: ["linked/gone.txt"], folderPaths: ["linked/dir"] });

    expect(readdirSync(outside)).toEqual(["kept.txt"]);
    expect(readFileSync(join(outside, "kept.txt"), "utf8")).toBe("outside");
    // The blocking host entry is reported, never the live Files paths behind it.
    expect(result.conflicts).toEqual(["linked"]);
    expect(result.written).toBe(0);
  });

  test("a symlinked host file is replaced as an entry; its target is never written", async () => {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "outside secret");
    symlinkSync(secret, join(cwdPath, "leaf.txt"));
    symlinkSync(join(outside, "trashed.txt"), join(cwdPath, "trashed-link.txt"));
    writeFileSync(join(outside, "trashed.txt"), "outside");
    const source = files({ "leaf.txt": "files bytes" });

    await reseed(source, { trashedPaths: ["trashed-link.txt"] });

    expect(lstatSync(join(cwdPath, "leaf.txt")).isSymbolicLink()).toBe(false);
    expect(hostText("leaf.txt")).toBe("files bytes");
    expect(readFileSync(secret, "utf8")).toBe("outside secret");
    expect(readFileSync(join(outside, "trashed.txt"), "utf8")).toBe("outside");
  });

  test("a host folder where Files has a file is a conflict, never removed", async () => {
    host("thing/inner.txt", "a folder on the host");
    const source = files({ thing: "a file in Files" });

    const result = await reseed(source, { trashedPaths: ["thing/inner.txt/x"] });

    expect(hostText("thing/inner.txt")).toBe("a folder on the host");
    expect(result.conflicts).toEqual(["thing"]);
  });

  test("Files folders are created, also when empty", async () => {
    await reseed(files({}), { folderPaths: ["assets/empty", "../escape", ".studio/refs"] });

    expect(statSync(join(cwdPath, "assets/empty")).isDirectory()).toBe(true);
    expect(existsSync(join(cwdPath, ".studio"))).toBe(false);
    expect(existsSync(join(artifacts, "projects", "escape"))).toBe(false);
  });

  test("a replaced file keeps its executable bits", async () => {
    host("run.sh", "#!/bin/sh\necho old\n");
    chmodSync(join(cwdPath, "run.sh"), 0o755);

    await reseed(files({ "run.sh": "#!/bin/sh\necho new\n" }));

    expect(statSync(join(cwdPath, "run.sh")).mode & 0o111).not.toBe(0);
    expect(hostText("run.sh")).toBe("#!/bin/sh\necho new\n");
  });

  test("bytes that fail their checksum leave that one host file, and the rest still re-seed", async () => {
    host("a.txt", "pre-drive");
    host("b.txt", "pre-drive");
    const source = files({ "a.txt": "corrupted", "b.txt": "drive-era" }, { badChecksum: "a.txt" });

    const result = await reseed(source);

    expect(hostText("a.txt")).toBe("pre-drive");
    expect(hostText("b.txt")).toBe("drive-era");
    expect(result).toMatchObject({ written: 1, unreadable: ["a.txt"] });
    expect(leftoverTemps()).toEqual([]);
  });

  test("a stored object that is gone, on open or mid-stream, leaves that one path; the rest still re-seed", async () => {
    host("a.txt", "pre-drive");
    host("c.txt", "pre-drive");
    const source = files({ "a.txt": "gone", "b.txt": "drive-era", "c.txt": "gone mid-stream" });
    const healthy = source.openStoredBytes;
    source.openStoredBytes = async (row) => {
      if (row.path === "a.txt") throw missingObject;
      if (row.path !== "c.txt") return healthy(row);
      return new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(missingObject),
      });
    };

    const result = await reseed(source);

    expect(hostText("a.txt")).toBe("pre-drive");
    expect(hostText("b.txt")).toBe("drive-era");
    expect(hostText("c.txt")).toBe("pre-drive");
    expect(result).toMatchObject({ written: 1, unreadable: ["a.txt", "c.txt"] });
    expect(leftoverTemps()).toEqual([]);
  });

  test("any other storage failure fails the re-seed and leaves the host file and no temp behind", async () => {
    host("a.txt", "pre-drive");
    const source = files({ "a.txt": "drive-era" });
    source.openStoredBytes = async () => {
      throw new Error("object storage is down");
    };

    await expect(reseed(source)).rejects.toThrow("object storage is down");
    expect(hostText("a.txt")).toBe("pre-drive");
    expect(leftoverTemps()).toEqual([]);
  });

  test("a stopped turn stops the re-seed before the next path", async () => {
    host("a.txt", "pre-drive");
    const stop = new AbortController();
    stop.abort();

    await expect(reseed(files({ "a.txt": "drive-era" }), { signal: stop.signal })).rejects.toThrow();
    expect(hostText("a.txt")).toBe("pre-drive");
    expect(leftoverTemps()).toEqual([]);
  });

  test("a trashed path holding a link loses the link entry and never touches its target", async () => {
    writeFileSync(join(outside, "target.txt"), "outside the project");
    symlinkSync(join(outside, "target.txt"), join(cwdPath, "gone.txt"));

    const result = await reseed(files({}), { trashedPaths: ["gone.txt"] });

    expect(existsSync(join(cwdPath, "gone.txt"))).toBe(false);
    expect(readFileSync(join(outside, "target.txt"), "utf8")).toBe("outside the project");
    expect(result.removed).toBe(1);
  });

  test("a Stop ends a storage read that has stalled, and leaves the host file and no temp", async () => {
    host("a.txt", "pre-drive");
    const source = files({ "a.txt": "drive-era" });
    source.openStoredBytes = async () => new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 20);

    const outcome = await Promise.race([
      reseed(source, { signal: stop.signal }).then(
        () => "finished",
        (error: Error) => error.message,
      ),
      Bun.sleep(2_000).then(() => "still stalled"),
    ]);

    expect(outcome).toBe("stopped");
    expect(hostText("a.txt")).toBe("pre-drive");
    expect(leftoverTemps()).toEqual([]);
  });

  test("a Stop ends a storage open that has stalled", async () => {
    const source = files({ "a.txt": "drive-era" });
    source.openStoredBytes = () => new Promise(() => {});
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 20);

    const outcome = await Promise.race([
      reseed(source, { signal: stop.signal }).then(
        () => "finished",
        (error: Error) => error.message,
      ),
      Bun.sleep(2_000).then(() => "still stalled"),
    ]);

    expect(outcome).toBe("stopped");
    expect(leftoverTemps()).toEqual([]);
  });

  test("a folder the Drive replaced with a same-name file: its trashed children go, then the empty folder, then the file lands", async () => {
    host("page/a.html", "pre-drive child");
    const result = await reseed(files({ page: "now a file" }), { trashedPaths: ["page/a.html"] });

    expect(hostText("page")).toBe("now a file");
    expect(result).toMatchObject({ written: 1, removed: 1, conflicts: [] });
  });

  test("a file the Drive replaced with a same-name folder: the trashed file goes before the folder is made", async () => {
    host("page", "pre-drive file");
    const result = await reseed(files({ "page/index.html": "inside the folder" }), {
      trashedPaths: ["page"],
      folderPaths: ["page"],
    });

    expect(hostText("page/index.html")).toBe("inside the folder");
    expect(result).toMatchObject({ written: 1, removed: 1, conflicts: [] });
  });

  test("a nested folder the Drive replaced with a same-name file: empty folders go bottom-up, then the file lands", async () => {
    host("page/sub/a.html", "pre-drive child");
    const result = await reseed(files({ page: "now a file" }), { trashedPaths: ["page/sub/a.html"] });

    expect(hostText("page")).toBe("now a file");
    expect(result).toMatchObject({ written: 1, removed: 1, conflicts: [] });
  });

  test("a nested folder holding a host-only file anywhere stays a conflict, and that file is kept", async () => {
    host("page/sub/a.html", "pre-drive child");
    host("page/sub/deeper/mine.txt", "host only");
    const result = await reseed(files({ page: "now a file" }), { trashedPaths: ["page/sub/a.html"] });

    expect(hostText("page/sub/deeper/mine.txt")).toBe("host only");
    expect(result.conflicts).toEqual(["page"]);
  });

  test("a file the Drive moved into a same-name folder in place (no trash row): the stale host file goes", async () => {
    for (const folderPaths of [["foo"], []]) {
      rmSync(join(cwdPath, "foo"), { recursive: true, force: true });
      host("foo", "pre-drive file");
      // The moved row's older version holds the pre-Drive bytes: proof they are in Files.
      const result = await reseed(files({ "foo/index.html": "moved into a folder" }), {
        folderPaths,
        storedDigests: [sha("pre-drive file")],
      });

      expect(hostText("foo/index.html")).toBe("moved into a folder");
      expect(result).toMatchObject({ written: 1, removed: 1, conflicts: [], blockedPaths: [] });
    }
  });

  test("a host-only file where Files now has a folder is never removed without proof its bytes are in Files", async () => {
    host("notes", "HOST-ONLY: never in Files");
    const result = await reseed(files({ "notes/a.txt": "drive-era" }), {
      folderPaths: ["notes"],
      storedDigests: [sha("some other bytes")],
    });

    expect(hostText("notes")).toBe("HOST-ONLY: never in Files");
    expect(result).toMatchObject({ written: 0, removed: 0, conflicts: ["notes"], blockedPaths: ["notes/a.txt"] });
  });

  test("a host file in the way of a folder that Files still lists as a live file is a conflict named by that path", async () => {
    host("foo", "pre-drive file");
    const result = await reseed(files({ foo: "a live file", "foo/index.html": "and a file below it" }));

    expect(hostText("foo")).toBe("a live file");
    expect(result.conflicts).toEqual(["foo"]);
  });

  test("a link in the way of a folder is never removed or followed, and is the path reported", async () => {
    writeFileSync(join(outside, "target.txt"), "outside");
    symlinkSync(join(outside, "target.txt"), join(cwdPath, "foo"));
    const result = await reseed(files({ "foo/index.html": "moved" }), { folderPaths: ["foo"] });

    expect(lstatSync(join(cwdPath, "foo")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "target.txt"), "utf8")).toBe("outside");
    expect(result.conflicts).toEqual(["foo"]);
  });

  test("a folder holding host files Files does not know stays a conflict and keeps those files", async () => {
    host("page/mine.txt", "host only");
    const result = await reseed(files({ page: "now a file" }));

    expect(hostText("page/mine.txt")).toBe("host only");
    expect(result.conflicts).toEqual(["page"]);
  });

  test("a stream that arrives after a Stop is cancelled, and a later storage rejection is never unhandled", async () => {
    host("a.txt", "pre-drive");
    host("b.txt", "pre-drive");
    let cancelled = false;
    // The Stop lands while the open is in flight: a wall-clock Stop could land before
    // the re-seed reaches the open at all, and then there is no stream to cancel.
    const stop = new AbortController();
    const source = files({ "a.txt": "drive-era" });
    source.openStoredBytes = () => {
      setTimeout(() => stop.abort(new Error("stopped")), 10);
      return Bun.sleep(40).then(
        () =>
          new ReadableStream<Uint8Array>({
            cancel: () => {
              cancelled = true;
            },
          }),
      );
    };

    await expect(reseed(source, { signal: stop.signal })).rejects.toThrow("stopped");
    await Bun.sleep(80);
    expect(cancelled).toBe(true);

    let rejected = false;
    const stopAgain = new AbortController();
    const rejecting = files({ "b.txt": "drive-era" });
    rejecting.openStoredBytes = () => {
      setTimeout(() => stopAgain.abort(new Error("stopped")), 10);
      return Bun.sleep(40).then(() => {
        rejected = true;
        throw new Error("late storage failure");
      });
    };
    await expect(reseed(rejecting, { signal: stopAgain.signal })).rejects.toThrow("stopped");
    await Bun.sleep(80);
    expect(rejected).toBe(true);
    expect(hostText("b.txt")).toBe("pre-drive");
    expect(leftoverTemps()).toEqual([]);
  });

  test("a somic.runtime.json saved on the host after the departure is newer than Files and is kept, live or trashed", async () => {
    const departed = new Date(Date.now() - 60_000);
    host("somic.runtime.json", '{"devCommand":"saved after the move"}');
    host("index.html", "pre-drive page");

    const live = await reseed(
      files({ "somic.runtime.json": '{"devCommand":"older in Files"}', "index.html": "drive-era" }),
      {
        leftDriveAt: departed,
      },
    );
    expect(hostText("somic.runtime.json")).toBe('{"devCommand":"saved after the move"}');
    expect(hostText("index.html")).toBe("drive-era");
    expect(live).toMatchObject({ keptHostConfig: true, conflicts: [], unreadable: [] });

    const trashed = await reseed(files({}), { trashedPaths: ["somic.runtime.json"], leftDriveAt: departed });
    expect(hostText("somic.runtime.json")).toBe('{"devCommand":"saved after the move"}');
    expect(trashed.keptHostConfig).toBe(true);
  });

  test("a config the re-seed itself wrote never counts as a save: a later Files change or trash still lands", async () => {
    const departed = new Date(Date.now() - 60_000);
    host("somic.runtime.json", '{"dev_command":"pre-drive"}');
    utimesSync(
      join(cwdPath, "somic.runtime.json"),
      new Date(departed.getTime() - 60_000),
      new Date(departed.getTime() - 60_000),
    );
    host("a.txt", "pre-drive");

    const failed = await reseed(
      files({ "somic.runtime.json": '{"dev_command":"files v1"}', "a.txt": "corrupt" }, { badChecksum: "a.txt" }),
      { leftDriveAt: departed },
    );
    expect(failed.unreadable).toEqual(["a.txt"]);
    expect(hostText("somic.runtime.json")).toBe('{"dev_command":"files v1"}');
    expect(statSync(join(cwdPath, "somic.runtime.json")).mtimeMs).toBe(departed.getTime());

    const changed = await reseed(files({ "somic.runtime.json": '{"dev_command":"files v2"}' }), {
      leftDriveAt: departed,
      configFilesChangedAt: new Date(),
    });
    expect(hostText("somic.runtime.json")).toBe('{"dev_command":"files v2"}');
    expect(changed.keptHostConfig).toBe(false);

    const trashed = await reseed(files({}), {
      trashedPaths: ["somic.runtime.json"],
      leftDriveAt: departed,
      configFilesChangedAt: new Date(),
    });
    expect(existsSync(join(cwdPath, "somic.runtime.json"))).toBe(false);
    expect(trashed.keptHostConfig).toBe(false);
  });

  test("a save that Files changed or trashed afterwards is not kept: the later Files edit lands", async () => {
    const departed = new Date(Date.now() - 60_000);
    host("somic.runtime.json", '{"dev_command":"saved"}');
    const saved = new Date(Date.now() - 30_000);
    utimesSync(join(cwdPath, "somic.runtime.json"), saved, saved);

    await reseed(files({}), {
      trashedPaths: ["somic.runtime.json"],
      leftDriveAt: departed,
      configFilesChangedAt: new Date(),
    });
    expect(existsSync(join(cwdPath, "somic.runtime.json"))).toBe(false);
  });

  test("an App save that lands while the config is being re-seeded is not overwritten", async () => {
    host("somic.runtime.json", '{"dev_command":"pre-drive"}');
    const source = files({ "somic.runtime.json": '{"dev_command":"files"}' });
    const healthy = source.openStoredBytes;
    source.openStoredBytes = async (row) => {
      host("somic.runtime.json", '{"dev_command":"saved meanwhile"}');
      return healthy(row);
    };

    const result = await reseed(source);

    expect(hostText("somic.runtime.json")).toBe('{"dev_command":"saved meanwhile"}');
    expect(result.keptHostConfig).toBe(true);
    expect(leftoverTemps()).toEqual([]);
  });

  test("a somic.runtime.json from before the departure is still replaced from Files", async () => {
    host("somic.runtime.json", '{"devCommand":"pre-drive"}');
    utimesSync(join(cwdPath, "somic.runtime.json"), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));

    const result = await reseed(files({ "somic.runtime.json": '{"devCommand":"drive-era"}' }), {
      leftDriveAt: new Date(Date.now() - 60_000),
    });
    expect(hostText("somic.runtime.json")).toBe('{"devCommand":"drive-era"}');
    expect(result.keptHostConfig).toBe(false);
  });

  test("a row with no stored version writes nothing and leaves no temp", async () => {
    const source = files({ "a.txt": "x" });
    source.rows[0] = { ...source.rows[0], fileId: "missing" } as HostReseedRow;

    const result = await reseed(source);
    expect(result).toMatchObject({ written: 0, unreadable: [] });
    expect(existsSync(join(cwdPath, "a.txt"))).toBe(false);
    expect(leftoverTemps()).toEqual([]);
  });
});

describe("host re-seed record", () => {
  const RECORD = { projectId: PROJECT, leftDriveAt: LEFT_AT };

  test("round-trips beside the project folders, never inside the project tree", () => {
    writeHostReseedRecord(cwdPath, RECORD);
    expect(readHostReseedRecord(cwdPath, PROJECT)).toEqual(RECORD);
    expect(existsSync(join(artifacts, ".somic-host-reseed", `${PROJECT}.json`))).toBe(true);
    expect(readdirSync(cwdPath)).toEqual([]);
  });

  test("an absent, unreadable, or invalid record is absent", () => {
    expect(readHostReseedRecord(cwdPath, PROJECT)).toBeNull();
    const at = join(artifacts, ".somic-host-reseed", `${PROJECT}.json`);
    mkdirSync(dirname(at), { recursive: true });
    for (const raw of [
      "not json",
      "[]",
      JSON.stringify({ projectId: PROJECT }),
      JSON.stringify({ ...RECORD, extra: true }),
      JSON.stringify({ ...RECORD, leftDriveAt: "2026-10-07" }),
      JSON.stringify({ ...RECORD, leftDriveAt: 1 }),
      JSON.stringify({ ...RECORD, projectId: OTHER }),
    ]) {
      writeFileSync(at, raw);
      expect(readHostReseedRecord(cwdPath, PROJECT)).toBeNull();
    }
    rmSync(at);
    symlinkSync(join(outside, "planted.json"), at);
    writeFileSync(join(outside, "planted.json"), JSON.stringify(RECORD));
    expect(readHostReseedRecord(cwdPath, PROJECT)).toBeNull();
  });

  test("the parser admits only the exact two-field shape", () => {
    const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    expect(parseHostReseedRecord(enc(RECORD))).toEqual(RECORD);
    expect(parseHostReseedRecord(enc({ ...RECORD, projectId: "" }))).toBeNull();
    expect(parseHostReseedRecord(new Uint8Array([0xff, 0xfe]))).toBeNull();
  });

  test("a record belongs only to the claimed canonical project folder", () => {
    expect(() => writeHostReseedRecord(join(artifacts, "chats", PROJECT), RECORD)).toThrow("canonical project folder");
    expect(() => writeHostReseedRecord(cwdPath, { ...RECORD, projectId: OTHER })).toThrow("canonical project folder");
  });
});

describe("HostTreeReseedIncompleteError", () => {
  test("names up to three files and how many more, and tells the person what to do in Files", () => {
    const error = new HostTreeReseedIncompleteError({
      unreadable: ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"],
      conflicts: [],
      fileIds: [],
    });

    expect(error.message).toContain("a.txt, b.txt, c.txt and 2 more");
    expect(error.message).not.toContain("d.txt");
    expect(error.message).toContain("delete");
  });

  test("a host entry in the way is never something to delete in Files: the text asks for support", () => {
    const blocked = new HostTreeReseedIncompleteError({ unreadable: [], conflicts: ["page"], fileIds: [] });
    expect(blocked.message).toContain("are in the way at: page");
    expect(blocked.message).toContain("contact support");
    expect(blocked.message).not.toMatch(/delete/i);

    const both = new HostTreeReseedIncompleteError({ unreadable: ["a.txt"], conflicts: ["page"], fileIds: [] });
    expect(both.message).toContain("delete it in Files");
    expect(both.message).toContain("page");
    expect(both.message.indexOf("page")).toBeGreaterThan(both.message.indexOf("delete it in Files"));
  });
});
