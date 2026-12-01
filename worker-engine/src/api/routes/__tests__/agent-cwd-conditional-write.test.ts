import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __test__withNativeDirectoryApi } from "@/agent/directory-fd.ts";
import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import { WorkerError } from "../../../shared/index.ts";
import {
  type DrivePlacement,
  lockSessionFileForSave,
  placeSessionFileOnDrive,
  writeHostFileIfUnchanged,
} from "../agent-cwd-conditional-write.ts";
import { fileContentHash, SESSION_FILE_CHANGED } from "../agent-cwd-write-precondition.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const sha = (text: string) => fileContentHash(new TextEncoder().encode(text));

/** A Drive holding `onDrive` at the page (null: nothing there), placing like the real DriveWrite. */
function fakeDrive(onDrive: string | null) {
  const state = { page: onDrive, calls: [] as string[] };
  const lease = {
    async readFiles(files: readonly { path: string }[]) {
      return new Map(
        files.map(({ path }) => [path, state.page === null ? null : new TextEncoder().encode(state.page)]),
      );
    },
  } as unknown as ProjectDriveLease;
  return {
    state,
    lease,
    async placeStaged(temp: string, path: string, options?: { replace?: boolean }) {
      state.calls.push(`plain ${temp} -> ${path} replace=${options?.replace === true}`);
      if (state.page !== null && options?.replace !== true) return "exists" as const;
      state.page = "mine";
      return "renamed" as const;
    },
    async placeStagedIfUnchanged(temp: string, path: string, sha256: string) {
      state.calls.push(`if ${sha256.slice(0, 8)} ${temp} -> ${path}`);
      if (state.page === null) return "changed" as const;
      if (sha(state.page) !== sha256) return "changed" as const;
      state.page = "mine";
      return "renamed" as const;
    },
  };
}
const place = (drive: ReturnType<typeof fakeDrive>, placement: DrivePlacement) =>
  placeSessionFileOnDrive(drive, { temp: ".t", path: "index.html", placement });
const refused = { code: SESSION_FILE_CHANGED, statusCode: 412 };

describe("session-file conditional save steps", () => {
  test("the save lock takes the project row, then the path, in the Files upsert's order", async () => {
    const sql: string[] = [];
    const client = {
      async query(text: string) {
        sql.push(text);
        return { rows: [] };
      },
    } as unknown as Parameters<typeof lockSessionFileForSave>[0];
    await lockSessionFileForSave(client, PROJECT, "index.html");
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain("FROM projects WHERE id = $1 FOR KEY SHARE");
    expect(sql[1]).toContain("pg_advisory_xact_lock(hashtextextended('project-file:'");
  });

  test("an unconditional save replaces whatever the Drive holds", async () => {
    const drive = fakeDrive("theirs");
    await place(drive, { kind: "replace" });
    expect(drive.state.calls).toEqual(["plain .t -> index.html replace=true"]);
    expect(drive.state.page).toBe("mine");
  });

  test("a conditional save places only over the bytes read, and refuses with the 412 otherwise", async () => {
    const landed = fakeDrive("read");
    await place(landed, { kind: "unless-changed", sha256: sha("read") });
    expect(landed.state.page).toBe("mine");

    const changed = fakeDrive("theirs");
    const attempt = place(changed, { kind: "unless-changed", sha256: sha("read") });
    await expect(attempt).rejects.toBeInstanceOf(WorkerError);
    await expect(attempt).rejects.toMatchObject(refused);
    expect(changed.state.page).toBe("theirs");
  });

  test("a version owed to the Drive lands over nothing or a known older version, never over another chat's file", async () => {
    const owed = (onDrive: string | null) => ({
      drive: fakeDrive(onDrive),
      placement: {
        kind: "absent-or-known",
        sha256: sha("read"),
        olderSha256s: [sha("older")],
        maxBytes: 1024,
      } as const,
    });
    for (const onDrive of [null, "older", "read"]) {
      const { drive, placement } = owed(onDrive);
      await place(drive, placement);
      expect(drive.state.page).toBe("mine");
    }
    const { drive, placement } = owed("another chat, newer");
    await expect(place(drive, placement)).rejects.toMatchObject(refused);
    expect(drive.state.page).toBe("another chat, newer");
    // Never a plain replace: an unknown file is checked against the bytes read.
    expect(drive.state.calls).toEqual([`if ${sha("read").slice(0, 8)} .t -> index.html`]);
  });

  test("a Drive read that fails before an owed version's placement removes the staged temp", async () => {
    const removed: string[] = [];
    const drive = fakeDrive(null);
    const failing = {
      ...drive,
      lease: {
        readFiles: async () => {
          throw new Error("VM unavailable");
        },
        remove: async (path: string) => {
          removed.push(path);
        },
      } as unknown as ProjectDriveLease,
    };
    await expect(
      placeSessionFileOnDrive(failing, {
        temp: ".t",
        path: "index.html",
        placement: { kind: "absent-or-known", sha256: sha("read"), olderSha256s: [], maxBytes: 1024 },
      }),
    ).rejects.toThrow("VM unavailable");
    expect(removed).toEqual([".t"]);
    expect(drive.state.calls).toEqual([]);
  });

  test("staged bytes that vanished fail the save instead of reporting it written", async () => {
    const vanished = {
      ...fakeDrive(null),
      placeStaged: async () => "absent" as const,
      placeStagedIfUnchanged: async () => "absent" as const,
    };
    for (const placement of [{ kind: "replace" }, { kind: "unless-changed", sha256: sha("read") }] as const) {
      await expect(placeSessionFileOnDrive(vanished, { temp: ".t", path: "index.html", placement })).rejects.toThrow(
        "Staged Drive bytes disappeared before placement",
      );
    }
  });
});

