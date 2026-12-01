import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIRECTORY_OPEN_FLAGS } from "../../agent/directory-fd.ts";
import { MAX_WORKSPACE_PULL_DEADLINE_MS } from "../bridge-limits.ts";
import {
  applyDescriptorBoundPagedChatContextPull,
  applyPagedChatContextPull,
  type ChatContextPrior,
  type ChatContextPullPage,
  pushImmutablePagedChatContext,
} from "../workspace-chat-context-pages.ts";
import type { WorkspacePullArchiveMetadata } from "../workspace-pull-delta.ts";

const PLAN_ID = "b".repeat(32);
const sha256Hex = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

function page(input: {
  files: Array<[string, string]>;
  indexBefore: number;
  offset: number;
  complete: boolean;
  count?: number;
}): ChatContextPullPage {
  const files = input.files.map(([path, content]) => ({ path, content: Buffer.from(content) }));
  const selectedBytes = files.reduce((total, file) => total + file.content.byteLength, 0);
  const count = input.count ?? 2;
  const metadata: WorkspacePullArchiveMetadata = {
    version: 4,
    archivePath: `.somic-pull-${"a".repeat(32)}.tar`,
    archiveBytes: Math.max(1, selectedBytes),
    manifestPath: `.somic-pull-${"a".repeat(32)}.manifest`,
    manifestBytes: 100,
    manifestCount: count,
    manifestComplete: true,
    manifestEntryCap: 0,
    manifestBytesCap: 0,
    selectedCount: files.length,
    selectedBytes,
    directoryCount: 0,
    directoryCap: 0,
    selectionComplete: input.complete,
    oversized: 0,
    fileCountCap: input.complete ? 0 : 1,
    totalCap: 0,
    baselineIdentity: null,
    hashAlgorithm: "sha256sum",
    manifestDigestComplete: true,
    paginationIdentity: PLAN_ID,
    paginationOffset: input.offset,
    paginationNextOffset: input.offset + selectedBytes,
    paginationCount: count,
    paginationIndex: input.indexBefore + files.length,
  };
  return { files, metadata };
}

interface HostFile {
  content: Buffer;
  binding: number;
}

function harness(initial: Record<string, string> = {}) {
  let nextBinding = 1;
  const host = new Map<string, HostFile>();
  for (const [path, content] of Object.entries(initial))
    host.set(path, { content: Buffer.from(content), binding: nextBinding++ });
  const capturePrior = (path: string): ChatContextPrior<number> | null => {
    const current = host.get(path);
    return current ? { content: Buffer.from(current.content), binding: current.binding } : null;
  };
  const requireBound = (path: string, prior: ChatContextPrior<number> | null): HostFile | undefined => {
    const current = host.get(path);
    if (prior === null) {
      if (current) throw new Error("exclusive create lost race");
      return undefined;
    }
    if (!current || current.binding !== prior.binding || !current.content.equals(prior.content)) {
      throw new Error("descriptor binding changed");
    }
    return current;
  };
  return {
    host,
    capturePrior,
    writeFile(file: { path: string; content: Buffer }, prior: ChatContextPrior<number> | null) {
      requireBound(file.path, prior);
      const binding = nextBinding++;
      host.set(file.path, { content: Buffer.from(file.content), binding });
      return binding;
    },
    deleteFile(path: string, prior: ChatContextPrior<number> | null) {
      requireBound(path, prior);
      if (!prior) return null;
      host.delete(path);
      return prior.binding;
    },
    rollback(input: {
      path: string;
      prior: ChatContextPrior<number> | null;
      appliedBinding: number;
      kind: "write" | "delete";
    }) {
      const current = host.get(input.path);
      if (input.kind === "write") {
        if (!current || current.binding !== input.appliedBinding)
          throw new Error("replacement changed before rollback");
      } else if (current) {
        throw new Error("deleted path was concurrently recreated");
      }
      if (input.prior) {
        host.set(input.path, { content: Buffer.from(input.prior.content), binding: nextBinding++ });
      } else {
        host.delete(input.path);
      }
    },
    text(path: string) {
      return host.get(path)?.content.toString();
    },
  };
}

function commonInput(h: ReturnType<typeof harness>) {
  return {
    operationalPlan: { maxRounds: 2, maxBytes: 64 },
    deletionPaths: [] as string[],
    assertRootBound: () => {},
    capturePrior: h.capturePrior,
    writeFile: h.writeFile,
    deleteFile: h.deleteFile,
    rollback: h.rollback,
  };
}

