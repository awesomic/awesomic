import { dlopen, FFIType, type Pointer, ptr } from "bun:ffi";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, constants, unlinkSync, writeSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  __test__withNativeDirectoryApi,
  assertDirectoryChildBinding,
  clearDirectoryContents,
  DIRECTORY_OPEN_FLAGS,
  directoryHasAnyEntryAt,
  forEachDirectoryNameAt,
  isNonDirectoryChildAt,
  openFileForExclusiveWriteAt,
  quarantineDirectoryEntryIfPresent,
  readFileAtBounded,
  readFileAtBoundedResult,
  removeFileInDirectoryIfBoundToHash,
  renameDirectoryEntryExclusive,
  replaceFileInDirectoryIfBound,
  setFileExecutableModeAt,
  unlinkFileAt,
  writeFileAt,
  writeFileExclusiveInDirectoryAt,
} from "../directory-fd.ts";
import {
  installWorkspaceCapabilities,
  installWorkspaceCapabilitiesAtFd,
  refreshWorkspaceCapabilitiesAtFd,
} from "../subagents/bootstrap.ts";

const EAGAIN = 11;
const EIO = 5;

const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  memcpy: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
});
const EAGAIN_VALUE = new Int32Array([EAGAIN]);

/** Overwrites this thread's errno, as runtime code between two FFI calls did on the Linux runner. */
function clobberErrno(errnoLocation: Pointer): void {
  libc.symbols.memcpy(errnoLocation, ptr(EAGAIN_VALUE), 4);
}

/** mkdir's errno comes back as EAGAIN, as the separate errno read did on the Linux runner. */
function withClobberedMkdirErrno<T>(run: () => T): T {
  return __test__withNativeDirectoryApi(
    (real) => ({
      mkdirat: (parentFd, path, mode) => {
        const result = real.mkdirat(parentFd, path, mode);
        if (result < 0) clobberErrno(real.errno());
        return result;
      },
    }),
    run,
  );
}

