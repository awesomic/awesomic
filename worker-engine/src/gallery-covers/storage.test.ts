import { describe, expect, test } from "bun:test";
import {
  buildGalleryCoverStorageKey,
  parseGalleryCoverPublicPath,
  validateGalleryCoverStorageOwnership,
} from "./storage.ts";

const identity = {
  renderId: "11111111-1111-4111-8111-111111111111",
  sourcePublishId: "22222222-2222-4222-8222-222222222222",
  manifestHash: "a".repeat(64),
  renderSpecVersion: "gallery-cover-v1",
  digest: "b".repeat(64),
  kind: "video" as const,
};

describe("gallery cover storage boundary", () => {
  test("builds and verifies an exact content-addressed owner key", () => {
    const key = buildGalleryCoverStorageKey(identity);
    expect(key).toContain(`${identity.renderId}/${identity.sourcePublishId}/gallery-cover-v1/`);
    expect(() => validateGalleryCoverStorageOwnership({ ...identity, key })).not.toThrow();
    expect(() =>
      validateGalleryCoverStorageOwnership({
        ...identity,
        key: key.replace(identity.renderId, "33333333-3333-4333-8333-333333333333"),
      }),
    ).toThrow();
  });

  test("strictly parses only immutable public media paths", () => {
    expect(parseGalleryCoverPublicPath(`gallery-covers/${identity.renderId}/cover.mp4`)).toEqual({
      renderId: identity.renderId,
      kind: "video",
    });
    for (const path of [
      "gallery-covers/../cover.mp4",
      `gallery-covers/${identity.renderId}/x/cover.mp4`,
      `gallery-covers/${identity.renderId}\\cover.mp4`,
      `gallery-covers/${identity.renderId}/cover.webm`,
    ]) {
      expect(parseGalleryCoverPublicPath(path)).toBeNull();
    }
  });
});
