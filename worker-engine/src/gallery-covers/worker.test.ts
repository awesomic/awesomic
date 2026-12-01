import { describe, expect, test } from "bun:test";
import type { StorageDriver } from "@/storage/driver.ts";
import { GalleryCoverRenderError, type GalleryCoverRenderer } from "./renderer.ts";
import { createGalleryCoverWorker, runNextGalleryCover } from "./worker.ts";

const job = {
  id: "11111111-1111-4111-8111-111111111111",
  gallery_item_id: "22222222-2222-4222-8222-222222222222",
  source_publish_id: "33333333-3333-4333-8333-333333333333",
  manifest_hash: "a".repeat(64),
  render_spec_version: "gallery-cover-v1",
  generation: 1,
  status: "running",
  idempotency_key: "approval:publish",
  error_code: null,
};

const goodProbe = {
  container: "mp4",
  videoCodec: "h264",
  width: 960,
  height: 540,
  fps: 24,
  frameCount: 144,
  durationSeconds: 6,
  pixelFormat: "yuv420p",
  colorSpace: "bt709",
  colorRange: "tv",
  videoStreamCount: 1,
  nonVideoStreamCount: 0,
  audioStreams: 0,
  posterCodec: "mjpeg",
  posterContainer: "image2",
  posterStreamCount: 1,
  posterDecoded: true,
  videoBytes: 12,
  posterBytes: 8,
  renderDurationMs: 1_000,
  moovOffset: 1,
  mdatOffset: 2,
  decodedFrames: [true, true, true],
};

