import { describe, expect, test } from "bun:test";
import {
  chunkSandboxDirectories,
  chunkSandboxWrites,
  createSandboxDirectories,
  MAX_SANDBOX_MKDIR_BATCH_ARG_BYTES,
  MAX_SANDBOX_WRITE_BATCH_BYTES,
  removeSandboxFiles,
  SANDBOX_MKDIR_CONCURRENCY,
  SANDBOX_WRITE_BATCH_CONCURRENCY,
  type SandboxDirectoryCreate,
  type SandboxTransferTarget,
  type WorkspaceSandboxWriteFile,
  writeSandboxFilesInBatches,
} from "../bridge-transfer.ts";
import type { WorkspaceBridgeFailedPath } from "../file-bridge.ts";

/**
 * The pre-concurrency transfer, kept verbatim as a differential oracle. Any
 * divergence between this and the shipped implementation is a contract break,
 * not a performance detail.
 */
async function sequentialWriteReference(
  sb: SandboxTransferTarget,
  files: WorkspaceSandboxWriteFile[],
  skipped: Record<string, number>,
): Promise<{ count: number; bytes: number; failedPaths: WorkspaceBridgeFailedPath[] }> {
  let count = 0;
  let bytes = 0;
  const failedPaths: WorkspaceBridgeFailedPath[] = [];
  for (const chunk of chunkSandboxWrites(files)) {
    if (sb.writeFiles) {
      try {
        await sb.writeFiles(chunk);
        count += chunk.length;
        bytes += chunk.reduce((n, file) => n + file.content.byteLength, 0);
        continue;
      } catch {
        // Fall through to per-file writes.
      }
    }
    for (const file of chunk) {
      try {
        await sb.writeFile(file.path, file.content, file.mode);
        count++;
        bytes += file.content.byteLength;
      } catch {
        skipped.transfer_failed = (skipped.transfer_failed ?? 0) + 1;
        failedPaths.push(file.failedPath ?? { root: "project", path: file.path, reason: "transfer_failed" as const });
      }
    }
  }
  return { count, bytes, failedPaths };
}

/**
 * A barrier that only releases once `expected` callers are inside it at the
 * same time. A transfer that does not genuinely overlap never reaches the
 * count and the test times out rather than passing on a false positive.
 */
function makeConcurrencyBarrier(expected: number) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    async arrive(): Promise<void> {
      started++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight >= expected) release();
      await gate;
      inFlight--;
    },
    get started() {
      return started;
    },
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

/** One shared 8 MiB buffer referenced by many files: each file fills its own chunk cheaply. */
const CHUNK_FILLING_CONTENT = Buffer.alloc(MAX_SANDBOX_WRITE_BATCH_BYTES);

function chunkPerFile(count: number): WorkspaceSandboxWriteFile[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `/w/file-${index}.bin`,
    content: CHUNK_FILLING_CONTENT,
    failedPath: { root: "project" as const, path: `file-${index}.bin`, reason: "transfer_failed" as const },
  }));
}

const inertTarget = (): SandboxTransferTarget => ({
  async writeFile() {},
  async writeFiles() {},
  async mkdir() {},
});

describe("writeSandboxFilesInBatches concurrency", () => {
  test("overlaps whole chunk writes up to the configured lane count", async () => {
    const files = chunkPerFile(SANDBOX_WRITE_BATCH_CONCURRENCY * 2);
    expect(chunkSandboxWrites(files)).toHaveLength(SANDBOX_WRITE_BATCH_CONCURRENCY * 2);
    const barrier = makeConcurrencyBarrier(SANDBOX_WRITE_BATCH_CONCURRENCY);
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        await barrier.arrive();
      },
    };

    const result = await writeSandboxFilesInBatches(sb, files, {});

    // A strictly sequential loop can never put a second chunk in flight, so it
    // deadlocks on the barrier instead of reaching these assertions.
    expect(barrier.maxInFlight).toBe(SANDBOX_WRITE_BATCH_CONCURRENCY);
    expect(barrier.started).toBe(SANDBOX_WRITE_BATCH_CONCURRENCY * 2);
    expect(result.count).toBe(files.length);
  });

  test("never exceeds the lane count even with far more chunks than lanes", async () => {
    const files = chunkPerFile(SANDBOX_WRITE_BATCH_CONCURRENCY * 5);
    let inFlight = 0;
    let maxInFlight = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight--;
      },
    };

    await writeSandboxFilesInBatches(sb, files, {});

    expect(maxInFlight).toBeLessThanOrEqual(SANDBOX_WRITE_BATCH_CONCURRENCY);
  });
});

