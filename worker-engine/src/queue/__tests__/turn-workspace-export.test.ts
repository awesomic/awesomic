import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES } from "@/agent/workspace-file-limits.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS, type ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import {
  filesMirrorNotice,
  isFilesMirrorCaughtUp,
  isPathOwedToDrive,
  MIRROR_CONCURRENCY,
  MIRROR_READ_BATCH_BYTES,
  MIRROR_READ_BATCH_FILES,
  mirrorReadBatches,
  refreshFilesMirror,
} from "../turn-workspace-export.ts";
import { memoryStore } from "./memory-files-mirror-store.ts";

const PROJECT = "33333333-3333-4333-8333-333333333333";
const enc = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const OVER_CAP = 21 * 1024 * 1024;
const readText = async (lease: ProjectDriveLease, path: string) =>
  new TextDecoder().decode((await lease.readFile(path, { maxBytes: 65536 })) ?? new Uint8Array());

async function setup() {
  const fake = createFakeProjectDriveAccess({ driveId: "drive_a" });
  await fake.access.writeBootstrappedDriveId(PROJECT, "drive_a");
  const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
  const files = memoryStore();
  const reads: string[] = [];
  const spied: ProjectDriveLease = {
    ...lease,
    readFile: (path, options) => {
      reads.push(path);
      return lease.readFile(path, options);
    },
    readFiles: (batch) => {
      reads.push(...batch.map(({ path }) => path));
      return lease.readFiles(batch);
    },
  };
  const refresh = (scope: Parameters<typeof refreshFilesMirror>[0]["scope"] = { kind: "project" }, extra = {}) =>
    refreshFilesMirror({ lease: spied, access: fake.access, store: files.store, scope, ...extra });
  return { fake, lease, files, reads, refresh };
}

