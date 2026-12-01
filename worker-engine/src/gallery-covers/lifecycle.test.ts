import { describe, expect, test } from "bun:test";
import {
  admitGalleryCoverRender,
  claimNextGalleryCoverRender,
  completeGalleryCoverRender,
  failGalleryCoverRender,
  markExpiredGalleryCoverRendersAmbiguous,
  markGalleryCoverRenderAmbiguous,
  renewGalleryCoverRenderLease,
} from "./lifecycle.ts";
import { buildGalleryCoverStorageKey } from "./storage.ts";

const sourcePublishId = "33333333-3333-4333-8333-333333333333";
const manifestHash = "a".repeat(64);

function scriptedPool(results: Array<{ rows?: unknown[]; rowCount?: number }>) {
  const queries: Array<{ sql: string; values: unknown[] | undefined }> = [];
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 };
      const next = results.shift();
      if (!next) throw new Error(`Unexpected query: ${sql}`);
      return { rows: next.rows ?? [], rowCount: next.rowCount ?? next.rows?.length ?? 0 };
    },
    release: () => {},
  };
  return { pool: { connect: async () => client, query: client.query } as never, queries };
}

const completion = {
  renderId: "11111111-1111-4111-8111-111111111111",
  leaseToken: "22222222-2222-4222-8222-222222222222",
  videoStorageKey: buildGalleryCoverStorageKey({
    renderId: "11111111-1111-4111-8111-111111111111",
    sourcePublishId,
    manifestHash,
    renderSpecVersion: "gallery-cover-v1",
    digest: "a".repeat(64),
    kind: "video",
  }),
  posterStorageKey: buildGalleryCoverStorageKey({
    renderId: "11111111-1111-4111-8111-111111111111",
    sourcePublishId,
    manifestHash,
    renderSpecVersion: "gallery-cover-v1",
    digest: "b".repeat(64),
    kind: "poster",
  }),
  videoSha256: "a".repeat(64),
  posterSha256: "b".repeat(64),
  videoBytes: 100,
  posterBytes: 50,
  renderDurationMs: 1_000,
};

describe("gallery cover completion fencing", () => {
  test("activates a validated render only while its frozen source is still active", async () => {
    const { pool, queries } = scriptedPool([
      {
        rows: [
          {
            id: completion.renderId,
            gallery_item_id: "item-1",
            source_publish_id: sourcePublishId,
            manifest_hash: manifestHash,
            render_spec_version: "gallery-cover-v1",
            status: "running",
            lease_token: completion.leaseToken,
            active_publish_id: sourcePublishId,
          },
        ],
      },
      { rowCount: 1 },
      { rowCount: 1 },
    ]);
    await expect(completeGalleryCoverRender(pool, completion)).resolves.toEqual({ outcome: "activated" });
    expect(queries.some(({ sql }) => sql.includes("active_cover_render_id"))).toBe(true);
    expect(queries.some(({ sql }) => sql.includes("status = 'ready'"))).toBe(true);
  });

  test("supersedes stale work without changing the last-good active pointer", async () => {
    const { pool, queries } = scriptedPool([
      {
        rows: [
          {
            id: completion.renderId,
            gallery_item_id: "item-1",
            source_publish_id: sourcePublishId,
            manifest_hash: manifestHash,
            render_spec_version: "gallery-cover-v1",
            status: "running",
            lease_token: completion.leaseToken,
            active_publish_id: "publish-2",
          },
        ],
      },
      { rowCount: 1 },
      { rowCount: 2 },
    ]);
    await expect(completeGalleryCoverRender(pool, completion)).resolves.toEqual({ outcome: "superseded" });
    expect(queries.some(({ sql }) => sql.includes("active_cover_render_id"))).toBe(false);
  });

  test("failure and ambiguous settlement never clear the active pointer", async () => {
    const failed = scriptedPool([{ rowCount: 1 }]);
    await failGalleryCoverRender(failed.pool as never, {
      renderId: completion.renderId,
      leaseToken: completion.leaseToken,
      errorCode: "probe_rejected",
    });
    expect(failed.queries.every(({ sql }) => !sql.includes("active_cover_render_id"))).toBe(true);

    const ambiguous = scriptedPool([{ rowCount: 1 }]);
    await markGalleryCoverRenderAmbiguous(ambiguous.pool as never, {
      renderId: completion.renderId,
      leaseToken: completion.leaseToken,
      errorCode: "completion_indeterminate",
    });
    expect(ambiguous.queries[0]?.values?.[2]).toBe("ambiguous");
    expect(ambiguous.queries.every(({ sql }) => !sql.includes("active_cover_render_id"))).toBe(true);
  });
});