describe("applyPagedChatContextPull", () => {
  test("consumes bounded pages from one immutable plan and uses private journal permissions", async () => {
    const h = harness({ old: "delete-me" });
    const first = page({ files: [["a", "one"]], indexBefore: 0, offset: 0, complete: false });
    let journalRootMode = 0;
    let journalFileMode = 0;
    let cleanedRoot = "";
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: first,
      deletionPaths: ["old"],
      nextPage: async () => page({ files: [["b", "two"]], indexBefore: 1, offset: 3, complete: true }),
      journal: {
        cleanup: async (root) => {
          cleanedRoot = root;
          journalRootMode = (await stat(root)).mode & 0o777;
          journalFileMode = (await stat(`${root}/0.prior`)).mode & 0o777;
          await rm(root, { recursive: true, force: true });
        },
      },
    });

    expect(result).toMatchObject({ completion: "complete", count: 2, bytes: 6, deleted: 1, pages: 2 });
    expect(h.text("a")).toBe("one");
    expect(h.text("b")).toBe("two");
    expect(h.host.has("old")).toBe(false);
    expect(first.files).toHaveLength(0);
    expect(journalRootMode).toBe(0o700);
    expect(journalFileMode).toBe(0o600);
    await expect(stat(cleanedRoot)).rejects.toThrow();
  });

  test("does not mutate the host when page two cannot be produced", async () => {
    const h = harness({ a: "before" });
    let cleaned = 0;
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: page({ files: [["a", "after"]], indexBefore: 0, offset: 0, complete: false }),
      nextPage: async () => null,
      journal: {
        cleanup: async (root) => {
          cleaned++;
          await rm(root, { recursive: true, force: true });
        },
      },
    });

    expect(result).toMatchObject({
      completion: "incomplete",
      failure: { kind: "page_failed" },
      rollbackFailed: false,
      diagnosis: "convergence_failed",
    });
    expect(h.text("a")).toBe("before");
    expect(cleaned).toBe(1);
  });

  test("rejects a mutated later immutable-plan cursor and restores earlier writes", async () => {
    const h = harness();
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: page({ files: [["a", "one"]], indexBefore: 0, offset: 0, complete: false }),
      nextPage: async () => page({ files: [["b", "two"]], indexBefore: 1, offset: 99, complete: true }),
    });

    expect(result).toMatchObject({ completion: "incomplete", failure: { kind: "invalid_plan" } });
    expect(h.host.size).toBe(0);
  });

  test("honors the caller-owned monotonic deadline before staging or mutation", async () => {
    const h = harness({ a: "before" });
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: page({ files: [["a", "after"]], indexBefore: 0, offset: 0, complete: true, count: 1 }),
      operationalPlan: { maxRounds: 1, maxBytes: 64 },
      nextPage: async () => null,
      startedAtMs: 0,
      now: () => MAX_WORKSPACE_PULL_DEADLINE_MS,
    });

    expect(result).toMatchObject({ completion: "incomplete", failure: { kind: "page_failed" }, pages: 0 });
    expect(h.text("a")).toBe("before");
  });

  test("a journal failure happens before its host mutation and rolls prior mutations back", async () => {
    const h = harness({ a: "before-a", b: "before-b" });
    let journalWrites = 0;
    let hostWrites = 0;
    const originalWrite = h.writeFile;
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: page({
        files: [
          ["a", "after-a"],
          ["b", "after-b"],
        ],
        indexBefore: 0,
        offset: 0,
        complete: true,
      }),
      operationalPlan: { maxRounds: 1, maxBytes: 64 },
      nextPage: async () => null,
      writeFile: (file, prior) => {
        hostWrites++;
        return originalWrite(file, prior);
      },
      journal: {
        write: async (root, index, content) => {
          journalWrites++;
          if (index === 1) throw new Error("disk full");
          const { open } = await import("node:fs/promises");
          const path = `${root}/${index}.prior`;
          const handle = await open(path, "wx", 0o600);
          await handle.writeFile(content);
          await handle.close();
          return path;
        },
      },
    });

    expect(result).toMatchObject({ completion: "incomplete", failure: { kind: "journal_failed", path: "b" } });
    expect(journalWrites).toBe(2);
    expect(hostWrites).toBe(1);
    expect(h.text("a")).toBe("before-a");
    expect(h.text("b")).toBe("before-b");
  });

  test("a deletion failure reverses prior deletes and content writes", async () => {
    const h = harness({ a: "before", old1: "keep-1", old2: "keep-2" });
    const originalDelete = h.deleteFile;
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: page({ files: [["a", "after"]], indexBefore: 0, offset: 0, complete: true, count: 1 }),
      operationalPlan: { maxRounds: 1, maxBytes: 64 },
      deletionPaths: ["old1", "old2"],
      nextPage: async () => null,
      deleteFile: (path, prior) => {
        if (path === "old2") throw new Error("delete failed");
        return originalDelete(path, prior);
      },
    });

    expect(result).toMatchObject({ completion: "incomplete", failure: { kind: "delete_failed", path: "old2" } });
    expect(h.text("a")).toBe("before");
    expect(h.text("old1")).toBe("keep-1");
    expect(h.text("old2")).toBe("keep-2");
  });

  test("preserves a concurrent replacement and reports context_rollback_failed", async () => {
    const h = harness({ a: "before" });
    let cleanupCalled = false;
    const originalWrite = h.writeFile;
    const result = await applyPagedChatContextPull({
      ...commonInput(h),
      initialPage: page({
        files: [
          ["a", "after"],
          ["b", "new"],
        ],
        indexBefore: 0,
        offset: 0,
        complete: true,
      }),
      operationalPlan: { maxRounds: 1, maxBytes: 64 },
      nextPage: async () => null,
      writeFile: (file, prior) => {
        if (file.path === "b") {
          h.host.set("a", { content: Buffer.from("concurrent"), binding: 999 });
          throw new Error("later write failed");
        }
        return originalWrite(file, prior);
      },
      journal: {
        cleanup: async (root) => {
          cleanupCalled = true;
          await rm(root, { recursive: true, force: true });
        },
      },
    });

    expect(result).toMatchObject({
      completion: "incomplete",
      failure: { kind: "write_failed", path: "b" },
      rollbackFailed: true,
      diagnosis: "context_rollback_failed",
    });
    expect(h.text("a")).toBe("concurrent");
    expect(cleanupCalled).toBe(true);
  });
});