describe("one-way Files mirror refresh", () => {
  test("revalidates Drive authority immediately before a Files mutation", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile("late.txt", enc("must not cross authority"));
    let checks = 0;
    await expect(
      refresh(
        { kind: "project" },
        {
          assertWritable: async () => {
            checks += 1;
            throw new Error("Drive authority changed");
          },
        },
      ),
    ).rejects.toThrow("Drive authority changed");
    expect(checks).toBe(1);
    expect(files.rows.has("late.txt")).toBe(false);
  });

  test("a version keeps the scanned owner only when it holds the bytes the scan saw", async () => {
    const { fake, lease, files } = await setup();
    fake.state.writerUid = 2001;
    await lease.writeFile("a.css", enc("chat A"));
    await lease.writeFile("b.css", enc("chat A"));
    // Chat B replaces b.css after the scan listed A as its owner, before the mirror reads it.
    const racing: ProjectDriveLease = {
      ...lease,
      readFiles: async (batch) => {
        fake.state.writerUid = 2002;
        await lease.writeFile("b.css", enc("chat B"));
        return lease.readFiles(batch);
      },
    };
    await refreshFilesMirror({ lease: racing, access: fake.access, store: files.store, scope: { kind: "project" } });
    expect(files.rows.get("a.css")?.mirroredFromUid).toBe(2001);
    expect(new TextDecoder().decode(files.rows.get("b.css")?.bytes)).toBe("chat B");
    expect(files.rows.get("b.css")?.mirroredFromUid).toBeUndefined();
  });

  test("does nothing until the mounted Drive finished its bootstrap", async () => {
    const { fake, lease, files, refresh } = await setup();
    await fake.access.writeBootstrappedDriveId(PROJECT, "drive_old");
    await lease.writeFile("index.html", enc("<h1>hi</h1>"));
    files.put("gone.txt", enc("x"));
    const result = await refresh();
    expect(result.status).toBe("not_bootstrapped");
    expect(files.rows.get("gone.txt")?.deleted).toBe(false);
    expect(files.rows.has("index.html")).toBe(false);
  });

  test("a row the bootstrap could not copy is never trashed for its absence and is reported instead", async () => {
    const { files, refresh } = await setup();
    files.put("kept-off-drive.txt", enc("x"));
    files.put("really-gone.txt", enc("y"));
    const row = files.rows.get("kept-off-drive.txt");
    if (row) row.notOnDrive = true;
    const result = await refresh();
    expect(result.trashedPaths).toEqual(["really-gone.txt"]);
    expect(result.notOnDrivePaths).toEqual(["kept-off-drive.txt"]);
    expect(files.rows.get("kept-off-drive.txt")?.deleted).toBe(false);
  });

  test("another file at an owed row's path never becomes a version of that row", async () => {
    const { lease, files, refresh } = await setup();
    const text = (path: string) => new TextDecoder().decode(files.rows.get(path)?.bytes);
    const owe = (path: string) => {
      const row = files.rows.get(path);
      if (row) row.notOnDrive = true;
      return row?.fileId;
    };
    // An upload never placed on the Drive, where an agent wrote its own report.txt and report (1).txt.
    files.put("docs/report.txt", enc("teammate upload"));
    const upload = owe("docs/report.txt");
    await lease.writeFile("docs/report.txt", enc("agent report"));
    await lease.writeFile("docs/report (1).txt", enc("agent draft"));
    // A re-save owed to the Drive, which still holds the row's older save.
    files.put("logo.svg", enc("old logo"));
    files.put("logo.svg", enc("new logo"));
    owe("logo.svg");
    await lease.writeFile("logo.svg", enc("old logo"));
    // An owed re-save whose path the Drive has since edited: newer Drive truth, as before.
    files.put("notes.md", enc("first"));
    files.put("notes.md", enc("files edit"));
    owe("notes.md");
    await lease.writeFile("notes.md", enc("agent edit"));

    const result = await refresh();
    expect(files.rows.get("docs/report (2).txt")?.fileId).toBe(upload);
    expect(text("docs/report (2).txt")).toBe("teammate upload");
    expect(text("docs/report.txt")).toBe("agent report");
    expect(files.rows.get("docs/report.txt")?.fileId).not.toBe(upload);
    expect(text("docs/report (1).txt")).toBe("agent draft");
    expect(text("logo.svg")).toBe("new logo");
    expect(text("notes.md")).toBe("agent edit");
    expect(result.notOnDrivePaths).toEqual(["logo.svg"]);
    expect(result.trashedPaths).toEqual([]);
  });

  // The turn-end refresh lists only the turn's paths: each free name is probed on the Drive, however big it is.
  for (const folder of ["docs/", ""] as const) {
    for (const drive of ["small", "over the scan caps"] as const) {
      test(`an owed upload in ${folder ? "a folder" : "the top level"} moved aside by a path refresh, the Drive ${drive}`, async () => {
        const { lease, files, refresh } = await setup();
        const text = (path: string) => new TextDecoder().decode(files.rows.get(path)?.bytes);
        files.put(`${folder}report.txt`, enc("teammate upload"));
        const row = files.rows.get(`${folder}report.txt`);
        if (!row) throw new Error("fixture lacks the upload");
        row.notOnDrive = true;
        await lease.writeFile(`${folder}report.txt`, enc("agent report"));
        // Another chat's file that Files has not listed yet, outside this refresh's paths.
        await lease.writeFile(`${folder}report (1).txt`, enc("agent draft"));
        await lease.writeFile(`${folder}summary.txt`, enc("agent summary"));
        for (let i = 0; i < 4; i++) await lease.writeFile(`node_modules/pkg-${i}/index.js`, enc("x"));

        const result = await refresh(
          { kind: "paths", paths: [`${folder}report.txt`] },
          drive === "small" ? {} : { limits: { maxEntries: 3, maxDirectories: 2 } },
        );
        expect(files.rows.get(`${folder}report (2).txt`)?.fileId).toBe(row.fileId);
        expect(text(`${folder}report (2).txt`)).toBe("teammate upload");
        // The agent's file keeps its name and gets a row of its own.
        expect(text(`${folder}report.txt`)).toBe("agent report");
        expect(files.rows.get(`${folder}report.txt`)?.fileId).not.toBe(row.fileId);
        expect(files.rows.has(`${folder}report (1).txt`)).toBe(false);
        expect(result.notOnDrivePaths).toEqual([]);
        expect(result.conflictPaths).toEqual([]);
      });
    }
  }

  test("an owed upload whose free name the Drive cannot tell is a conflict, never caught up", async () => {
    const { fake, lease, files, refresh } = await setup();
    files.put("report.txt", enc("teammate upload"));
    const row = files.rows.get("report.txt");
    if (!row) throw new Error("fixture lacks the upload");
    row.notOnDrive = true;
    await lease.writeFile("report.txt", enc("agent report"));
    // A link at the next name: the probe of that one path is refused.
    fake.plantSymlink(lease.projectId, "report (1).txt");

    const result = await refresh({ kind: "paths", paths: ["report.txt"] });
    expect(files.rows.get("report.txt")?.fileId).toBe(row.fileId);
    expect(new TextDecoder().decode(files.rows.get("report.txt")?.bytes)).toBe("teammate upload");
    expect(result.conflictPaths).toEqual(["report.txt"]);
    expect(result.notOnDrivePaths).toEqual([]);
    expect(isFilesMirrorCaughtUp(result)).toBe(false);
  });

  test("an owed upload with every free name taken is a conflict, and the refresh goes on", async () => {
    const { lease, files, refresh } = await setup();
    files.put("report.txt", enc("teammate upload"));
    const row = files.rows.get("report.txt");
    if (!row) throw new Error("fixture lacks the upload");
    row.notOnDrive = true;
    await lease.writeFile("report.txt", enc("agent report"));
    for (let i = 1; i <= 999; i++) files.put(`report (${i}).txt`, enc(`kept ${i}`));
    await lease.writeFile("other.txt", enc("agent other"));

    const result = await refresh({ kind: "paths", paths: ["report.txt", "other.txt"] });
    expect(files.rows.get("report.txt")?.fileId).toBe(row.fileId);
    expect(result.conflictPaths).toEqual(["report.txt"]);
    expect(files.rows.has("other.txt")).toBe(true);
  });

  // Too big for the scan to hash: equal length is not equal bytes, so the mirror hashes the one file to tell.
  for (const onDrive of ["another file", "its own bytes"] as const) {
    test(`an owed upload over the hash cap meeting ${onDrive} of its length: ${onDrive === "another file" ? "moved aside" : "kept"}`, async () => {
      const { lease, files, refresh } = await setup();
      const upload = new Uint8Array(GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES + 1).fill(1);
      files.put("media/raw.mov", upload);
      const row = files.rows.get("media/raw.mov");
      if (!row) throw new Error("fixture lacks the upload");
      row.notOnDrive = true;
      await lease.writeFile(
        "media/raw.mov",
        onDrive === "another file" ? new Uint8Array(upload.length).fill(2) : upload,
      );

      const result = await refresh();
      const path = onDrive === "another file" ? "media/raw (1).mov" : "media/raw.mov";
      expect(files.rows.get(path)?.fileId).toBe(row.fileId);
      expect(files.rows.get(path)?.checksum).toBe(sha(upload));
      expect(result.writtenPaths).toEqual(onDrive === "another file" ? ["media/raw (1).mov"] : []);
    });
  }

  test("a case-only rename on the Drive renames the row, keeping its history", async () => {
    const { lease, files, refresh } = await setup();
    files.put("readme.md", enc("hello"));
    const fileId = files.rows.get("readme.md")?.fileId;
    await lease.writeFile("README.md", enc("hello"));
    const result = await refresh();
    expect(result.trashedPaths).toEqual([]);
    expect(result.writtenPaths).toEqual(["README.md"]);
    expect(files.rows.has("readme.md")).toBe(false);
    expect(files.rows.get("README.md")?.fileId).toBe(fileId);
  });

  test("of two Drive files that differ only by case, Files keeps the one it has and reports the other", async () => {
    const { lease, files, refresh } = await setup();
    files.put("readme.md", enc("lower"));
    await lease.writeFile("README.md", enc("upper"));
    await lease.writeFile("readme.md", enc("lower"));
    for (let round = 0; round < 2; round++) {
      const result = await refresh();
      expect(result.skippedPaths).toEqual(["README.md"]);
      expect(result.writtenPaths).toEqual([]);
      expect(new TextDecoder().decode(files.rows.get("readme.md")?.bytes)).toBe("lower");
    }
    // With no row yet, the first in byte order wins: uppercase sorts first.
    const fresh = await setup();
    await fresh.lease.writeFile("Notes.md", enc("N"));
    await fresh.lease.writeFile("notes.md", enc("n"));
    const first = await fresh.refresh();
    expect(first.writtenPaths).toEqual(["Notes.md"]);
    expect(first.skippedPaths).toEqual(["notes.md"]);
  });

  test("a Drive name the next chat could not project is skipped instead of saved to Files", async () => {
    // A repo test fixture, `invalid\\path.txt`, left in a project's temp folder
    // reached Files and then stopped every chat in that project from starting.
    const { lease, files, refresh } = await setup();
    const unsafe = "pr-tmp/bridge-project-invalid-path/invalid\\path.txt";
    await lease.writeFile(unsafe, enc("unsafe"));
    await lease.writeFile("index.html", enc("<h1>hi</h1>"));
    const result = await refresh();
    expect(result.skippedPaths).toEqual([unsafe]);
    expect(result.writtenPaths).toEqual(["index.html"]);
    expect(files.rows.has(unsafe)).toBe(false);
  });

  test("a Drive file at any folder depth is mirrored to Files", async () => {
    const { lease, files, refresh } = await setup();
    const folders = (count: number) => Array.from({ length: count }, () => "deep").join("/");
    const paths = [
      `pr-tmp/${folders(67)}/file.txt`,
      `pr-tmp/${folders(69)}/file.txt`,
      `deeper/${folders(199)}/file.txt`,
    ];
    for (const path of paths) await lease.writeFile(path, enc("deep"));
    const result = await refresh();
    expect(result.writtenPaths.sort()).toEqual([...paths].sort());
    expect(result.skippedPaths).toEqual([]);
    for (const path of paths) expect(files.rows.get(path)?.deleted).toBe(false);
  });

  test("a Drive edit, add and delete reach Files as versions and a Trash row", async () => {
    const { lease, files, refresh } = await setup();
    files.put("edited.txt", enc("old"));
    files.put("deleted.txt", enc("bye"));
    await lease.writeFile("edited.txt", enc("new"));
    await lease.writeFile("src/added.ts", enc("export {}"));
    const published: string[][] = [];
    const result = await refresh(
      { kind: "project" },
      { publishChanged: async (p: string[]) => void published.push(p) },
    );
    expect(result.writtenPaths.sort()).toEqual(["edited.txt", "src/added.ts"]);
    expect(result.trashedPaths).toEqual(["deleted.txt"]);
    expect(new TextDecoder().decode(files.rows.get("edited.txt")?.bytes)).toBe("new");
    expect(files.rows.get("deleted.txt")?.deleted).toBe(true);
    expect(published).toEqual([["edited.txt", "src/added.ts", "deleted.txt"]]);
    expect((await refresh()).writtenPaths).toEqual([]);
  });

  // The somic repo links .agents/skills/* to .claude/skills/*: every turn said "Files couldn't list everything" and trashed nothing.
  test("a linked folder keeps the rows under it, and the rest of the project still syncs deletes with no note", async () => {
    const { fake, lease, files, refresh } = await setup();
    files.put(".agents/skills/qa/SKILL.md", enc("skill"));
    files.put("deleted.txt", enc("bye"));
    await lease.writeFile(".claude/skills/qa/SKILL.md", enc("skill"));
    fake.plantSymlink(PROJECT, ".agents/skills/qa", { linksFolder: true });

    const result = await refresh();
    expect(result.complete).toBe(true);
    expect(result.trashedPaths).toEqual(["deleted.txt"]);
    expect(files.rows.get(".agents/skills/qa/SKILL.md")?.deleted).toBe(false);
    expect(filesMirrorNotice(result)).toBeNull();
    expect(isFilesMirrorCaughtUp(result)).toBe(true);
  });

  test("a whole-project refresh decides by content: a same-size edit with unchanged times still reaches Files", async () => {
    const { fake, lease, files } = await setup();
    files.put("a.txt", enc("AAAA"));
    await lease.writeFile("a.txt", enc("NEWA"));
    // The sleep and backlog refresh never trust metadata a shell copy can keep.
    const frozen: ProjectDriveLease = {
      ...lease,
      scan: async (input) => {
        const scan = await lease.scan(input);
        return { ...scan, entries: scan.entries.map((entry) => ({ ...entry, mtimeMs: 0, ctimeMs: 0 })) };
      },
    };
    const result = await refreshFilesMirror({
      lease: frozen,
      access: fake.access,
      store: files.store,
      scope: { kind: "project" },
    });
    expect(result.writtenPaths).toEqual(["a.txt"]);
    expect(new TextDecoder().decode(files.rows.get("a.txt")?.bytes)).toBe("NEWA");
  });

  test("paths the project's config ignores are never mirrored and never trashed", async () => {
    const { lease, files, refresh } = await setup();
    const config = enc(JSON.stringify({ ignore: ["node_modules/", ".git/", "*-wal"] }));
    files.put("somic.runtime.json", config);
    await lease.writeFile("somic.runtime.json", config);
    await lease.writeFile("node_modules/react/index.js", enc("module"));
    await lease.writeFile(".git/HEAD", enc("ref: main"));
    await lease.writeFile("app.db-wal", enc("wal"));
    files.put("node_modules/old/junk.js", enc("junk"));
    const result = await refresh();
    expect(result.writtenPaths).toEqual([]);
    expect(result.trashedPaths).toEqual([]);
    expect(files.rows.get("node_modules/old/junk.js")?.deleted).toBe(false);
  });

  test("with no somic.runtime.json, .git, .venv and the WAL pair are user data and reach Files, with no note under the caps", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile(".git/HEAD", enc("ref: main"));
    await lease.writeFile(".venv/bin/python", enc("py"));
    await lease.writeFile("app.db-wal", enc("wal"));
    await lease.writeFile("lost+found/#12", enc("orphan"));
    await lease.writeFile("app.py", enc("print(1)"));
    const result = await refresh();
    expect(result.writtenPaths.sort()).toEqual([".git/HEAD", ".venv/bin/python", "app.db-wal", "app.py"]);
    // Nothing is written into the user's config; lost+found is the filesystem's, never a Files row.
    expect(await lease.readFile("somic.runtime.json", { maxBytes: 1024 })).toBeNull();
    expect(files.rows.has("lost+found/#12")).toBe(false);
    // Under the caps nothing is added: a turn that only touches .git/ is not told every time.
    expect(filesMirrorNotice(result)).toBeNull();
  });

  test("a project with nothing generated gets no mirror note", async () => {
    const { lease, refresh } = await setup();
    await lease.writeFile("src/app.ts", enc("app"));
    const result = await refresh();
    expect(filesMirrorNotice(result)).toBeNull();
  });

  test("a broken config ignores nothing, trashes nothing, and the note says why", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile("somic.runtime.json", enc("{broken"));
    await lease.writeFile("node_modules/react/index.js", enc("module"));
    files.put("gone.txt", enc("x"));
    const result = await refresh();
    expect(result.writtenPaths.sort()).toEqual(["node_modules/react/index.js", "somic.runtime.json"]);
    expect(result.trashSkipped).toBe(true);
    expect(files.rows.get("gone.txt")?.deleted).toBe(false);
    const notice = filesMirrorNotice(result) ?? "";
    expect(notice).toStartWith("Files couldn't use your ignore setting: somic.runtime.json is not valid JSON");
    expect(notice).toContain("Until it's fixed, Files copies everything.");
    expect(notice).not.toContain('`"ignore": ["node_modules/"]`');
  });

  test("Studio's stream and write temps on the Drive never show in Files", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile("videos/.somic-stream-11111111-1111-4111-8111-111111111111.part", enc("half a video"));
    await lease.writeFile(".somic-write-0011223344556677", enc("mid-write"));
    await lease.writeFile("videos/cut.part", enc("a user's own .part file"));
    const result = await refresh();
    expect(result.writtenPaths).toEqual(["videos/cut.part"]);
    expect([...files.rows.keys()]).toEqual(["videos/cut.part"]);
  });

  test("the project's own Claude settings and skills are project files that reach Files", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile(".claude/skills/my-skill/SKILL.md", enc("mine"));
    await lease.writeFile(".claude/settings.json", enc("{}"));
    const result = await refresh();
    expect(result.writtenPaths.sort()).toEqual([".claude/settings.json", ".claude/skills/my-skill/SKILL.md"]);
    expect([...files.rows.keys()].sort()).toEqual([".claude/settings.json", ".claude/skills/my-skill/SKILL.md"]);
  });

  test("fresh Drive: installed node_modules stays out, somic.runtime.json lands in Files", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: ["node_modules/"] })));
    for (let i = 0; i < 20; i++) await lease.writeFile(`node_modules/pkg-${i}/index.js`, enc("x"));
    await lease.writeFile("src/app.ts", enc("app"));
    const result = await refresh();
    expect(result.writtenPaths.sort()).toEqual(["somic.runtime.json", "src/app.ts"]);
    expect([...files.rows.keys()].some((path) => path.startsWith("node_modules/"))).toBe(false);
  });

  test("an over-cap file keeps its row, is never read, is marked stale on change and trashed only when gone", async () => {
    const { lease, files, reads, refresh } = await setup();
    const big = new Uint8Array(OVER_CAP);
    await lease.writeFile("media/raw.mov", big);
    files.put("media/raw.mov", null, OVER_CAP);
    const first = await refresh();
    expect(first.stalePaths).toEqual([]);
    expect(reads).not.toContain("media/raw.mov");
    expect(files.rows.get("media/raw.mov")?.seen?.size).toBe(OVER_CAP);

    await lease.writeFile("media/raw.mov", new Uint8Array(OVER_CAP + 1));
    const changed = await refresh();
    expect(changed.stalePaths).toEqual(["media/raw.mov"]);
    expect(changed.trashedPaths).toEqual([]);
    expect(files.rows.get("media/raw.mov")?.stale).toBe(true);
    expect((await refresh()).stalePaths).toEqual(["media/raw.mov"]);

    files.put("media/raw.mov", null, OVER_CAP + 1);
    expect((await refresh()).stalePaths).toEqual([]);
    expect(files.rows.get("media/raw.mov")?.stale).toBe(false);

    await lease.remove("media/raw.mov");
    expect((await refresh()).trashedPaths).toEqual(["media/raw.mov"]);
    expect(reads).not.toContain("media/raw.mov");
  });

  test("a new file over the size cap gets no row, and the turn-end note names it and the stale ones", async () => {
    const { lease, files, reads, refresh } = await setup();
    await lease.writeFile("site-export.zip", new Uint8Array(OVER_CAP));
    await lease.writeFile("small.txt", enc("fits"));
    const result = await refresh();
    expect(result.tooLargePaths).toEqual(["site-export.zip"]);
    expect(files.rows.has("site-export.zip")).toBe(false);
    expect(reads).not.toContain("site-export.zip");
    expect(filesMirrorNotice(result)).toBe(
      "1 file is over the Files size limit (20 MB, 512 MB for videos), so the latest version stays on the project computer only: `site-export.zip`.",
    );
    const many = Array.from({ length: 7 }, (_, i) => `big-${i}.bin`);
    expect(filesMirrorNotice({ ...result, tooLargePaths: many.slice(0, 6), stalePaths: many.slice(6) })).toBe(
      "7 files are over the Files size limit (20 MB, 512 MB for videos), so the latest version stays on the project computer only: `big-0.bin`, `big-1.bin`, `big-2.bin`, `big-3.bin`, `big-4.bin` and 2 more.",
    );
  });

  test("a row another settlement moved once is re-read and gets the Drive's bytes on one retry", async () => {
    const { lease, files, refresh } = await setup();
    files.put("page.html", enc("v1"));
    await lease.writeFile("page.html", enc("drive v3"));
    let raced = false;
    files.hooks.beforeWrite = async (path) => {
      if (path !== "page.html" || raced) return;
      raced = true;
      // A concurrent settlement lands an older Drive state in Files after this refresh listed the row.
      files.put("page.html", enc("settled v2"));
    };
    const result = await refresh();
    expect(result.conflictPaths).toEqual([]);
    expect(result.writtenPaths).toEqual(["page.html"]);
    expect(new TextDecoder().decode(files.rows.get("page.html")?.bytes)).toBe("drive v3");

    // A concurrent Files save already holds the Drive's bytes: the retry finds nothing to write.
    raced = false;
    await lease.writeFile("page.html", enc("files save v4"));
    files.hooks.beforeWrite = async (path) => {
      if (path !== "page.html" || raced) return;
      raced = true;
      files.put("page.html", enc("files save v4"));
    };
    const saved = await refresh();
    expect(saved.conflictPaths).toEqual([]);
    expect(saved.writtenPaths).toEqual([]);
    expect(new TextDecoder().decode(files.rows.get("page.html")?.bytes)).toBe("files save v4");
  });

  test("a path three settlements race keeps retrying from the Drive's bytes until Files holds them", async () => {
    const { lease, files, refresh } = await setup();
    files.put("page.html", enc("v1"));
    await lease.writeFile("page.html", enc("drive latest"));
    let races = 0;
    files.hooks.beforeWrite = async (path) => {
      if (path !== "page.html" || races >= 3) return;
      races += 1;
      files.put("page.html", enc(`older settlement ${races}`));
    };
    const result = await refresh();
    expect(races).toBe(3);
    expect(result.conflictPaths).toEqual([]);
    expect(isFilesMirrorCaughtUp(result)).toBe(true);
    expect(new TextDecoder().decode(files.rows.get("page.html")?.bytes)).toBe("drive latest");
  });

  test("compare-and-set: a row written after the scan started is neither overwritten nor trashed", async () => {
    const { lease, files, refresh } = await setup();
    files.put("page.html", enc("v1"));
    await lease.writeFile("page.html", enc("drive v2"));
    files.hooks.beforeWrite = async (path) => {
      if (path === "page.html") files.put("page.html", enc("files write v3"));
    };
    const raced = await refresh();
    expect(raced.conflictPaths).toEqual(["page.html"]);
    expect(isFilesMirrorCaughtUp(raced)).toBe(false);
    expect(new TextDecoder().decode(files.rows.get("page.html")?.bytes)).toBe("files write v3");

    files.hooks.beforeWrite = async () => {};
    files.put("trash-me.txt", enc("a"));
    const store = files.store;
    const racingTrash = {
      ...store,
      trash: async (input: Parameters<typeof store.trash>[0]) => {
        files.put("trash-me.txt", enc("rewritten"));
        return store.trash(input);
      },
    };
    const result = await refreshFilesMirror({
      lease,
      access: { readBootstrappedDriveId: async () => "drive_a" },
      store: racingTrash,
      scope: { kind: "project" },
    });
    expect(result.trashedPaths).not.toContain("trash-me.txt");
    expect(files.rows.get("trash-me.txt")?.deleted).toBe(false);
  });

  test("at the scan caps it trashes nothing and reports an incomplete mirror", async () => {
    const { lease, files, refresh } = await setup();
    files.put("keep-me.txt", enc("not on the Drive"));
    for (let i = 0; i < 5; i++) await lease.writeFile(`d${i}/f.txt`, enc(`f${i}`));
    for (const limits of [
      { maxEntries: 3, maxDirectories: 100 },
      { maxEntries: 1000, maxDirectories: 2 },
    ]) {
      const result = await refresh({ kind: "project" }, { limits });
      expect(result.complete).toBe(false);
      expect(result.trashSkipped).toBe(true);
      expect(result.trashedPaths).toEqual([]);
    }
    expect(files.rows.get("keep-me.txt")?.deleted).toBe(false);
  });

  test("a capped refresh fails closed, never edits the project's config and asks nothing of the user", async () => {
    const { lease, files, refresh } = await setup();
    const config = JSON.stringify({ dev_command: "bun dev" });
    await lease.writeFile("somic.runtime.json", enc(config));
    files.put("keep-me.txt", enc("not on the Drive"));
    for (let i = 0; i < 5; i++) await lease.writeFile(`node_modules/p${i}/index.js`, enc("module"));
    // A background, pre-destroy or Files-write refresh: only the turn end, which tells the chat, adds ignore entries.
    const result = await refresh({ kind: "project" }, { limits: { maxEntries: 1000, maxDirectories: 4 } });
    expect(result.complete).toBe(false);
    expect(result.trashedPaths).toEqual([]);
    expect(files.rows.get("keep-me.txt")?.deleted).toBe(false);
    expect(await readText(lease, "somic.runtime.json")).toBe(config);
    // The Files-page banner says Files may be behind (`files_mirror_incomplete`); the chat stays quiet.
    expect(filesMirrorNotice(result)).toBeNull();
  });

  test("a file Files may not read gets a permissions note", async () => {
    const { lease, refresh } = await setup();
    await lease.writeFile("node_modules/react/index.js", enc("module"));
    const result = await refresh();
    const unreadable = {
      ...result,
      complete: false,
      unreadablePaths: ["m.txt", "unzipped/"],
    };
    expect(filesMirrorNotice(unreadable)).toBe(
      "Files couldn't read 2 files (permissions), so nothing was removed from Files and the latest version stays on the project computer only: `m.txt`, `unzipped/`.",
    );
    expect(filesMirrorNotice({ ...unreadable, unreadablePaths: [] })).toBeNull();
  });

  test("an unusable ignore setting trashes nothing", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile("somic.runtime.json", enc("{broken"));
    files.put("absent.txt", enc("a"));
    const result = await refresh();
    expect(result.complete).toBe(true);
    expect(result.trashSkipped).toBe(true);
    expect(files.rows.get("absent.txt")?.deleted).toBe(false);
  });

  test("a listed-paths refresh touches only those paths", async () => {
    const { lease, files, refresh } = await setup();
    files.put("other.txt", enc("not on the Drive, outside the scope"));
    files.put("docs/old.md", enc("old"));
    await lease.writeFile("docs/new.md", enc("new"));
    await lease.writeFile("elsewhere.txt", enc("not in scope"));
    const result = await refresh({ kind: "paths", paths: ["docs", ".studio/preview", "../escape"] });
    expect(result.writtenPaths).toEqual(["docs/new.md"]);
    expect(result.trashedPaths).toEqual(["docs/old.md"]);
    expect(files.rows.get("other.txt")?.deleted).toBe(false);
    expect(files.rows.has("elsewhere.txt")).toBe(false);
  });

  test("a failed refresh heals at the next one", async () => {
    const { lease, files, refresh } = await setup();
    await lease.writeFile("a.txt", enc("a"));
    const store = files.store;
    let fail = true;
    const flaky = {
      ...store,
      writeVersion: async (input: Parameters<typeof store.writeVersion>[0]) => {
        if (fail) throw new Error("storage down");
        return store.writeVersion(input);
      },
    };
    const access = { readBootstrappedDriveId: async () => "drive_a" };
    await expect(refreshFilesMirror({ lease, access, store: flaky, scope: { kind: "project" } })).rejects.toThrow(
      "storage down",
    );
    fail = false;
    expect((await refresh()).writtenPaths).toEqual(["a.txt"]);
  });
});