describe("writeSandboxFilesInBatches failure contract", () => {
  test("still falls back per file when a batch write fails", async () => {
    const written: string[] = [];
    let batchCalls = 0;
    const skipped: Record<string, number> = {};
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        batchCalls++;
        throw new Error("batch failed");
      },
      async writeFile(path) {
        if (path.endsWith("bad.txt")) throw new Error("single failed");
        written.push(path);
      },
    };

    const result = await writeSandboxFilesInBatches(
      sb,
      [
        { path: "/w/good.txt", content: Buffer.from("ok") },
        {
          path: "/w/bad.txt",
          content: Buffer.from("no"),
          failedPath: { root: "project", path: "bad.txt", reason: "transfer_failed" as const },
        },
      ],
      skipped,
    );

    expect(batchCalls).toBe(1);
    expect(written).toEqual(["/w/good.txt"]);
    expect(result.count).toBe(1);
    expect(result.bytes).toBe(2);
    expect(skipped.transfer_failed).toBe(1);
    expect(result.failedPaths).toEqual([{ root: "project", path: "bad.txt", reason: "transfer_failed" as const }]);
  });

  test("a lost fence after batch rejection prevents every fallback write", async () => {
    let lost = false;
    let fallbackWrites = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        lost = true;
        throw new Error("batch failed after lock loss");
      },
      async writeFile() {
        fallbackWrites++;
      },
    };

    await expect(
      writeSandboxFilesInBatches(sb, [{ path: "/w/file.txt", content: Buffer.from("data") }], {}, () => {
        if (lost) throw new Error("write fence lost");
      }),
    ).rejects.toThrow("write fence lost");
    expect(fallbackWrites).toBe(0);
  });

  test("counts a caller's own reason instead of relabelling the path away from it", async () => {
    // The settlement receipt joins paths to counters by reason. Overwriting a
    // caller's reason here would unpair the path from its own histogram entry,
    // and the loss would silently become unnameable again.
    const skipped: Record<string, number> = {};
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        throw new Error("batch failed");
      },
      async writeFile() {
        throw new Error("single failed");
      },
    };

    const result = await writeSandboxFilesInBatches(
      sb,
      [
        {
          path: "/w/big.bin",
          content: Buffer.from("x"),
          failedPath: { root: "project", path: "big.bin", reason: "oversized" as const },
        },
      ],
      skipped,
    );

    expect(result.failedPaths).toEqual([{ root: "project", path: "big.bin", reason: "oversized" as const }]);
    expect(skipped.oversized).toBe(1);
    expect(skipped.transfer_failed).toBeUndefined();
  });

  test("defaults a failed write with no failedPath to its project-rooted path", async () => {
    const skipped: Record<string, number> = {};
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        throw new Error("batch failed");
      },
      async writeFile() {
        throw new Error("single failed");
      },
    };

    const result = await writeSandboxFilesInBatches(sb, [{ path: "/w/x.txt", content: Buffer.from("x") }], skipped);

    expect(result.failedPaths).toEqual([{ root: "project", path: "/w/x.txt", reason: "transfer_failed" as const }]);
    expect(skipped.transfer_failed).toBe(1);
  });

  test("matches the sequential reference exactly across interleaved failure shapes", async () => {
    // Deterministic pseudo-random failure patterns: concurrency must not change
    // counts, byte totals, failedPaths ORDER, or the skipped counters.
    let seed = 0x2f6e2b1;
    const nextBool = (chance: number): boolean => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % 100 < chance;
    };

    for (const scenario of [
      { files: 13, batchFail: 40, fileFail: 30 },
      { files: 20, batchFail: 100, fileFail: 50 },
      { files: 9, batchFail: 0, fileFail: 0 },
      { files: 17, batchFail: 100, fileFail: 100 },
    ]) {
      const files = chunkPerFile(scenario.files);
      const failingBatches = new Set<string>();
      const failingFiles = new Set<string>();
      for (const file of files) {
        if (nextBool(scenario.batchFail)) failingBatches.add(file.path);
        if (nextBool(scenario.fileFail)) failingFiles.add(file.path);
      }
      const makeTarget = (): SandboxTransferTarget => ({
        async mkdir() {},
        async writeFiles(batch) {
          // Yield so the concurrent implementation genuinely interleaves.
          await Promise.resolve();
          if (batch.some((file) => failingBatches.has(file.path))) throw new Error("batch failed");
        },
        async writeFile(path) {
          await Promise.resolve();
          if (failingFiles.has(path)) throw new Error("single failed");
        },
      });

      const concurrentSkipped: Record<string, number> = {};
      const sequentialSkipped: Record<string, number> = {};
      const concurrent = await writeSandboxFilesInBatches(makeTarget(), files, concurrentSkipped);
      const sequential = await sequentialWriteReference(makeTarget(), files, sequentialSkipped);

      expect(concurrent).toEqual(sequential);
      expect(concurrentSkipped).toEqual(sequentialSkipped);
    }
  });

  test("preserves failedPaths in chunk order when later chunks resolve first", async () => {
    const files = chunkPerFile(4);
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async writeFiles() {
        throw new Error("batch failed");
      },
      async writeFile(path) {
        // Invert completion order: the last file settles first.
        const index = Number(/file-(\d+)/.exec(path)?.[1] ?? "0");
        for (let tick = index; tick < files.length; tick++) await Promise.resolve();
        throw new Error("single failed");
      },
    };

    const result = await writeSandboxFilesInBatches(sb, files, {});

    expect(result.failedPaths.map((failed) => failed.path)).toEqual([
      "file-0.bin",
      "file-1.bin",
      "file-2.bin",
      "file-3.bin",
    ]);
  });
});

