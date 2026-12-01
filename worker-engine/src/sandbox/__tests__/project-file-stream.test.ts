import { describe, expect, test } from "bun:test";
import type { Redis } from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { PROJECT_FILES_PROXY_PREFIX } from "@/project-files/agent-project-file-sync-contract.ts";
import { PRIVATE_CHAT_FILE_STATUS } from "@/project-files/private-chat-files.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import type { BrokerRequestIdentity } from "../proxy/broker-request-log.ts";
import { handleProjectFileStream, issueProjectFileStreamToken } from "../proxy/project-file-stream.ts";
import { handleProjectFilesProxy } from "../proxy/project-files.ts";
import { configureSandboxTokenDenylist, issueSandboxToken } from "../proxy/tokens.ts";

const PROJECT_ID = "55555555-6666-4777-8888-999999999999";
const OTHER_PROJECT_ID = "66666666-7777-4888-8999-000000000000";
const FILE_ID = "88888888-9999-4aaa-8bbb-cccccccccccc";
const KEY = "teams/t/projects/p/files/f/v1/big.bin";
const GIB = 1024 * 1024 * 1024;
const CHUNK = 1024 * 1024;

/** One row: FILE_ID in PROJECT_ID. */
const pool = {
  async query(_sql: string, params: unknown[] = []) {
    return { rows: params[0] === FILE_ID && params[1] === PROJECT_ID ? [{ "?column?": 1 }] : [] };
  },
} as unknown as PgPool;

/** A storage object of `size` bytes produced lazily, chunk by chunk. */
function lazyStorage(size: number): StorageDriver {
  return {
    kind: "local",
    async head(key) {
      return key === KEY ? { size, etag: "x", contentType: "application/octet-stream" } : null;
    },
    async getStream() {
      let sent = 0;
      const chunk = new Uint8Array(CHUNK).fill(7);
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= size) return controller.close();
          const next = Math.min(CHUNK, size - sent);
          controller.enqueue(next === CHUNK ? chunk : chunk.subarray(0, next));
          sent += next;
        },
      });
    },
    async put() {
      throw new Error("read-only");
    },
    async delete() {
      throw new Error("read-only");
    },
    async copy() {
      throw new Error("read-only");
    },
  } as StorageDriver;
}

function token(overrides: Partial<{ projectId: string; fileId: string; sizeBytes: number }> = {}) {
  return issueProjectFileStreamToken({
    projectId: overrides.projectId ?? PROJECT_ID,
    fileId: overrides.fileId ?? FILE_ID,
    storageKey: KEY,
    sizeBytes: overrides.sizeBytes ?? 5,
  });
}

