import { describe, expect, test } from "bun:test";

import {
  ARTIFACT_MEASURE_INTERVALS_MS,
  PREVIEW_HEIGHT_MESSAGE_TYPE,
  PREVIEW_LINKED_IMAGE_ATTRIBUTE,
} from "../preview-constants";

describe("preview-constants", () => {
  // These pin the cross-frame wire contract. The string values are the actual
  // protocol — renaming the constant is fine, changing the value silently
  // breaks parent ↔ iframe messaging, so the value is asserted directly.
  test("height message type matches the wire protocol string", () => {
    expect(PREVIEW_HEIGHT_MESSAGE_TYPE).toBe("somic:artifact-preview-height");
  });

  test("linked-image attribute matches the preview runtime contract", () => {
    expect(PREVIEW_LINKED_IMAGE_ATTRIBUTE).toBe("data-somic-preview-linked-image");
  });

  test("measure intervals are the four ascending delays", () => {
    expect(ARTIFACT_MEASURE_INTERVALS_MS).toEqual([100, 400, 1200, 2500]);
  });
});
