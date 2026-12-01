import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { lstat, mkdtemp, open, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIRECTORY_OPEN_FLAGS,
  DirectoryBoundFileSupersededError,
  replaceFileInDirectoryIfBoundWithIdentity,
  writeFileExclusiveInDirectoryAt,
} from "../directory-fd.ts";

// The conditional replace a visual-editor save makes on the host tree: the
// original is set aside before it is checked, so these cases pin what happens
// while the page's name is empty.
describe("replaceFileInDirectoryIfBoundWithIdentity", () => {
  test("asks whether the original is still being written only once it is set aside, and keeps it when it is", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-still-written-"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const original = Buffer.from("read");
      const identity = writeFileExclusiveInDirectoryAt(rootHandle.fd, "page.html", original);
      const seen: string[][] = [];
      const ask = (answer: boolean) => (file: { dev: number | bigint; ino: number | bigint }) => {
        // The page's name no longer reaches the original: only the quarantine holds it.
        seen.push(readdirSync(root).filter((name) => name === "page.html"));
        expect(BigInt(file.ino)).toBe(BigInt(identity.ino));
        return answer;
      };
      expect(() =>
        replaceFileInDirectoryIfBoundWithIdentity(rootHandle.fd, "page.html", identity, original, "mine", {
          stillWritten: ask(true),
        }),
      ).toThrow();
      // Kept: the same file, restored at its name, and nothing else left behind.
      expect((await lstat(join(root, "page.html"))).ino).toBe(Number(identity.ino));
      expect(await readFile(join(root, "page.html"), "utf8")).toBe("read");
      expect(await readdir(root)).toEqual(["page.html"]);
      replaceFileInDirectoryIfBoundWithIdentity(rootHandle.fd, "page.html", identity, original, "mine", {
        stillWritten: ask(false),
      });
      expect(await readFile(join(root, "page.html"), "utf8")).toBe("mine");
      expect(seen).toEqual([[], []]);
    } finally {
      await rootHandle.close();
    }
  });

  test("names both kept copies when another writer recreates the name while the original is set aside", async () => {
    const root = await mkdtemp(join(tmpdir(), "directory-fd-superseded-"));
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const original = Buffer.from("read");
      const identity = writeFileExclusiveInDirectoryAt(rootHandle.fd, "page.html", original);
      const recreate = () => {
        writeFileExclusiveInDirectoryAt(rootHandle.fd, "page.html", "theirs");
        return false;
      };
      let error: unknown;
      try {
        replaceFileInDirectoryIfBoundWithIdentity(rootHandle.fd, "page.html", identity, original, "mine", {
          stillWritten: recreate,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(DirectoryBoundFileSupersededError);
      const { quarantineName, replacementName } = error as DirectoryBoundFileSupersededError;
      expect(await readFile(join(root, "page.html"), "utf8")).toBe("theirs");
      expect(await readFile(join(root, quarantineName), "utf8")).toBe("read");
      expect(await readFile(join(root, replacementName ?? ""), "utf8")).toBe("mine");
      expect((await readdir(root)).sort()).toEqual([quarantineName, replacementName ?? "", "page.html"].sort());
    } finally {
      await rootHandle.close();
    }
  });
});