describe("Files mirror throughput", () => {
  const FILES = 1_000;

  test("1,000 changed files take O(batches) VM reads, not one per file, and their writes run in parallel", async () => {
    const { fake, lease, files, refresh } = await setup();
    for (let i = 0; i < FILES; i++) await lease.writeFile(`src/f${i}.ts`, enc(`export const v = ${i};`));
    // Every VM command and every Files write takes a while, as on a real VM and store.
    fake.state.beforeReadFiles = () => Bun.sleep(20);
    let inFlight = 0;
    let peak = 0;
    files.hooks.beforeWrite = async () => {
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(2);
      inFlight--;
    };
    const result = await refresh();
    expect(result.writtenPaths).toHaveLength(FILES);
    expect(files.rows.get("src/f999.ts")?.bytes).toEqual(enc("export const v = 999;"));
    // 1,000 files in batches of 64: 16 VM commands, never 1,000.
    const sourceReads = fake.state.readBatches.filter((batch) => batch.some((path) => path.startsWith("src/")));
    expect(sourceReads).toHaveLength(Math.ceil(FILES / MIRROR_READ_BATCH_FILES));
    // Parallel writes are proven by the peak, not a wall-clock bound that shared CI runners miss.
    expect(peak).toBe(MIRROR_CONCURRENCY);
  });

  test("a few files still spread over every lane; a big batch is cut at its byte budget", () => {
    const small = Array.from({ length: 100 }, () => ({ size: 1 }));
    expect(mirrorReadBatches(small).map((batch) => batch.length)).toEqual([13, 13, 13, 13, 13, 13, 13, 9]);
    const big = Array.from({ length: 3 }, () => ({ size: MIRROR_READ_BATCH_BYTES / 2 }));
    expect(mirrorReadBatches(big).map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(mirrorReadBatches([])).toEqual([]);
  });

  // Eight lanes used to read 20-100 MiB files at once, each as one base64 command result.
  test("a file over the batch byte budget is read alone, never alongside another read", async () => {
    const { fake, lease, refresh } = await setup();
    const sizes = new Map<string, number>();
    for (let i = 0; i < 3; i++) {
      const bytes = new Uint8Array(MIRROR_READ_BATCH_BYTES + 1).fill(i);
      await lease.writeFile(`media/clip${i}.bin`, bytes);
      sizes.set(`media/clip${i}.bin`, bytes.length);
    }
    for (let i = 0; i < 40; i++) await lease.writeFile(`src/f${i}.ts`, enc(`${i}`));
    let inFlight = 0;
    let oversizedInFlight = false;
    const overlaps: string[][] = [];
    fake.state.beforeReadFiles = async () => {
      const batch = fake.state.readBatches.at(-1) ?? [];
      const oversized = batch.some((path) => (sizes.get(path) ?? 0) > MIRROR_READ_BATCH_BYTES);
      if (oversizedInFlight || (oversized && (inFlight > 0 || batch.length > 1))) overlaps.push(batch);
      inFlight++;
      oversizedInFlight ||= oversized;
      await Bun.sleep(5);
      inFlight--;
      if (oversized) oversizedInFlight = false;
    };
    const result = await refresh();
    expect(result.writtenPaths).toHaveLength(43);
    expect(overlaps).toEqual([]);
    // Each one is its own single-file read (the lease exports it raw), never part of a batch.
    expect(fake.state.readBatches.filter((batch) => batch.some((path) => sizes.has(path)))).toEqual(
      [...sizes.keys()].map((path) => [path]),
    );
  });

  test("an aborted refresh stops between batches and writes no more", async () => {
    const { fake, lease, files, refresh } = await setup();
    for (let i = 0; i < 200; i++) await lease.writeFile(`f${i}.txt`, enc(`${i}`));
    const abort = new AbortController();
    fake.state.beforeReadFiles = async () => abort.abort(new Error("stopped"));
    await expect(refresh({ kind: "project" }, { signal: abort.signal })).rejects.toThrow("stopped");
    expect(files.rows.size).toBe(0);
  });
});

describe("isPathOwedToDrive", () => {
  const shadow = (notOnDrive: boolean) => ({
    fileId: "copy",
    versionId: "v-copy",
    sizeBytes: 4,
    checksum: null,
    notOnDrive,
  });

  test("a path is owed when its listed row or any older copy at it still waits for the Drive", () => {
    expect(isPathOwedToDrive({ notOnDrive: true })).toBe(true);
    expect(isPathOwedToDrive({ notOnDrive: false, shadows: [shadow(false), shadow(true)] })).toBe(true);
  });

  test("a path with nothing owed is not", () => {
    expect(isPathOwedToDrive({ notOnDrive: false })).toBe(false);
    expect(isPathOwedToDrive({ shadows: [shadow(false)] })).toBe(false);
  });
});