describe("project file stream broker action", () => {
  test("pipes a 1 GiB stored file without holding it in worker memory", async () => {
    const before = process.memoryUsage().rss;
    const response = await handleProjectFileStream(token({ sizeBytes: GIB }), { pool, storage: lazyStorage(GIB) });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(String(GIB));
    const reader = response.body?.getReader();
    if (!reader) throw new Error("no body");
    let total = 0;
    let peak = before;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total % (64 * CHUNK) === 0) peak = Math.max(peak, process.memoryUsage().rss);
    }
    expect(total).toBe(GIB);
    expect(peak - before).toBeLessThan(256 * 1024 * 1024);
  }, 60_000);

  test("is reachable as an action on the existing project files proxy", async () => {
    const request = new Request(`https://worker.example.com${PROJECT_FILES_PROXY_PREFIX}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "stream_file_version" }),
    });
    const identified: BrokerRequestIdentity[] = [];
    const response = await handleProjectFilesProxy(request, {
      pool,
      storage: lazyStorage(5),
      identifyRequest: (identity) => identified.push(identity),
    });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(5).fill(7));
    // The verified stream reaches the request log too; its token names a project file, not a session.
    expect(identified).toEqual([{ action: "stream_file_version", sandbox: `project-vm:${PROJECT_ID}` }]);
  });

  test("refuses another project's file, a missing token and a general sandbox token", async () => {
    const storage = lazyStorage(5);
    expect((await handleProjectFileStream(token({ projectId: OTHER_PROJECT_ID }), { pool, storage })).status).toBe(404);
    expect(
      (await handleProjectFileStream(token({ fileId: "99999999-9999-4aaa-8bbb-cccccccccccc" }), { pool, storage }))
        .status,
    ).toBe(404);
    const identifyRequest = () => {
      throw new Error("a refused stream token must not reach the request log");
    };
    expect((await handleProjectFileStream(null, { pool, storage, identifyRequest })).status).toBe(401);
    const general = issueSandboxToken(`project-vm:${PROJECT_ID}`, JSON.stringify({ projectId: PROJECT_ID }));
    expect((await handleProjectFileStream(general, { pool, storage, identifyRequest })).status).toBe(401);
  });

  test("accepts a version key that names this project and file before its row commits", async () => {
    const fileId = "77777777-9999-4aaa-8bbb-cccccccccccc";
    const storageKey = `teams/t/projects/${PROJECT_ID}/files/${fileId}/v1.mp4`;
    const storage = {
      ...lazyStorage(5),
      head: async () => ({ size: 5, etag: "x", contentType: "video/mp4" }),
    } as StorageDriver;
    const minted = issueProjectFileStreamToken({ projectId: PROJECT_ID, fileId, storageKey, sizeBytes: 5 });
    expect((await handleProjectFileStream(minted, { pool, storage })).status).toBe(200);
    const foreign = issueProjectFileStreamToken({
      projectId: OTHER_PROJECT_ID,
      fileId,
      storageKey,
      sizeBytes: 5,
    });
    expect((await handleProjectFileStream(foreign, { pool, storage })).status).toBe(404);
  });

  test("refuses a token another worker revoked, and a project VM over the rate limit", async () => {
    const storage = lazyStorage(5);
    configureSandboxTokenDenylist({ exists: async () => 1, get: async () => null } as unknown as Redis);
    try {
      expect((await handleProjectFileStream(token(), { pool, storage })).status).toBe(401);
    } finally {
      configureSandboxTokenDenylist(null);
    }
    const keys: string[] = [];
    const limited = await handleProjectFileStream(token(), {
      pool,
      storage,
      rateLimiter: {
        check: (key) => {
          keys.push(key);
          return { allowed: false, retryAfterMs: 2_000 };
        },
      },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("2");
    expect(keys).toEqual([`project-vm:${PROJECT_ID}`]);
  });

  test("refuses a direct-message file under either key shape, even mid-upload, without calling storage", async () => {
    const dmFileId = "44444444-9999-4aaa-8bbb-cccccccccccc";
    // project_files as the broker reads it: one ordinary row and one DM row (sent or still uploading).
    const rows = (dmStatus: string) => [
      { id: FILE_ID, project_id: PROJECT_ID, private_chat_id: null, upload_status: "active" },
      {
        id: dmFileId,
        project_id: PROJECT_ID,
        private_chat_id: "33333333-9999-4aaa-8bbb-cccccccccccc",
        upload_status: dmStatus,
      },
    ];
    const tableFor = (dmStatus: string) =>
      ({
        async query(sql: string, params: unknown[] = []) {
          const matches = rows(dmStatus).filter(
            (row) =>
              row.id === params[0] &&
              (!sql.includes("project_id = $2") || row.project_id === params[1]) &&
              (sql.includes("private_chat_id IS NOT NULL") ? row.private_chat_id !== null : true) &&
              (sql.includes("private_chat_id IS NULL") ? row.private_chat_id === null : true),
          );
          return { rows: matches.map(() => ({ "?column?": 1 })) };
        },
      }) as unknown as PgPool;
    const untouchable = {
      ...lazyStorage(5),
      head: async () => {
        throw new Error("a DM file must be refused before storage is called");
      },
      getStream: async () => {
        throw new Error("a DM file must be refused before storage is called");
      },
    } as StorageDriver;
    const keys = {
      version: `teams/t/projects/${PROJECT_ID}/files/${dmFileId}/v1.pdf`,
      upload: `teams/t/uploads/${dmFileId}.pdf`,
    };
    for (const dmStatus of [PRIVATE_CHAT_FILE_STATUS, "pending"]) {
      for (const storageKey of Object.values(keys)) {
        const minted = issueProjectFileStreamToken({
          projectId: PROJECT_ID,
          fileId: dmFileId,
          storageKey,
          sizeBytes: 5,
        });
        const response = await handleProjectFileStream(minted, { pool: tableFor(dmStatus), storage: untouchable });
        expect({ dmStatus, storageKey, status: response.status }).toEqual({ dmStatus, storageKey, status: 404 });
      }
    }
    // The ordinary file of the same project still streams through the same predicates.
    const ordinary = await handleProjectFileStream(token(), { pool: tableFor("pending"), storage: lazyStorage(5) });
    expect(ordinary.status).toBe(200);
    expect(new Uint8Array(await ordinary.arrayBuffer())).toEqual(new Uint8Array(5).fill(7));
    // …and under a version key that names it, which takes the other branch.
    const versioned = await handleProjectFileStream(
      issueProjectFileStreamToken({
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storageKey: `teams/t/projects/${PROJECT_ID}/files/${FILE_ID}/v1.bin`,
        sizeBytes: 5,
      }),
      {
        pool: tableFor("pending"),
        storage: {
          ...lazyStorage(5),
          head: async () => ({ size: 5, etag: "x", contentType: "application/octet-stream" }),
        },
      },
    );
    expect(versioned.status).toBe(200);
  });

  test("refuses a stored object whose size differs from the minted scope", async () => {
    const response = await handleProjectFileStream(token({ sizeBytes: 6 }), { pool, storage: lazyStorage(5) });
    expect(response.status).toBe(409);
  });

  test("a stream token is refused by the general broker audiences", async () => {
    const { validateSandboxTokenWithScope, validateAndConsumeSandboxToken } = await import("../proxy/tokens.ts");
    expect(validateAndConsumeSandboxToken(token())).toBeNull();
    expect(validateSandboxTokenWithScope(token())).toBeNull();
  });
});