describe("createSandboxDirectories", () => {
  const dirs = (count: number): SandboxDirectoryCreate[] =>
    Array.from({ length: count }, (_, index) => ({ path: `d${index}`, absolutePath: `/w/d${index}` }));

  test("overlaps directory creation up to the configured lane count", async () => {
    const barrier = makeConcurrencyBarrier(SANDBOX_MKDIR_CONCURRENCY);
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir() {
        await barrier.arrive();
      },
    };

    const result = await createSandboxDirectories(sb, dirs(SANDBOX_MKDIR_CONCURRENCY * 2));

    expect(barrier.maxInFlight).toBe(SANDBOX_MKDIR_CONCURRENCY);
    expect(result.failedPaths).toEqual([]);
  });

  test("uses batched recursive creation when the backend supports it", async () => {
    const batches: string[][] = [];
    let singleCalls = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdirMany(paths) {
        batches.push([...paths]);
      },
      async mkdir() {
        singleCalls++;
      },
    };

    const result = await createSandboxDirectories(sb, dirs(5000));

    expect(result).toEqual({ failedPaths: [] });
    expect(singleCalls).toBe(0);
    expect(batches.flat()).toHaveLength(5000);
    expect(batches.length).toBeLessThan(5000);
  });

  test("falls back to individual paths when a batch fails", async () => {
    const attempted: string[] = [];
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdirMany() {
        throw new Error("batch failed");
      },
      async mkdir(path) {
        attempted.push(path);
        if (path.endsWith("d2")) throw new Error("one path failed");
      },
    };

    const result = await createSandboxDirectories(sb, dirs(4));

    expect(attempted).toEqual(["/w/d0", "/w/d1", "/w/d2", "/w/d3"]);
    expect(result.failedPaths).toEqual(["d2"]);
  });

  test("a fence lost after a rejected batch stops before any fallback mkdir", async () => {
    const attempted: string[] = [];
    let writeAllowed = true;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdirMany() {
        writeAllowed = false;
        throw new Error("batch failed");
      },
      async mkdir(path) {
        attempted.push(path);
      },
    };

    await expect(
      createSandboxDirectories(sb, dirs(4), {
        assertWriteAllowed: () => {
          if (!writeAllowed) throw new Error("project fence lost");
        },
      }),
    ).rejects.toThrow("project fence lost");
    expect(attempted).toEqual([]);
  });

  test("stops the individual fallback at the first failed path during restore", async () => {
    const attempted: string[] = [];
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdirMany() {
        throw new Error("sandbox gone");
      },
      async mkdir(path) {
        attempted.push(path);
        if (path.endsWith("d1")) throw new Error("sandbox gone");
      },
    };

    const result = await createSandboxDirectories(sb, dirs(4), { stopOnFirstFailure: true });

    expect(attempted).toEqual(["/w/d0", "/w/d1"]);
    expect(result.failedPaths).toEqual(["d1"]);
  });

  test("chunks directory argv below the configured byte ceiling", () => {
    const directories = [
      { path: "a", absolutePath: `/w/${"x".repeat(MAX_SANDBOX_MKDIR_BATCH_ARG_BYTES - 10)}` },
      { path: "b", absolutePath: "/w/short" },
    ];
    const chunks = chunkSandboxDirectories(directories);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toEqual(directories.slice(0, 1));
    expect(chunks[1]).toEqual(directories.slice(1, 2));
  });

  test("always requests recursive creation so a shared parent is a benign collision", async () => {
    const recursiveFlags: (boolean | undefined)[] = [];
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir(_path, recursive) {
        recursiveFlags.push(recursive);
      },
    };

    await createSandboxDirectories(sb, [
      { path: "a", absolutePath: "/w/a" },
      { path: "a/b", absolutePath: "/w/a/b" },
    ]);

    expect(recursiveFlags).toEqual([true, true]);
  });

  test("reports every failure in the caller's original order", async () => {
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir(path) {
        // Settle out of order so ordering cannot come from completion order.
        const index = Number(/d(\d+)/.exec(path)?.[1] ?? "0");
        for (let tick = index; tick < 6; tick++) await Promise.resolve();
        if (index % 2 === 0) throw new Error("mkdir failed");
      },
    };

    const result = await createSandboxDirectories(sb, dirs(6));

    expect(result.failedPaths).toEqual(["d0", "d2", "d4"]);
  });

  test("stopOnFirstFailure abandons the fan-out instead of draining every directory", async () => {
    // Restore aborts its stage on the first failed directory. Draining the rest
    // would spend a retried remote call per entry, up to MAX_BRIDGE_FILES, on
    // exactly the turns this module exists to speed up.
    let attempted = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir(path: string) {
        attempted++;
        if (path.endsWith("d0")) throw new Error("sandbox gone");
      },
    };

    const result = await createSandboxDirectories(sb, dirs(500), { stopOnFirstFailure: true });

    expect(result.failedPaths).toEqual(["d0"]);
    // One in-flight lane per worker may already have started; the point is that
    // it stops rather than running all 500.
    expect(attempted).toBeLessThanOrEqual(SANDBOX_MKDIR_CONCURRENCY);
  });

  test("a slow failure still bounds the fan-out, because a failing backend call is the slow one", async () => {
    // The real pathology: the Vercel client retries a failing mkdir with
    // backoff, so the failure resolves long after the healthy lanes have gone
    // looking for more work. A flag checked at task start bounds nothing here.
    let attempted = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir(path: string) {
        attempted++;
        if (path.endsWith("d0")) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          throw new Error("sandbox gone");
        }
      },
    };

    const result = await createSandboxDirectories(sb, dirs(500), { stopOnFirstFailure: true });

    expect(result.failedPaths).toEqual(["d0"]);
    expect(attempted).toBeLessThanOrEqual(SANDBOX_MKDIR_CONCURRENCY);
  });

  test("without stopOnFirstFailure every directory is still attempted and reported", async () => {
    let attempted = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir(path: string) {
        attempted++;
        if (path.endsWith("d0")) throw new Error("sandbox gone");
      },
    };

    const result = await createSandboxDirectories(sb, dirs(20));

    expect(attempted).toBe(20);
    expect(result.failedPaths).toEqual(["d0"]);
  });

  test("an empty fan-out performs no work and reports no failure", async () => {
    let calls = 0;
    const sb: SandboxTransferTarget = {
      ...inertTarget(),
      async mkdir() {
        calls++;
      },
    };

    expect(await createSandboxDirectories(sb, [])).toEqual({ failedPaths: [] });
    expect(calls).toBe(0);
  });

  test("removeSandboxFiles attempts every path and reports failures", async () => {
    const attempted: string[] = [];
    const failed: string[] = [];
    await removeSandboxFiles(
      {
        async removeFile(path) {
          attempted.push(path);
          if (path === "bad") throw new Error("refused");
        },
      },
      ["first", "bad", "last"],
      (path) => failed.push(path),
    );
    expect(attempted.sort()).toEqual(["bad", "first", "last"]);
    expect(failed).toEqual(["bad"]);
  });
});
