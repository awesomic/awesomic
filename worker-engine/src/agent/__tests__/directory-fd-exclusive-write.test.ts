import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, open, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIRECTORY_OPEN_FLAGS, writeFileExclusiveInDirectoryAt } from "../directory-fd.ts";

async function withRoot(run: (root: string, rootFd: number) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "directory-fd-exclusive-write-"));
  const handle = await open(root, DIRECTORY_OPEN_FLAGS);
  try {
    await run(root, handle.fd);
  } finally {
    await handle.close();
  }
}

describe("writeFileExclusiveInDirectoryAt publishes new files atomically", () => {
  afterEach(() => {
    (fs.writeSync as unknown as { mockRestore?: () => void }).mockRestore?.();
  });

  test("a write that fails part-way leaves nothing under the final name and no temp file", async () => {
    await withRoot(async (root, rootFd) => {
      const realWriteSync = fs.writeSync;
      let calls = 0;
      // First chunk lands, then the disk is "full": a reader must never see the half.
      spyOn(fs, "writeSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
        calls += 1;
        if (calls === 1) return realWriteSync(fd, buffer, offset, Math.min(4, length));
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }) as typeof fs.writeSync);

      expect(() => writeFileExclusiveInDirectoryAt(rootFd, "page.html", Buffer.from("<html>full</html>"))).toThrow(
        "no space left on device",
      );
      expect(calls).toBe(2);
      expect(await readdir(root)).toEqual([]);
    });
  });

  test("an existing name is never replaced, reports EEXIST, and leaves no temp file", async () => {
    await withRoot(async (root, rootFd) => {
      await writeFile(join(root, "page.html"), "sibling");
      let error: NodeJS.ErrnoException | undefined;
      try {
        writeFileExclusiveInDirectoryAt(rootFd, "page.html", "mine");
      } catch (caught) {
        error = caught as NodeJS.ErrnoException;
      }
      expect(error?.code).toBe("EEXIST");
      expect(await readFile(join(root, "page.html"), "utf-8")).toBe("sibling");
      expect(await readdir(root)).toEqual(["page.html"]);
    });
  });

  test("the returned identity is the published inode", async () => {
    await withRoot(async (root, rootFd) => {
      const identity = writeFileExclusiveInDirectoryAt(rootFd, "new.html", "<new>");
      const stat = fs.statSync(join(root, "new.html"));
      expect([identity.dev, identity.ino, identity.size]).toEqual([stat.dev, stat.ino, 5]);
      expect(await readdir(root)).toEqual(["new.html"]);
    });
  });
});
