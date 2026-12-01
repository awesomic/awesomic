import { describe, expect, test } from "bun:test";
import { parseCompositionDoc } from "../composition-doc";

// parity fixture: worker buildCompositionHintExample — update together
const workerCompositionHintExample = {
  schema_version: 1,
  composition: {
    tracks: [{ id: "video-track", items: ["video-shot-1"], hidden: false, muted: false }],
    assets: {
      "file-1": {
        id: "file-1",
        type: "video",
        filename: "take-shot-1.mp4",
        size: 12,
        remoteUrl: "/api/files/file-1/stream?video_version=version-1",
        remoteFileKey: null,
        mimeType: "video/mp4",
        durationInSeconds: 4,
        hasAudioTrack: false,
        width: 1080,
        height: 1920,
      },
    },
    items: {
      "video-shot-1": {
        id: "video-shot-1",
        type: "video",
        durationInFrames: 120,
        from: 0,
        top: 0,
        left: 0,
        width: 1080,
        height: 1920,
        opacity: 1,
        isDraggingInTimeline: false,
        borderRadius: 0,
        cropLeft: 0,
        cropTop: 0,
        cropRight: 0,
        cropBottom: 0,
        rotation: 0,
        videoStartFromInSeconds: 0,
        decibelAdjustment: 0,
        playbackRate: 1,
        audioFadeInDurationInSeconds: 0,
        audioFadeOutDurationInSeconds: 0,
        fadeInDurationInSeconds: 0,
        fadeOutDurationInSeconds: 0,
        assetId: "file-1",
        keepAspectRatio: true,
        sourceShotId: "shot-1",
      },
    },
    fps: 30,
    compositionWidth: 1080,
    compositionHeight: 1920,
    deletedAssets: [],
  },
};

describe("worker composition hint parity", () => {
  test("accepts the canonical video_generate_shot example", () => {
    expect(parseCompositionDoc(JSON.stringify(workerCompositionHintExample))).toEqual({
      ok: true,
      doc: workerCompositionHintExample,
    });
  });
});
