import { describe, expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIRECTORY_OPEN_FLAGS } from "@/agent/directory-fd.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { sha256 } from "../workspace-project-files-projection.ts";
import { assertFilesystemFreeBytes, streamStoredProjectFileIntoStaging } from "../workspace-project-rollout-apply.ts";

test("the filesystem floor fails with a typed rollout error", () => {
  expect(() => assertFilesystemFreeBytes(20 * 1024 ** 3 - 1, 20 * 1024 ** 3)).toThrow(
    expect.objectContaining({ code: "PROJECT_WORKSPACE_ROLLOUT_DISK_FLOOR_BREACHED" }),
  );
  expect(() => assertFilesystemFreeBytes(20 * 1024 ** 3, 20 * 1024 ** 3)).not.toThrow();
});

/**
 * The streaming staging writer holds two resources at once: an exclusively
 * created staging file descriptor and a storage stream reader. A leaked reader
 * keeps its object-storage connection open, so during a bulk rollout sweep one
 * recoverable failure (disk full is the expected one) could exhaust the client
 * pool and be reported as a storage error instead of "out of disk".
 */
describe("rollout streaming staging writer releases its storage reader", () => {
  test("a failure creating the staging leaf never acquires a storage stream at all", async () => {
    const staging = await mkdtemp(join(tmpdir(), "rollout-staging-exists-"));
    try {
      // A surviving leaf from an earlier attempt makes the exclusive create
      // fail with EEXIST — the first of the two reachable failure paths.
      await writeFile(join(staging, "leaf.bin"), "pre-existing");
      const storage = recordingStorage([Buffer.from("hello")]);
      const stagingFd = openSync(staging, DIRECTORY_OPEN_FLAGS);
      try {
        await expect(
          streamStoredProjectFileIntoStaging(storage, stagingFd, "leaf.bin", "files/x", 5, sha256("hello")),
        ).rejects.toThrow();
      } finally {
        closeSync(stagingFd);
      }
      // Opening the staging leaf before acquiring the stream is what makes this
      // safe: no stream is requested, so there is no reader to leak or cancel.
      expect(storage.getStreamCalls()).toBe(0);
      expect(storage.cancelled()).toBe(false);
      // O_EXCL protected the surviving leaf instead of truncating it.
      expect(await readFile(join(staging, "leaf.bin"), "utf8")).toBe("pre-existing");
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });

  test("a write failure mid-stream cancels the reader and propagates the real error", async () => {
    const staging = await mkdtemp(join(tmpdir(), "rollout-staging-write-fail-"));
    try {
      // Simulates the disk-full class: the read succeeds, the write to the
      // staging descriptor throws. A chunk whose reported byteLength exceeds
      // its real bytes makes the underlying writeSync reject the length, which
      // is a genuine failure raised by the write call itself.
      const lying = new Uint8Array([1, 2, 3, 4, 5]);
      Object.defineProperty(lying, "byteLength", { value: 100, configurable: true });
      const storage = recordingStorage([lying, new Uint8Array([6, 7])]);
      const stagingFd = openSync(staging, DIRECTORY_OPEN_FLAGS);
      let raised: unknown;
      try {
        await streamStoredProjectFileIntoStaging(storage, stagingFd, "leaf.bin", "files/x", 1_000, sha256("unused"));
        throw new Error("expected the staging write to fail");
      } catch (error) {
        raised = error;
      } finally {
        closeSync(stagingFd);
      }
      expect(storage.cancelled()).toBe(true);
      // The write failure surfaces as itself. Masking it as SOURCE_DRIFT would
      // tell an operator their source mutated when the host ran out of disk.
      expect((raised as NodeJS.ErrnoException)?.code).toBe("ERR_OUT_OF_RANGE");
      expect(String(raised)).not.toContain("SOURCE_DRIFT");
      // The partial leaf stays inside disposable staging; the caller's publish
      // step is unreachable because this call rejected, so nothing is renamed
      // into the canonical target.
      expect(await readdir(staging)).toEqual(["leaf.bin"]);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });

  test("an object deleted before the staged copy fails as SOURCE_OBJECT_MISSING, publishing nothing", async () => {
    // The plan was reconstructed while the object existed; it is gone by the
    // time apply re-reads it. The operator must see the real cause, not a
    // generic drift, and nothing may be published.
    const staging = await mkdtemp(join(tmpdir(), "rollout-staging-gone-getstream-"));
    try {
      const storage = failingStorage({ failGetStreamWith: s3Error("NoSuchKey") });
      const stagingFd = openSync(staging, DIRECTORY_OPEN_FLAGS);
      try {
        await expect(
          streamStoredProjectFileIntoStaging(storage, stagingFd, "leaf.bin", "files/x", 5, sha256("hello")),
          "getStream not-found",
        ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_SOURCE_OBJECT_MISSING" });
      } finally {
        closeSync(stagingFd);
      }
      // Only the empty staging leaf exists; staging stays disposable and the
      // caller's publish/rename step was never reached.
      expect(await readdir(staging)).toEqual(["leaf.bin"]);
      expect(await readFile(join(staging, "leaf.bin"), "utf8")).toBe("");
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });

  test("an object that disappears mid-stream also fails as SOURCE_OBJECT_MISSING and cancels the reader", async () => {
    // LocalDisk cannot fail any earlier than the first read(), which is the
    // shape this covers.
    const staging = await mkdtemp(join(tmpdir(), "rollout-staging-gone-read-"));
    try {
      const storage = failingStorage({ failReadWith: enoentError("/srv/files/gone.bin") });
      const stagingFd = openSync(staging, DIRECTORY_OPEN_FLAGS);
      try {
        await expect(
          streamStoredProjectFileIntoStaging(storage, stagingFd, "leaf.bin", "files/x", 5, sha256("hello")),
          "mid-stream not-found",
        ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_SOURCE_OBJECT_MISSING" });
      } finally {
        closeSync(stagingFd);
      }
      // No reader can leak here: the failure came from the stream source
      // itself, so the stream is already errored and holds no connection.
      // (The separate write-failure test covers the case where the stream is
      // still healthy and the reader really does have to be cancelled.)
      expect(await readdir(staging)).toEqual(["leaf.bin"]);
      expect(await readFile(join(staging, "leaf.bin"), "utf8")).toBe("");
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });

  test("a transient, 5xx, or permission failure is never reclassified as a missing object", async () => {
    // Calling any of these "missing" would tell an operator their file was
    // deleted when storage was merely unavailable.
    const cases: Array<[string, unknown]> = [
      ["5xx at getStream", s3Error("InternalError", 500)],
      ["permission at getStream", s3Error("AccessDenied", 403)],
      ["reset at getStream", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ];
    for (const [label, failure] of cases) {
      const staging = await mkdtemp(join(tmpdir(), "rollout-staging-transient-"));
      try {
        const storage = failingStorage({ failGetStreamWith: failure });
        const stagingFd = openSync(staging, DIRECTORY_OPEN_FLAGS);
        let raised: unknown;
        try {
          await streamStoredProjectFileIntoStaging(storage, stagingFd, "leaf.bin", "files/x", 5, sha256("hello"));
          throw new Error("expected the staged copy to fail");
        } catch (error) {
          raised = error;
        } finally {
          closeSync(stagingFd);
        }
        expect(String((raised as { code?: string })?.code ?? ""), label).not.toContain("SOURCE_OBJECT_MISSING");
        expect(String(raised), label).not.toContain("SOURCE_OBJECT_MISSING");
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }

    // Same guarantee once the stream is already open.
    const staging = await mkdtemp(join(tmpdir(), "rollout-staging-transient-read-"));
    try {
      const storage = failingStorage({ failReadWith: s3Error("InternalError", 500) });
      const stagingFd = openSync(staging, DIRECTORY_OPEN_FLAGS);
      let raised: unknown;
      try {
        await streamStoredProjectFileIntoStaging(storage, stagingFd, "leaf.bin", "files/x", 5, sha256("hello"));
        throw new Error("expected the staged copy to fail");
      } catch (error) {
        raised = error;
      } finally {
        closeSync(stagingFd);
      }
      expect(String((raised as { code?: string })?.code ?? "")).not.toContain("SOURCE_OBJECT_MISSING");
      // The storage error surfaces as itself, exactly as ENOSPC does.
      expect((raised as { code?: string })?.code).toBe("InternalError");
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });
});

/** Node `ErrnoException` exactly as Bun raises it reading a missing local file. */
function enoentError(path: string) {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), {
    code: "ENOENT",
    errno: -2,
    syscall: "open",
    path,
  });
}

/** Bun S3 service error: an `Error` named `S3Error` carrying the service code. */
function s3Error(code: string, status?: number) {
  return Object.assign(new Error(code), { name: "S3Error", code, ...(status ? { status } : {}) });
}

/**
 * Storage whose read path fails on demand, so apply's own plan-to-copy window
 * is exercised: an object-store that rejects at `getStream()`, and LocalDisk,
 * which resolves `getStream()` and only fails on the first `read()`.
 */
function failingStorage(options: { failGetStreamWith?: unknown; failReadWith?: unknown }): StorageDriver & {
  cancelled(): boolean;
} {
  let cancelled = false;
  return {
    kind: "local",
    cancelled: () => cancelled,
    async head(_key: string): Promise<HeadResult | null> {
      return null;
    },
    async getStream(_key: string, _range?: Range): Promise<ReadableStream> {
      if (options.failGetStreamWith) throw options.failGetStreamWith;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (options.failReadWith) throw options.failReadWith;
          controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
    },
    async put(_key: string, _stream: ReadableStream, _options: PutOptions): Promise<PutResult> {
      throw new Error("unused");
    },
    async delete(_key: string): Promise<void> {},
    async copy(_sourceKey: string, _destinationKey: string): Promise<void> {},
  };
}

/** Storage stub that records stream acquisition and reader cancellation. */
function recordingStorage(chunks: Uint8Array[]): StorageDriver & {
  getStreamCalls(): number;
  cancelled(): boolean;
} {
  let getStreamCalls = 0;
  let cancelled = false;
  return {
    kind: "local",
    getStreamCalls: () => getStreamCalls,
    cancelled: () => cancelled,
    async head(_key: string): Promise<HeadResult | null> {
      return null;
    },
    async getStream(_key: string, _range?: Range): Promise<ReadableStream> {
      getStreamCalls++;
      let index = 0;
      // Pull-based and deliberately never closing on its own, so a cancel
      // caused by the failure path is observable rather than racing a close.
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue((chunks[index] ?? chunks[chunks.length - 1]) as Uint8Array);
          index++;
        },
        cancel() {
          cancelled = true;
        },
      });
    },
    async put(_key: string, _stream: ReadableStream, _options: PutOptions): Promise<PutResult> {
      throw new Error("unused");
    },
    async delete(_key: string): Promise<void> {},
    async copy(_sourceKey: string, _destinationKey: string): Promise<void> {},
  };
}