describe("directory-fd filesystem boundary", () => {
  test("lists and clears a folder to its end even when errno is overwritten after every read (#4607)", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-clobbered-readdir-"));
    await mkdir(join(root, "skills/image-prompting"), { recursive: true });
    await writeFile(join(root, "skills/image-prompting/SKILL.md"), "skill");
    await writeFile(join(root, "notes.md"), "notes");
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      __test__withNativeDirectoryApi(
        (real) => ({
          readdirR: (directory, entry, result) => {
            const status = real.readdirR(directory, entry, result);
            clobberErrno(real.errno());
            return status;
          },
        }),
        () => {
          const names: string[] = [];
          forEachDirectoryNameAt(rootHandle.fd, (name) => names.push(name));
          expect(names.sort()).toEqual(["notes.md", "skills"]);
          expect(directoryHasAnyEntryAt(rootHandle.fd)).toBe(true);
          clearDirectoryContents(rootHandle.fd);
          expect(directoryHasAnyEntryAt(rootHandle.fd)).toBe(false);
        },
      );
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rootHandle.close();
    }
  });

  test("a listing under garbage collection writes only into its own entry buffer", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-gc-listing-"));
    const expected = Array.from({ length: 400 }, (_, index) => `file-${String(index).padStart(4, "0")}.md`);
    await Promise.all(expected.map((name) => writeFile(join(root, name), "x")));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    const FILL = 0x4141414141414141n;
    // A full collection costs time in proportion to the whole process heap, and CI runs this file in
    // one shared process where one per entry hit the 30 s timeout. A few collections give an
    // unreachable entry buffer the chance to be freed and reused by a victim; in a shared heap that
    // happens in only some scans, so each scan starts a fresh buffer and the chances compound.
    const SCANS = 8;
    const COLLECTIONS = 4;
    const victims: BigUint64Array[] = [];
    try {
      for (let scan = 0; scan < SCANS; scan++) {
        const names: string[] = [];
        forEachDirectoryNameAt(rootHandle.fd, (name) => {
          names.push(name);
          if (names.length <= COLLECTIONS) Bun.gc(true);
          victims.push(new BigUint64Array(256).fill(FILL));
        });
        expect(names.sort()).toEqual(expected);
      }
      expect(victims.filter((victim) => victim.some((word) => word !== FILL))).toHaveLength(0);
    } finally {
      await rootHandle.close();
    }
  });

  test("a failed directory read still fails the listing and the cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-failed-readdir-"));
    await writeFile(join(root, "kept.md"), "kept");
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    let closedStreams = 0;
    try {
      __test__withNativeDirectoryApi(
        (real) => ({
          readdirR: () => EIO,
          closedir: (directory) => {
            closedStreams++;
            return real.closedir(directory);
          },
        }),
        () => {
          expect(() => forEachDirectoryNameAt(rootHandle.fd, () => undefined)).toThrow(
            expect.objectContaining({ code: "ERRNO_5", message: "read retained directory stream failed with errno 5" }),
          );
          expect(() => clearDirectoryContents(rootHandle.fd)).toThrow(
            expect.objectContaining({ code: "ERRNO_5", message: "read directory stream failed with errno 5" }),
          );
        },
      );
      // Each failed scan still closed its stream.
      expect(closedStreams).toBe(2);
      expect(await readdir(root)).toEqual(["kept.md"]);
    } finally {
      await rootHandle.close();
    }
  });

  test("writes into an existing folder even when mkdir's errno reads back clobbered", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-clobbered-errno-"));
    await mkdir(join(root, ".claude/agents"), { recursive: true });
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      withClobberedMkdirErrno(() => writeFileAt(rootHandle.fd, ".claude/agents/reviewer.md", "x"));
      expect(await readFile(join(root, ".claude/agents/reviewer.md"), "utf8")).toBe("x");
    } finally {
      await rootHandle.close();
    }
  });

  test("a clobbered mkdir errno still refuses a file or a symlink where a folder belongs", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-clobbered-refuse-"));
    const outside = await mkdtemp(join(tmpdir(), "directory-fd-clobbered-outside-"));
    await writeFile(join(root, "file"), "not a folder");
    await symlink(outside, join(root, "link"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      for (const run of [withClobberedMkdirErrno, <T>(fn: () => T) => fn()]) {
        expect(() => run(() => writeFileAt(rootHandle.fd, "file/x.txt", "x"))).toThrow();
        expect(() => run(() => writeFileAt(rootHandle.fd, "link/x.txt", "x"))).toThrow();
      }
      expect(await readdir(outside)).toEqual([]);
      expect(await readFile(join(root, "file"), "utf8")).toBe("not a folder");
    } finally {
      await rootHandle.close();
    }
  });

  test("removes a streaming candidate only while inode and digest remain bound", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-hash-remove-"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const bytes = Buffer.from("verified candidate");
      const identity = writeFileExclusiveInDirectoryAt(rootHandle.fd, "candidate.bin", bytes);
      expect(
        removeFileInDirectoryIfBoundToHash(
          rootHandle.fd,
          "candidate.bin",
          identity,
          createHash("sha256").update("different").digest("hex"),
        ),
      ).toBe(false);
      expect(await readFile(join(root, "candidate.bin"))).toEqual(bytes);
      expect(
        removeFileInDirectoryIfBoundToHash(
          rootHandle.fd,
          "candidate.bin",
          identity,
          createHash("sha256").update(bytes).digest("hex"),
        ),
      ).toBe(true);
      await expect(readFile(join(root, "candidate.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rootHandle.close();
    }
  });

  test("checks directory occupancy with a first-entry abort and reports empty directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-occupancy-"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(directoryHasAnyEntryAt(rootHandle.fd)).toBe(false);
      await Promise.all(Array.from({ length: 128 }, (_, index) => writeFile(join(root, `${index}.txt`), "x")));
      expect(directoryHasAnyEntryAt(rootHandle.fd)).toBe(true);
      const source = await readFile(join(import.meta.dir, "..", "directory-fd.ts"), "utf8");
      const implementation = source.slice(
        source.indexOf("export function directoryHasAnyEntryAt"),
        source.indexOf("/** Lists names", source.indexOf("export function directoryHasAnyEntryAt")),
      );
      expect(implementation).toContain("forEachDirectoryNameAt");
      expect(implementation).toContain("throw DIRECTORY_HAS_ANY_ENTRY");
      expect(implementation).not.toContain("listDirectoryNamesAt");
    } finally {
      await rootHandle.close();
    }
  });

  test("tells a non-directory child from its inode, without following a symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-non-directory-"));
    await writeFile(join(root, "file.bin"), "x");
    await mkdir(join(root, "folder"));
    await symlink(join(root, "folder"), join(root, "link-to-folder"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(isNonDirectoryChildAt(rootHandle.fd, "file.bin")).toBe(true);
      expect(isNonDirectoryChildAt(rootHandle.fd, "link-to-folder")).toBe(true);
      expect(isNonDirectoryChildAt(rootHandle.fd, "folder")).toBe(false);
      expect(isNonDirectoryChildAt(rootHandle.fd, "missing")).toBe(false);
    } finally {
      await rootHandle.close();
    }
  });

  test("stops descriptor-bound directory enumeration as soon as the visitor rejects an entry", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-enumerate-"));
    await Promise.all(Array.from({ length: 8 }, (_, index) => writeFile(join(root, `${index}.txt`), "x")));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    let visited = 0;
    try {
      expect(() =>
        forEachDirectoryNameAt(rootHandle.fd, () => {
          visited += 1;
          if (visited > 3) throw new Error("entry limit");
        }),
      ).toThrow("entry limit");
    } finally {
      await rootHandle.close();
    }
    expect(visited).toBe(4);
  });

  test("creates a streaming destination through a retained parent without replacing a planted leaf", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-stream-write-"));
    await writeFile(join(root, "planted.txt"), "keep");
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(() => openFileForExclusiveWriteAt(rootHandle.fd, "planted.txt")).toThrow();
      const fileFd = openFileForExclusiveWriteAt(rootHandle.fd, "fresh.txt");
      try {
        expect(writeSync(fileFd, Buffer.from("streamed"))).toBe(8);
      } finally {
        closeSync(fileFd);
      }
    } finally {
      await rootHandle.close();
    }
    expect(await readFile(join(root, "planted.txt"), "utf8")).toBe("keep");
    expect(await readFile(join(root, "fresh.txt"), "utf8")).toBe("streamed");
  });

  test("publishes one directory entry without replacing a planted target", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-exclusive-"));
    await mkdir(join(root, "source"));
    await mkdir(join(root, "target"));
    await writeFile(join(root, "source", "trusted.txt"), "trusted");
    await writeFile(join(root, "target", "attacker.txt"), "attacker");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(() => renameDirectoryEntryExclusive(handle.fd, "source", handle.fd, "target")).toThrow();
    } finally {
      await handle.close();
    }

    expect(await readFile(join(root, "target", "attacker.txt"), "utf-8")).toBe("attacker");
    expect(await readFile(join(root, "source", "trusted.txt"), "utf-8")).toBe("trusted");
  });

  test("checks a child identity relative to an opened parent", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-binding-"));
    await mkdir(join(root, "child"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    const childHandle = await open(join(root, "child"), DIRECTORY_OPEN_FLAGS);
    try {
      const identity = await childHandle.stat();
      expect(() => assertDirectoryChildBinding(rootHandle.fd, "child", identity)).not.toThrow();
    } finally {
      await childHandle.close();
      await rootHandle.close();
    }
  });

  test("quarantines a symlink entry without following its target", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-quarantine-"));
    const outside = await mkdtemp(join(tmpdir(), "directory-fd-outside-"));
    await mkdir(join(root, "quarantine"));
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(root, "planted"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    const quarantineHandle = await open(join(root, "quarantine"), DIRECTORY_OPEN_FLAGS);
    try {
      expect(quarantineDirectoryEntryIfPresent(rootHandle.fd, "planted", quarantineHandle.fd, "entry")).toBe(true);
      expect(quarantineDirectoryEntryIfPresent(rootHandle.fd, "missing", quarantineHandle.fd, "missing")).toBe(false);
    } finally {
      await quarantineHandle.close();
      await rootHandle.close();
    }

    expect(await readFile(join(outside, "keep.txt"), "utf-8")).toBe("keep");
  });

  test("clears nested contents through a retained fd after the root moves", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-clear-"));
    const source = join(root, "source");
    const moved = join(root, "moved");
    const outside = await mkdtemp(join(tmpdir(), "directory-fd-outside-"));
    await mkdir(join(source, "nested"), { recursive: true });
    await writeFile(join(source, "nested", "trusted.txt"), "trusted");
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(source, "outside-link"));
    const sourceHandle = await open(source, DIRECTORY_OPEN_FLAGS);
    await rename(source, moved);
    try {
      clearDirectoryContents(sourceHandle.fd);
    } finally {
      await sourceHandle.close();
    }

    expect(await readdir(moved)).toEqual([]);
    expect(await readFile(join(outside, "keep.txt"), "utf-8")).toBe("keep");
  });

  test("atomically replaces a planted file symlink without mutating its target", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-write-"));
    const outside = await mkdtemp(join(tmpdir(), "directory-fd-write-outside-"));
    await mkdir(join(root, "nested"));
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(join(outside, "keep.txt"), join(root, "nested", "file.txt"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      writeFileAt(rootHandle.fd, "nested/file.txt", "trusted");
    } finally {
      await rootHandle.close();
    }

    expect(await readFile(join(outside, "keep.txt"), "utf-8")).toBe("keep");
    expect(await readFile(join(root, "nested", "file.txt"), "utf-8")).toBe("trusted");
    expect((await lstat(join(root, "nested", "file.txt"))).isFile()).toBe(true);
  });

  test("reads and removes a bounded nested file without following a planted leaf symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-read-"));
    const outside = await mkdtemp(join(tmpdir(), "directory-fd-read-outside-"));
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "file.txt"), "trusted");
    await writeFile(join(outside, "keep.txt"), "outside");
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(readFileAtBounded(rootHandle.fd, "nested/file.txt", 3)).toBeNull();
      expect(readFileAtBounded(rootHandle.fd, "nested/file.txt", 64)?.toString("utf-8")).toBe("trusted");
      expect(unlinkFileAt(rootHandle.fd, "nested/file.txt")).toBe(true);
      expect(readFileAtBounded(rootHandle.fd, "nested/file.txt", 64)).toBeNull();

      await symlink(join(outside, "keep.txt"), join(root, "nested", "file.txt"));
      expect(readFileAtBounded(rootHandle.fd, "nested/file.txt", 64)).toBeNull();
      expect(unlinkFileAt(rootHandle.fd, "nested/file.txt")).toBe(true);

      await link(join(outside, "keep.txt"), join(root, "nested", "file.txt"));
      expect(readFileAtBounded(rootHandle.fd, "nested/file.txt", 64)).toBeNull();
    } finally {
      await rootHandle.close();
    }

    expect(await readFile(join(outside, "keep.txt"), "utf-8")).toBe("outside");
  });

  test("refuses a file whose last name was removed between its open and its stat", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-unlinked-"));
    await writeFile(join(root, "file.txt"), "raced");
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const result = __test__withNativeDirectoryApi(
        (real) => ({
          openat: (parentFd, path, flags, mode) => {
            const fd = real.openat(parentFd, path, flags, mode);
            // The leaf open: its only name goes away before the read can stat it.
            if (fd >= 0 && (flags & constants.O_DIRECTORY) === 0) unlinkSync(join(root, "file.txt"));
            return fd;
          },
        }),
        () => readFileAtBoundedResult(rootHandle.fd, "file.txt", 64),
      );
      expect(result).toEqual({ kind: "untrusted", reason: "unsafe" });
    } finally {
      await rootHandle.close();
    }
  });

  test("reads and reapplies executable bits without widening owner-only data permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-mode-"));
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "script.sh"), "#!/bin/sh\n");
    await chmod(join(root, "nested", "script.sh"), 0o755);
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const source = readFileAtBoundedResult(rootHandle.fd, "nested/script.sh", 64);
      expect(source.kind).toBe("data");
      if (source.kind !== "data") throw new Error("trusted source read missing");
      expect(source.mode & 0o111).toBe(0o111);
      writeFileAt(rootHandle.fd, "nested/copy.sh", source.data);
      expect(setFileExecutableModeAt(rootHandle.fd, "nested/copy.sh", source.mode)).toBe(0o711);
      expect((await lstat(join(root, "nested", "copy.sh"))).mode & 0o777).toBe(0o711);

      await symlink(join(root, "nested", "script.sh"), join(root, "nested", "link.sh"));
      expect(() => setFileExecutableModeAt(rootHandle.fd, "nested/link.sh", 0o755)).toThrow(/missing or unsafe/);
    } finally {
      await rootHandle.close();
    }
  });

  test("preserves the candidate when the prepared replacement disappears before restore", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-restore-race-"));
    const target = join(root, "file.bin");
    const ready = join(root, "watcher-ready");
    const candidate = Buffer.alloc(32 * 1024 * 1024, 0x5a);
    await writeFile(target, candidate);
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    const targetHandle = await open(target, "r");
    const targetIdentity = await targetHandle.stat();
    await targetHandle.close();

    const replacementDestroyer = Bun.spawn([
      process.execPath,
      "-e",
      `
        const { readdirSync, unlinkSync, writeFileSync } = require("node:fs");
        const { join } = require("node:path");
        const directory = process.argv[1];
        writeFileSync(process.argv[2], "");
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const replacement = readdirSync(directory).find((name) => name.startsWith(".somic-restore-"));
          if (!replacement) continue;
          unlinkSync(join(directory, replacement));
          process.exit(0);
        }
        process.exit(2);
      `,
      root,
      ready,
    ]);

    try {
      const readyDeadline = Date.now() + 5_000;
      while (!(await Bun.file(ready).exists()) && Date.now() < readyDeadline) await Bun.sleep(1);
      expect(await Bun.file(ready).exists()).toBe(true);
      expect(() =>
        replaceFileInDirectoryIfBound(rootHandle.fd, "file.bin", targetIdentity, candidate, Buffer.from("original")),
      ).toThrow();
      expect(await replacementDestroyer.exited).toBe(0);
    } finally {
      replacementDestroyer.kill();
      await rootHandle.close();
    }

    expect(await readFile(target)).toEqual(candidate);
  });

  test("the directory-bound capability installer matches every provider file from the path installer", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-capabilities-"));
    const pathRoot = join(root, "path");
    const fdRoot = join(root, "fd");
    await mkdir(pathRoot);
    await mkdir(fdRoot);
    await installWorkspaceCapabilities(pathRoot, process.cwd());
    const fdHandle = await open(fdRoot, DIRECTORY_OPEN_FLAGS);
    try {
      await installWorkspaceCapabilitiesAtFd(fdHandle.fd, process.cwd());
      await writeFile(join(fdRoot, ".codex", "agents", "designer.toml"), "tampered");
      await refreshWorkspaceCapabilitiesAtFd(fdHandle.fd, process.cwd());
    } finally {
      await fdHandle.close();
    }

    expect(await readTree(fdRoot)).toEqual(await readTree(pathRoot));
  });
});

async function readTree(root: string): Promise<Record<string, string>> {
  const output: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    output[relative(root, path).split(sep).join("/")] = await readFile(path, "utf-8");
  }
  return output;
}
