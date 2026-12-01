import { describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearChatContextDirectoryContentsBounded } from "../chat-context-cleanup.ts";
import { DIRECTORY_OPEN_FLAGS } from "../directory-fd.ts";

describe("bounded chat-context cleanup", () => {
  test("detects concurrent growth with a second bounded pass before mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-cleanup-growth-"));
    await writeFile(join(root, "preserve.txt"), "preserve");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(() =>
        clearChatContextDirectoryContentsBounded(handle.fd, {
          limits: { maxDepth: 4, maxEntries: 1 },
          beforeMutation: () => {
            writeFileSync(join(root, "growth.txt"), "growth");
          },
        }),
      ).toThrow(/entry-count limit|changed before bounded cleanup/);
    } finally {
      await handle.close();
    }
    expect(await readFile(join(root, "preserve.txt"), "utf8")).toBe("preserve");
    expect(await readFile(join(root, "growth.txt"), "utf8")).toBe("growth");
  });

  test("iteratively clears a bounded deep tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-cleanup-tree-"));
    await mkdir(join(root, "one", "two"), { recursive: true });
    await writeFile(join(root, "one", "two", "state.txt"), "state");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(
        clearChatContextDirectoryContentsBounded(handle.fd, {
          limits: { maxDepth: 2, maxEntries: 3 },
        }),
      ).toBe(3);
    } finally {
      await handle.close();
    }
  });

  test("rejects a parent swap immediately before a leaf mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-cleanup-parent-swap-"));
    const originalParent = join(root, "parent");
    const parkedParent = join(root, "parked-parent");
    await mkdir(originalParent);
    await writeFile(join(originalParent, "preserve.txt"), "preserve");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(() =>
        clearChatContextDirectoryContentsBounded(handle.fd, {
          limits: { maxDepth: 2, maxEntries: 4 },
          beforeEntryMutation: (relativePath) => {
            if (relativePath !== "parent/preserve.txt") return;
            renameSync(originalParent, parkedParent);
            mkdirSync(originalParent);
            writeFileSync(join(originalParent, "victim.txt"), "victim");
          },
        }),
      ).toThrow("chat context changed during bounded cleanup");
    } finally {
      await handle.close();
    }
    expect(await readFile(join(parkedParent, "preserve.txt"), "utf8")).toBe("preserve");
    expect(await readFile(join(originalParent, "victim.txt"), "utf8")).toBe("victim");
  });
});
