import { describe, expect, test } from "bun:test";
import { matchRouteEntry, type RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { createGalleryCoverRerunHandler } from "./gallery-cover-rerun.ts";

const admin = { userId: "user-1", userRole: "admin" } as never;
const user = { userId: "user-2", userRole: "user" } as never;

describe("admin gallery cover rerun route", () => {
  test("is mounted as an authenticated POST before generic gallery mutations", () => {
    const handler = async () => new Response("ok");
    const entries = buildServerRouteEntries({ wrappedRerunGalleryCover: handler }).filter(Boolean) as RouteEntry[];
    const entry = entries.find((candidate) => candidate.id === "admin.gallery.cover-rerun");
    expect(entry && [entry.method, entry.access]).toEqual(["POST", "auth"]);
    expect(
      entry &&
        matchRouteEntry(entry, {
          method: "POST",
          pathname: "/admin/gallery/11111111-1111-4111-8111-111111111111/cover/rerun",
        }),
    ).not.toBeNull();
  });

  test("denies non-admin mutation before admission", async () => {
    let called = false;
    const handler = createGalleryCoverRerunHandler({
      admit: async () => {
        called = true;
        throw new Error("unexpected");
      },
    });
    await expect(
      handler(new Request("http://localhost/admin/gallery/item-1/cover/rerun", { method: "POST" }), user, "item-1"),
    ).rejects.toThrow("Admin access required");
    expect(called).toBe(false);
  });

  test("returns the same sanitized job contract for an idempotent replay", async () => {
    const handler = createGalleryCoverRerunHandler({
      admit: async (_pool, args) => ({
        replay: true,
        job: {
          id: "render-1",
          galleryItemId: args.galleryItemId,
          sourcePublishId: "publish-1",
          manifestHash: "a".repeat(64),
          renderSpecVersion: "gallery-cover-v1",
          generation: 2,
          status: "running",
          idempotencyKey: args.idempotencyKey,
          errorCode: null,
        },
      }),
      pool: {} as never,
    });
    const response = await handler(
      new Request("http://localhost/admin/gallery/item-1/cover/rerun", {
        method: "POST",
        headers: { "Idempotency-Key": "rerun-1" },
      }),
      admin,
      "item-1",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      cover_render: { id: "render-1", generation: 2, status: "running", error_code: null },
      idempotency_replay: true,
    });
  });
});
