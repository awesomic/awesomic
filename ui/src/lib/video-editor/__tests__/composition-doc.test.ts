import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import {
  CompositionDocSchema,
  emptyCompositionDoc,
  parseCompositionDoc,
  serializeCompositionDoc,
} from "../composition-doc";

const doc = {
  schema_version: 1 as const,
  composition: {
    tracks: [
      { id: "video", items: ["shot-1", "title"], hidden: false, muted: false },
      { id: "audio", items: ["shot-2"], hidden: false, muted: true },
    ],
    assets: {
      shotA: {
        id: "shotA",
        type: "video" as const,
        filename: "a.mp4",
        size: 10,
        remoteUrl: null,
        remoteFileKey: "a",
        mimeType: "video/mp4",
        durationInSeconds: 3,
        hasAudioTrack: true,
        width: 1920,
        height: 1080,
      },
    },
    items: {
      "shot-1": {
        id: "shot-1",
        type: "video" as const,
        durationInFrames: 90,
        from: 0,
        top: 0,
        left: 0,
        width: 1920,
        height: 1080,
        opacity: 1,
        isDraggingInTimeline: false,
        borderRadius: 0,
        rotation: 0,
        cropLeft: 0,
        cropTop: 0,
        cropRight: 0,
        cropBottom: 0,
        videoStartFromInSeconds: 0,
        decibelAdjustment: 0,
        playbackRate: 1,
        audioFadeInDurationInSeconds: 0,
        audioFadeOutDurationInSeconds: 0,
        fadeInDurationInSeconds: 0,
        fadeOutDurationInSeconds: 0,
        assetId: "shotA",
        keepAspectRatio: true,
        sourceShotId: "shot-1",
      },
      title: {
        id: "title",
        type: "text" as const,
        durationInFrames: 90,
        from: 0,
        top: 10,
        left: 10,
        width: 400,
        height: 100,
        opacity: 1,
        isDraggingInTimeline: false,
        rotation: 0,
        text: "Hello",
        color: "#fff",
        align: "center" as const,
        fontFamily: "Inter",
        fontStyle: { variant: "normal", weight: "400" },
        fontSize: 48,
        lineHeight: 1,
        letterSpacing: 0,
        resizeOnEdit: true,
        direction: "ltr" as const,
        strokeWidth: 0,
        strokeColor: "#000",
        fadeInDurationInSeconds: 0,
        fadeOutDurationInSeconds: 0,
        background: null,
      },
      "shot-2": {
        id: "shot-2",
        type: "solid" as const,
        durationInFrames: 30,
        from: 0,
        top: 0,
        left: 0,
        width: 100,
        height: 100,
        opacity: 1,
        isDraggingInTimeline: false,
        borderRadius: 0,
        rotation: 0,
        color: "#000",
        keepAspectRatio: true,
        fadeInDurationInSeconds: 0,
        fadeOutDurationInSeconds: 0,
      },
    },
    fps: 30,
    compositionWidth: 1920,
    compositionHeight: 1080,
    deletedAssets: [],
  },
};

describe("composition document", () => {
  test("round-trips a realistic document", () => {
    const parsed = parseCompositionDoc(serializeCompositionDoc(doc));
    expect(parsed).toEqual({ ok: true, doc });
  });

  test.each([
    ["wrong schema version", { ...doc, schema_version: 2 }],
    [
      "malformed item type",
      {
        ...doc,
        composition: {
          ...doc.composition,
          items: { ...doc.composition.items, title: { ...doc.composition.items.title, type: "unknown" } },
        },
      },
    ],
    [
      "missing nested field",
      { ...doc, composition: { ...doc.composition, tracks: [{ id: "x", items: [], hidden: false }] } },
    ],
    ["non-object input", []],
  ])("rejects %s", (_name, value) => expect(parseCompositionDoc(JSON.stringify(value)).ok).toBe(false));

  test("rejects oversized input and garbage", () => {
    expect(parseCompositionDoc("not json").ok).toBe(false);
    expect(parseCompositionDoc("x".repeat(1_000_001)).ok).toBe(false);
  });

  test("empty document validates", () => {
    const value = emptyCompositionDoc({ fps: 30, compositionWidth: 1920, compositionHeight: 1080 });
    expect(v.safeParse(CompositionDocSchema, value).success).toBe(true);
  });
});
