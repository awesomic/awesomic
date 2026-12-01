import { describe, expect, test } from "bun:test";
import { admitInitialGalleryCover, drainInitialGalleryCoverAdmission } from "./initial-admission.ts";

describe("initial gallery cover admission", () => {
  test("admits only the exact newly approved active ready publish with a deterministic key", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const query = async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (queries.length === 1) return { rows: [{ active_publish_id: "publish-1" }] };
      if (sql.includes("SELECT * FROM gallery_cover_renders")) return { rows: [] };
      if (sql.includes("INSERT INTO gallery_cover_renders")) {
        return {
          rows: [
            {
              id: "render-1",
              gallery_item_id: "item-1",
              source_publish_id: "publish-1",
              manifest_hash: "a".repeat(64),
              render_spec_version: "gallery-cover-v1",
              generation: 1,
              status: "queued",
              idempotency_key: "approval:publish-1",
              error_code: null,
            },
          ],
        };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT gi.id, gi.active_publish_id"))
        return { rows: [{ id: "item-1", active_publish_id: "publish-1", manifest_hash: "a".repeat(64) }] };
      throw new Error(`unexpected query: ${sql}`);
    };
    const pool = { query, connect: async () => ({ query, release() {} }) } as never;
    await admitInitialGalleryCover({
      pool,
      galleryItemId: "item-1",
      sourcePublishId: "publish-1",
      requestedBy: "user-1",
    });
    expect(queries.some(({ values }) => values?.includes("approval:publish-1"))).toBe(true);
  });

  test("does not enqueue when the approval/source pointer is no longer current", async () => {
    let calls = 0;
    const pool = {
      query: async () => {
        calls += 1;
        return { rows: [] };
      },
    } as never;
    await admitInitialGalleryCover({
      pool,
      galleryItemId: "item-1",
      sourcePublishId: "publish-1",
      requestedBy: "user-1",
    });
    expect(calls).toBe(1);
  });

  test("retains a mutation-owned admission after failure and removes it after idempotent recovery", async () => {
    const updates: string[] = [];
    let attempts = 0;
    const pool = {
      query: async (sql: string) => {
        updates.push(sql);
        if (sql.includes("UPDATE gallery_cover_admission_jobs j")) {
          attempts += 1;
          return {
            rows: [
              {
                id: "job-1",
                gallery_item_id: "item-1",
                source_publish_id: "publish-1",
                requested_by: "user-1",
              },
            ],
          };
        }
        if (sql.includes("SELECT gi.active_publish_id")) {
          if (attempts === 1) throw new Error("transient admission failure");
          return { rows: [] };
        }
        if (sql.includes("SET lease_token = NULL")) return { rows: [], rowCount: 1 };
        if (sql.includes("DELETE FROM gallery_cover_admission_jobs")) return { rows: [], rowCount: 1 };
        throw new Error(`unexpected query: ${sql}`);
      },
    } as never;
    await expect(drainInitialGalleryCoverAdmission(pool)).resolves.toBe("retry");
    expect(updates.some((sql) => sql.includes("last_error_code = 'admission_failed'"))).toBe(true);
    await expect(drainInitialGalleryCoverAdmission(pool)).resolves.toBe("admitted");
    expect(updates.some((sql) => sql.includes("DELETE FROM gallery_cover_admission_jobs"))).toBe(true);
  });
});
