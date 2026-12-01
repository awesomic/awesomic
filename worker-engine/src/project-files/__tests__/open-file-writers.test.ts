import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __test__mapsLineWritesFile, fileOpenForWriting } from "../open-file-writers.ts";

// Descriptors are listed through /proc, which only the Linux worker has.
describe.skipIf(process.platform !== "linux")("fileOpenForWriting", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "somic-open-writers-"));
    file = join(dir, "page.html");
    writeFileSync(file, "page");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const identity = () => {
    const st = statSync(file);
    return { dev: st.dev, ino: st.ino };
  };
  const holding = (flags: string, check: () => void) => {
    const fd = openSync(file, flags);
    try {
      check();
    } finally {
      closeSync(fd);
    }
  };

  test("a file nobody holds open is not being written", () => {
    expect(fileOpenForWriting(identity())).toBe(false);
  });

  test("a descriptor opened for appending, writing or both counts; a read-only one does not", () => {
    for (const flags of ["a", "r+", "w"]) holding(flags, () => expect(fileOpenForWriting(identity())).toBe(true));
    holding("r", () => expect(fileOpenForWriting(identity())).toBe(false));
    expect(fileOpenForWriting(identity())).toBe(false);
  });

  test("a writer of another file does not count", () => {
    writeFileSync(join(dir, "other.html"), "other");
    const other = openSync(join(dir, "other.html"), "a");
    try {
      expect(fileOpenForWriting(identity())).toBe(false);
    } finally {
      closeSync(other);
    }
  });
});

describe("a /proc entry is matched at the precision of the identity it is compared with", () => {
  // The caller's identity comes from a plain `fstat`: an inode past 2^53 is a
  // rounded double there, while /proc prints it exactly.
  const exact = 2n ** 53n + 1n;
  const file = { dev: (0xfd << 8) | 0x01, ino: Number(exact) };
  const mapping = (perms: string, device: string, inode: bigint) =>
    `7f0000000000-7f0000001000 ${perms} 00000000 ${device} ${inode} /work/page.html`;

  test("a shared writable mapping of the file is seen even past 2^53", () => {
    // The identity lost the last bit: an exact comparison never matches.
    expect(BigInt(file.ino)).not.toBe(exact);
    expect(__test__mapsLineWritesFile(mapping("rw-s", "fd:01", exact), file)).toBe(true);
  });

  test("a read-only or private mapping, another inode or another device does not count", () => {
    expect(__test__mapsLineWritesFile(mapping("r--s", "fd:01", exact), file)).toBe(false);
    expect(__test__mapsLineWritesFile(mapping("rw-p", "fd:01", exact), file)).toBe(false);
    expect(__test__mapsLineWritesFile(mapping("rw-s", "fd:01", exact + 4n), file)).toBe(false);
    expect(__test__mapsLineWritesFile(mapping("rw-s", "fd:02", exact), file)).toBe(false);
    expect(__test__mapsLineWritesFile("7f0000000000-7f0000001000 rw-s 00000000 00:00 0", file)).toBe(false);
  });

  test("a device past the old 8-bit major and minor encodes as Linux does", () => {
    // major 0x103, minor 0x12345 in glibc's dev_t layout.
    const dev = ((0x103 & 0xfff) << 8) | (0x12345 & 0xff) | ((0x12345 & ~0xff) << 12);
    expect(__test__mapsLineWritesFile(mapping("rw-s", "103:12345", 7n), { dev, ino: 7 })).toBe(true);
  });
});
