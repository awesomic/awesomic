import { describe, expect, test } from "bun:test";
import { buildGalleryCoverStorageKey } from "@/gallery-covers/storage.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { createArtifactRequestHandlers } from "../server-artifact-handlers.ts";

const renderId = "11111111-1111-4111-8111-111111111111";
const sourcePublishId = "22222222-2222-4222-8222-222222222222";
const manifestHash = "a".repeat(64);
const digest = "b".repeat(64);

describe("gallery cover artifact dispatch", () => {
  test("routes GET and HEAD through the guarded immutable gallery cover lane before generic artifact auth", async () => {
    let genericAuthCalls = 0;
    const handlers = createArtifactRequestHandlers({
      artifactAccess: {
        checkArtifactAccess: async () => null,
        authorizeArtifactStaticPath: async () => {
          genericAuthCalls += 1;
          return new Response(null, { status: 403 });
        },
        resolveGalleryPreviewFile: async () => new Response(null, { status: 404 }),
      },
      pool: {
        query: async () => ({
          rows: [
            {
              storage_key: buildGalleryCoverStorageKey({
                renderId,
                sourcePublishId,
                manifestHash,
                renderSpecVersion: "gallery-cover-v1",
                digest,
                kind: "video",
              }),
              bytes: 4,
              sha256: digest,
              source_publish_id: sourcePublishId,
              manifest_hash: manifestHash,
              render_spec_version: "gallery-cover-v1",
            },
          ],
        }),
      } as never,
      storage: {
        head: async () => ({ size: 4, etag: digest, contentType: "video/mp4" }),
        getStream: async () => new Blob(["test"]).stream(),
      } as unknown as StorageDriver,
    });
    const logger = { error() {}, warn() {}, info() {}, debug() {} } as never;
    const pathname = `/artifacts/gallery-covers/${renderId}/cover.mp4`;
    expect((await handlers.handle(new Request(`http://test${pathname}`), "GET", pathname, logger)).status).toBe(200);
    expect(
      (await handlers.handle(new Request(`http://test${pathname}`, { method: "HEAD" }), "HEAD", pathname, logger))
        .status,
    ).toBe(200);
    expect(genericAuthCalls).toBe(0);
  });
});