describe("gallery cover admission and lease", () => {
  const row = {
    id: "render-1",
    gallery_item_id: "item-1",
    source_publish_id: "publish-1",
    manifest_hash: "a".repeat(64),
    render_spec_version: "gallery-cover-v1",
    generation: 1,
    status: "queued",
    idempotency_key: "rerun-1",
    error_code: null,
  };

  test("returns the original job for the same item and idempotency key", async () => {
    const { pool, queries } = scriptedPool([
      { rows: [{ id: "item-1", active_publish_id: "publish-1", manifest_hash: "a".repeat(64) }] },
      { rows: [row] },
    ]);
    await expect(
      admitGalleryCoverRender(pool, { galleryItemId: "item-1", requestedBy: "user-1", idempotencyKey: "rerun-1" }),
    ).resolves.toEqual({
      replay: true,
      job: {
        id: "render-1",
        galleryItemId: "item-1",
        sourcePublishId: "publish-1",
        manifestHash: "a".repeat(64),
        renderSpecVersion: "gallery-cover-v1",
        generation: 1,
        status: "queued",
        idempotencyKey: "rerun-1",
        errorCode: null,
      },
    });
    expect(queries.some(({ sql }) => sql.includes("INSERT INTO gallery_cover_renders"))).toBe(false);
  });

  test("coalesces a fresh key onto existing live work for the same frozen source", async () => {
    const { pool } = scriptedPool([
      { rows: [{ id: "item-1", active_publish_id: "publish-1", manifest_hash: "a".repeat(64) }] },
      { rows: [] },
      { rows: [row] },
    ]);
    await expect(
      admitGalleryCoverRender(pool, { galleryItemId: "item-1", requestedBy: "user-1", idempotencyKey: "rerun-2" }),
    ).resolves.toMatchObject({ replay: true, job: { id: "render-1" } });
  });

  test("claims one queued job with skip-locked and a bounded lease", async () => {
    const { pool, queries } = scriptedPool([{ rows: [{ ...row, status: "running" }] }]);
    await expect(
      claimNextGalleryCoverRender(pool, {
        leaseToken: "22222222-2222-4222-8222-222222222222",
        leaseDurationSeconds: 300,
      }),
    ).resolves.toMatchObject({ id: "render-1", status: "running" });
    expect(queries[0]?.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(queries[0]?.values).toEqual(["22222222-2222-4222-8222-222222222222", 300]);
  });

  test("terminalizes expired leases as ambiguous instead of requeueing them", async () => {
    const { pool, queries } = scriptedPool([{ rowCount: 2 }]);
    await expect(markExpiredGalleryCoverRendersAmbiguous(pool)).resolves.toBe(2);
    expect(queries[0]?.sql).toContain("status = 'ambiguous'");
    expect(queries[0]?.sql).not.toContain("status = 'queued'");
  });

  test("rejects malformed or unbounded leases before touching the queue", async () => {
    const { pool, queries } = scriptedPool([]);
    await expect(claimNextGalleryCoverRender(pool, { leaseToken: "bad", leaseDurationSeconds: 300 })).rejects.toThrow(
      "Invalid gallery cover lease",
    );
    expect(queries).toEqual([]);
  });

  test("renews only the current unexpired token-fenced holder", async () => {
    const current = scriptedPool([{ rowCount: 1 }]);
    await expect(
      renewGalleryCoverRenderLease(current.pool, {
        renderId: completion.renderId,
        leaseToken: completion.leaseToken,
        leaseDurationSeconds: 900,
      }),
    ).resolves.toBe(true);
    expect(current.queries[0]?.sql).toContain("lease_token = $2 AND lease_expires_at > NOW()");

    const expired = scriptedPool([{ rowCount: 0 }]);
    await expect(
      renewGalleryCoverRenderLease(expired.pool, {
        renderId: completion.renderId,
        leaseToken: completion.leaseToken,
        leaseDurationSeconds: 900,
      }),
    ).resolves.toBe(false);
  });
});