describe("production chat-context page owners", () => {
  test("descriptor pull stops all writes when host authority is lost between pages", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-write-authority-"));
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    let writeAllowed = true;
    try {
      const initialPage = Object.assign(
        page({ files: [["first", "one"]], indexBefore: 0, offset: 0, complete: false, count: 2 }),
        { manifestPaths: ["first", "later"] },
      );
      const result = await applyDescriptorBoundPagedChatContextPull({
        contextRootFd: handle.fd,
        contextRootPath: root,
        initialPage,
        operationalPlan: { maxRounds: 2, maxBytes: 64 },
        nextPage: async () => {
          writeAllowed = false;
          return page({ files: [["later", "two"]], indexBefore: 1, offset: 3, complete: true, count: 2 });
        },
        deletionPaths: [],
        expectedBaselineByPath: new Map(),
        skipped: {},
        policy: { pathIsAllowed: () => true },
        assertWriteAllowed: () => {
          if (!writeAllowed) throw new Error("project lock lost");
        },
      });

      expect(result).toMatchObject({
        completion: "incomplete",
        count: 0,
        failure: { kind: "root_binding_failed", path: "first" },
        rollbackFailed: false,
      });
      await expect(readFile(join(root, "first"))).rejects.toThrow();
      await expect(readFile(join(root, "later"))).rejects.toThrow();
    } finally {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("descriptor pull leaves applied files when host authority is lost during rollback journal read", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-rollback-authority-"));
    await writeFile(join(root, "later"), "before");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    let writeAllowed = true;
    try {
      const initialPage = Object.assign(
        page({ files: [["first", "one"]], indexBefore: 0, offset: 0, complete: false, count: 2 }),
        { manifestPaths: ["first", "later"] },
      );
      const result = await applyDescriptorBoundPagedChatContextPull({
        contextRootFd: handle.fd,
        contextRootPath: root,
        initialPage,
        operationalPlan: { maxRounds: 2, maxBytes: 64 },
        nextPage: async () => {
          await writeFile(join(root, "later"), "changed");
          return page({ files: [["later", "two"]], indexBefore: 1, offset: 3, complete: true, count: 2 });
        },
        deletionPaths: [],
        expectedBaselineByPath: new Map([
          ["later", { size: Buffer.byteLength("before"), digest: sha256Hex("before") }],
        ]),
        skipped: {},
        policy: { pathIsAllowed: () => true },
        assertWriteAllowed: () => {
          if (!writeAllowed) throw new Error("project lock lost");
        },
        journal: {
          read: async (path) => {
            if (path.endsWith(".prior")) writeAllowed = false;
            return readFile(path);
          },
        },
      });

      expect(result).toMatchObject({
        completion: "incomplete",
        count: 0,
        failure: { kind: "write_failed", path: "later" },
        rollbackFailed: true,
        diagnosis: "context_rollback_failed",
      });
      expect(await readFile(join(root, "first"), "utf8")).toBe("one");
      expect(await readFile(join(root, "later"), "utf8")).toBe("changed");
    } finally {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("descriptor wrapper captures deletions and applies the complete plan", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-descriptor-"));
    await writeFile(join(root, "old"), "delete-me");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const initialPage = Object.assign(
        page({ files: [["new", "created"]], indexBefore: 0, offset: 0, complete: true, count: 1 }),
        { manifestPaths: ["new"] },
      );
      const result = await applyDescriptorBoundPagedChatContextPull({
        contextRootFd: handle.fd,
        contextRootPath: root,
        initialPage,
        operationalPlan: { maxRounds: 1, maxBytes: 64 },
        nextPage: async () => null,
        deletionPaths: ["old"],
        expectedBaselineByPath: new Map([
          ["old", { size: Buffer.byteLength("delete-me"), digest: sha256Hex("delete-me") }],
        ]),
        skipped: {},
        policy: { pathIsAllowed: () => true },
      });
      expect(result).toMatchObject({ completion: "complete", count: 1, deleted: 1 });
      expect(await readFile(join(root, "new"), "utf8")).toBe("created");
      await expect(readFile(join(root, "old"))).rejects.toThrow();
    } finally {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("descriptor wrapper refuses deletion when push-time digest authority is stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-stale-delete-"));
    await writeFile(join(root, "old"), "changed-after-push");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      const initialPage = Object.assign(
        page({ files: [["new", "created"]], indexBefore: 0, offset: 0, complete: true, count: 1 }),
        { manifestPaths: ["new"] },
      );
      const result = await applyDescriptorBoundPagedChatContextPull({
        contextRootFd: handle.fd,
        contextRootPath: root,
        initialPage,
        operationalPlan: { maxRounds: 1, maxBytes: 64 },
        nextPage: async () => null,
        deletionPaths: ["old"],
        expectedBaselineByPath: new Map([["old", { size: 8, digest: sha256Hex("original") }]]),
        skipped: {},
        policy: { pathIsAllowed: () => true },
      });
      expect(result).toMatchObject({ completion: "incomplete", failure: { kind: "delete_failed", path: "old" } });
      expect(await readFile(join(root, "old"), "utf8")).toBe("changed-after-push");
      await expect(readFile(join(root, "new"))).rejects.toThrow();
    } finally {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("push freezes one plan, pages it, and excludes only established Codex scratch", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-push-"));
    await mkdir(join(root, ".codex", ".tmp"), { recursive: true });
    await mkdir(join(root, ".opencode", "xdg", "state"), { recursive: true });
    await writeFile(join(root, ".codex", ".tmp", "scratch"), "skip");
    await writeFile(join(root, ".opencode", "xdg", "state", "session"), "keep");
    await writeFile(join(root, "session"), "session");
    const handle = await open(root, DIRECTORY_OPEN_FLAGS);
    const pages: Array<Array<{ path: string; destinationPath: string }>> = [];
    try {
      const result = await pushImmutablePagedChatContext({
        contextRootFd: handle.fd,
        sandboxDestination: "/context",
        transferLimits: { maxFiles: 1, maxBytes: 64 },
        skipped: {},
        policy: { pathIsAllowed: () => true },
        writePage: async (files) => {
          pages.push(files.map((file) => ({ path: file.path, destinationPath: file.destinationPath })));
          return {
            count: files.length,
            bytes: files.reduce((total, file) => total + file.content.byteLength, 0),
            failedPaths: [],
          };
        },
      });
      expect(result.selectionComplete).toBe(true);
      expect(result.baseline.files.map((file) => file.path)).toEqual(["session", ".opencode/xdg/state/session"]);
      expect(pages).toEqual([
        [{ path: "session", destinationPath: "/context/session" }],
        [{ path: ".opencode/xdg/state/session", destinationPath: "/context/.opencode/xdg/state/session" }],
      ]);
    } finally {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