describe("conditional save into the host tree", () => {
  let dir: string;
  let fd: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "somic-host-if-unchanged-"));
    fd = openSync(dir, "r");
  });
  afterEach(() => {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  });
  const body = new TextEncoder().encode("mine");
  const readNow = () => {
    const data = readFileSync(join(dir, "page.html"));
    const st = statSync(join(dir, "page.html"));
    return { identity: { dev: st.dev, ino: st.ino }, data };
  };

  test("replaces the file it read, and creates a missing one", () => {
    writeFileSync(join(dir, "page.html"), "read");
    writeHostFileIfUnchanged(fd, "page.html", readNow(), body, true);
    expect(readFileSync(join(dir, "page.html"), "utf8")).toBe("mine");
    writeHostFileIfUnchanged(fd, "new.html", null, body, true);
    expect(readFileSync(join(dir, "new.html"), "utf8")).toBe("mine");
  });

  test("refuses with the 412, keeping their file, when another chat wrote it after the read", () => {
    writeFileSync(join(dir, "page.html"), "read");
    const read = readNow();
    // Another chat's agent replaces the page (a new inode) after the read.
    writeFileSync(join(dir, "page.html.new"), "theirs");
    require("node:fs").renameSync(join(dir, "page.html.new"), join(dir, "page.html"));
    expect(() => writeHostFileIfUnchanged(fd, "page.html", read, body, true)).toThrow(
      expect.objectContaining(refused) as unknown as Error,
    );
    expect(readFileSync(join(dir, "page.html"), "utf8")).toBe("theirs");
    // A page that was missing when read and that another chat created since.
    writeFileSync(join(dir, "created.html"), "theirs");
    expect(() => writeHostFileIfUnchanged(fd, "created.html", null, body, true)).toThrow(
      expect.objectContaining(refused) as unknown as Error,
    );
    expect(readFileSync(join(dir, "created.html"), "utf8")).toBe("theirs");
  });

  /** Save over `read` while another chat's agent writes `theirs` to the page by name, right after the original is set aside. */
  const saveWhileRecreated = (theirs: string, readHeldByFiles: boolean) => {
    writeFileSync(join(dir, "page.html"), "read");
    const read = readNow();
    let recreated = false;
    __test__withNativeDirectoryApi(
      (real) => ({
        renameat: (...args: Parameters<typeof real.renameat>) => {
          const result = real.renameat(...args);
          if (!recreated) {
            recreated = true;
            writeFileSync(join(dir, "page.html"), theirs, { flag: "a" });
          }
          return result;
        },
      }),
      () =>
        expect(() => writeHostFileIfUnchanged(fd, "page.html", read, body, readHeldByFiles)).toThrow(
          expect.objectContaining(refused) as unknown as Error,
        ),
    );
    expect(recreated).toBe(true);
    expect(readFileSync(join(dir, "page.html"), "utf8")).toBe(theirs);
  };

  test("refuses with the 412 and leaves no copy behind when another chat recreates a page Files holds", () => {
    saveWhileRecreated("theirs", true);
    expect(readdirSync(dir)).toEqual(["page.html"]);
  });

  test("keeps the set-aside page when only it holds what an appending writer wrote before", () => {
    // `cat >> page.html` while the name was empty: the new file holds only the new part.
    saveWhileRecreated(" + part two", false);
    const kept = readdirSync(dir).filter((name) => name !== "page.html");
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dir, kept[0] ?? ""), "utf8")).toBe("read");
  });

  // Descriptors are listed through /proc, which only the Linux worker has.
  test.skipIf(process.platform !== "linux")(
    "refuses with the 412 while an agent still holds the page open for writing, so its write lands",
    () => {
      writeFileSync(join(dir, "page.html"), "read");
      const read = readNow();
      // An agent opened the page before the save and is still writing it.
      const agent = openSync(join(dir, "page.html"), "a");
      try {
        expect(() => writeHostFileIfUnchanged(fd, "page.html", read, body, true)).toThrow(
          expect.objectContaining(refused) as unknown as Error,
        );
        writeSync(agent, " + theirs");
      } finally {
        closeSync(agent);
      }
      expect(readFileSync(join(dir, "page.html"), "utf8")).toBe("read + theirs");
      // A reader holding the page open does not block the save.
      const reader = openSync(join(dir, "page.html"), "r");
      try {
        writeHostFileIfUnchanged(fd, "page.html", readNow(), body, true);
      } finally {
        closeSync(reader);
      }
      expect(readFileSync(join(dir, "page.html"), "utf8")).toBe("mine");
    },
  );

  // Linux only, as above: the writer is found through /proc.
  test.skipIf(process.platform !== "linux")(
    "a refused save keeps a set-aside page an agent still writes, even when the name is recreated meanwhile",
    () => {
      writeFileSync(join(dir, "page.html"), "read");
      const read = readNow();
      // An agent opened the page before the save and keeps writing it.
      const agent = openSync(join(dir, "page.html"), "a");
      let raced = false;
      try {
        __test__withNativeDirectoryApi(
          (real) => ({
            renameExclusive: (...args: Parameters<typeof real.renameExclusive>) => {
              if (!raced) {
                raced = true;
                // While the original is set aside: the agent appends to it, and
                // another chat's agent creates the page by name.
                writeSync(agent, " + appended");
                writeFileSync(join(dir, "page.html"), "theirs");
              }
              return real.renameExclusive(...args);
            },
          }),
          () =>
            expect(() => writeHostFileIfUnchanged(fd, "page.html", read, body, true)).toThrow(
              expect.objectContaining(refused) as unknown as Error,
            ),
        );
      } finally {
        closeSync(agent);
      }
      expect(raced).toBe(true);
      expect(readFileSync(join(dir, "page.html"), "utf8")).toBe("theirs");
      // The agent's write is in the set-aside copy, which stays.
      const kept = readdirSync(dir).filter((name) => name !== "page.html");
      expect(kept.map((name) => readFileSync(join(dir, name), "utf8"))).toEqual(["read + appended"]);
    },
  );
});