function fakePool(options: { completionFails?: boolean; cleanupFails?: boolean } = {}) {
  const settlements: Array<{ status: string; code: string }> = [];
  const cleanupKeys: string[] = [];
  let renewals = 0;
  let claimed = false;
  let leaseToken: unknown = null;
  const query = async (sql: string, values?: unknown[]) => {
    if (sql.includes("UPDATE gallery_cover_renders r") && sql.includes("FROM candidate")) {
      if (claimed) return { rows: [], rowCount: 0 };
      claimed = true;
      leaseToken = values?.[0] ?? null;
      return { rows: [job], rowCount: 1 };
    }
    if (sql.includes("SET lease_expires_at") && sql.includes("lease_expires_at > NOW()")) {
      renewals += 1;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SELECT gallery_item_id, source_publish_id")) {
      return {
        rows: [
          {
            gallery_item_id: job.gallery_item_id,
            source_publish_id: job.source_publish_id,
            manifest_hash: job.manifest_hash,
            render_spec_version: job.render_spec_version,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("SET video_storage_key") || sql.includes("SET poster_storage_key")) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 };
    if (sql.includes("INSERT INTO gallery_cover_cleanup_jobs")) {
      if (options.cleanupFails) throw new Error("cleanup unavailable");
      cleanupKeys.push(String(values?.[7]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SET status = $3")) {
      settlements.push({ status: String(values?.[2]), code: String(values?.[3]) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SET status = 'superseded'")) return { rows: [], rowCount: 1 };
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
    if (sql.includes("SELECT r.id, r.gallery_item_id")) {
      return {
        rows: [
          {
            id: job.id,
            gallery_item_id: job.gallery_item_id,
            source_publish_id: job.source_publish_id,
            manifest_hash: job.manifest_hash,
            render_spec_version: job.render_spec_version,
            status: "running",
            lease_token: leaseToken,
            active_publish_id: job.source_publish_id,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("SET status = 'ready'")) {
      if (options.completionFails) throw new Error("db uncertain");
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("active_cover_render_id")) return { rows: [], rowCount: 1 };
    throw new Error(`unexpected query: ${sql}`);
  };
  const client = { query, release() {} };
  return {
    pool: { query, connect: async () => client } as never,
    settlements,
    cleanupKeys,
    get renewals() {
      return renewals;
    },
  };
}

function storage(
  options: { failFirst?: boolean; failSecond?: boolean; corruptPut?: boolean; corruptHead?: boolean } = {},
) {
  const puts: string[] = [];
  const metadata = new Map<string, { size: number; etag: string; contentType: string }>();
  return {
    puts,
    driver: {
      put: async (key: string, stream: ReadableStream, putOptions: { contentType: string; sizeBytes: number }) => {
        if (options.failFirst && !puts.length) throw new Error("storage failed");
        if (options.failSecond && puts.length === 1) throw new Error("storage failed");
        puts.push(key);
        const bytes = Buffer.from(await new Response(stream).arrayBuffer());
        const etag = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        metadata.set(key, { size: putOptions.sizeBytes, etag, contentType: putOptions.contentType });
        return { etag: options.corruptPut ? "f".repeat(64) : etag };
      },
      head: async (key: string) => {
        const value = metadata.get(key);
        return value && options.corruptHead ? { ...value, etag: "f".repeat(64) } : (value ?? null);
      },
    } as unknown as StorageDriver,
  };
}

const source = async () => ({
  frozenContentDir: "/frozen",
  entryPath: "index.html",
  files: [{ relativePath: "index.html", sizeBytes: 1, sha256: "a".repeat(64) }],
});
const mediaRenderer: GalleryCoverRenderer = {
  render: async () => ({ video: new Uint8Array(12), poster: new Uint8Array(8), probe: goodProbe }),
};

describe("gallery cover worker lifecycle", () => {
  test("stores validated media and atomically activates ready work", async () => {
    const db = fakePool();
    const blobs = storage();
    await expect(
      runNextGalleryCover({ pool: db.pool, storage: blobs.driver, renderer: mediaRenderer, resolveSource: source }),
    ).resolves.toBe("ready");
    expect(blobs.puts).toHaveLength(2);
    expect(db.settlements).toEqual([]);
    expect(db.cleanupKeys).toHaveLength(2);
    expect(db.renewals).toBeGreaterThanOrEqual(5);
  });

  test("preserves every renderer classification and media-invalid classification", async () => {
    for (const code of [
      "toolchain_unavailable",
      "source_unavailable",
      "render_timeout",
      "probe_rejected",
      "render_failed",
    ] as const) {
      const db = fakePool();
      const renderer: GalleryCoverRenderer = {
        render: async () => {
          throw new GalleryCoverRenderError(code);
        },
      };
      await expect(
        runNextGalleryCover({ pool: db.pool, storage: storage().driver, renderer, resolveSource: source }),
      ).resolves.toBe("failed");
      expect(db.settlements).toEqual([{ status: "failed", code }]);
    }

    const db = fakePool();
    const renderer: GalleryCoverRenderer = {
      render: async () => ({ video: new Uint8Array(11), poster: new Uint8Array(8), probe: goodProbe }),
    };
    await runNextGalleryCover({ pool: db.pool, storage: storage().driver, renderer, resolveSource: source });
    expect(db.settlements).toEqual([{ status: "failed", code: "media_invalid" }]);
  });

  test("marks completion uncertainty ambiguous but fails safely before upload when staging its cleanup obligation fails", async () => {
    const completion = fakePool({ completionFails: true });
    await expect(
      runNextGalleryCover({
        pool: completion.pool,
        storage: storage().driver,
        renderer: mediaRenderer,
        resolveSource: source,
      }),
    ).resolves.toBe("ambiguous");
    expect(completion.settlements).toEqual([{ status: "ambiguous", code: "completion_indeterminate" }]);

    const cleanup = fakePool({ completionFails: true, cleanupFails: true });
    await expect(
      runNextGalleryCover({
        pool: cleanup.pool,
        storage: storage().driver,
        renderer: mediaRenderer,
        resolveSource: source,
      }),
    ).resolves.toBe("failed");
    expect(cleanup.settlements).toEqual([{ status: "failed", code: "render_failed" }]);
  });

  test("maps storage failure to a sanitized terminal failure", async () => {
    const db = fakePool();
    await expect(
      runNextGalleryCover({
        pool: db.pool,
        storage: storage({ failFirst: true }).driver,
        renderer: mediaRenderer,
        resolveSource: source,
      }),
    ).resolves.toBe("failed");
    expect(db.settlements).toEqual([{ status: "failed", code: "render_failed" }]);
  });

  test("keeps the video cleanup obligation when poster upload fails", async () => {
    const db = fakePool();
    const blobs = storage({ failSecond: true });
    await expect(
      runNextGalleryCover({
        pool: db.pool,
        storage: blobs.driver,
        renderer: mediaRenderer,
        resolveSource: source,
      }),
    ).resolves.toBe("failed");
    expect(blobs.puts).toHaveLength(1);
    expect(db.cleanupKeys).toHaveLength(2);
    expect(db.settlements).toEqual([{ status: "failed", code: "render_failed" }]);
  });

  test("rejects corrupt put and authoritative head receipts before activation", async () => {
    for (const storageOptions of [{ corruptPut: true }, { corruptHead: true }]) {
      const db = fakePool();
      await expect(
        runNextGalleryCover({
          pool: db.pool,
          storage: storage(storageOptions).driver,
          renderer: mediaRenderer,
          resolveSource: source,
        }),
      ).resolves.toBe("failed");
      expect(db.settlements).toEqual([{ status: "failed", code: "media_invalid" }]);
    }
  });

  test("settles a source swap discovered after claim as superseded without rendering", async () => {
    const db = fakePool();
    let renders = 0;
    await expect(
      runNextGalleryCover({
        pool: db.pool,
        storage: storage().driver,
        renderer: {
          render: async () => {
            renders += 1;
            return mediaRenderer.render({} as never);
          },
        },
        resolveSource: async () => {
          throw new GalleryCoverRenderError("source_superseded");
        },
      }),
    ).resolves.toBe("superseded");
    expect(renders).toBe(0);
  });
});

describe("gallery cover worker poller", () => {
  test("each single-flight tick expires leases, drains cleanup, then claims render work", async () => {
    const sql: string[] = [];
    const query = async (text: string) => {
      sql.push(text);
      if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    };
    const pool = { query, connect: async () => ({ query, release() {} }) } as never;
    const worker = createGalleryCoverWorker({
      pool,
      storage: storage().driver,
      renderer: mediaRenderer,
      resolveSource: source,
      intervalMs: 60_000,
    });
    await worker.tick();
    await worker.stop();
    expect(sql.findIndex((text) => text.includes("lease_expires_at <= NOW()"))).toBeGreaterThanOrEqual(0);
    expect(sql.findIndex((text) => text.includes("gallery_cover_cleanup_jobs"))).toBeGreaterThan(0);
    expect(sql.findIndex((text) => text.includes("FROM candidate"))).toBeGreaterThan(0);
  });
});
