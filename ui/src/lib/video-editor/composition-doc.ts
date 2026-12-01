import * as v from "valibot";

export const COMPOSITION_DOC_PATH = "video/composition.json" as const;
export const VIDEO_SHOT_ASSETS_DIR = "video/assets/shots" as const;
export const VIDEO_UPLOAD_ASSETS_DIR = "video/assets/uploads" as const;
export const VIDEO_RENDERS_DIR = "video/renders" as const;

const numberValue = v.number();
const baseItem = {
  id: v.string(),
  durationInFrames: numberValue,
  from: numberValue,
  top: numberValue,
  left: numberValue,
  width: numberValue,
  height: numberValue,
  opacity: numberValue,
  isDraggingInTimeline: v.boolean(),
};
const crop = { cropLeft: numberValue, cropTop: numberValue, cropRight: numberValue, cropBottom: numberValue };
const rotation = { rotation: numberValue };
const borderRadius = { borderRadius: numberValue };
const fontStyle = v.object({ variant: v.string(), weight: v.string() });
const textAlign = v.picklist(["left", "center", "right"] as const);
const direction = v.picklist(["ltr", "rtl"] as const);

const sourceShot = { sourceShotId: v.optional(v.string()) };
const imageItem = v.object({
  ...baseItem,
  ...sourceShot,
  ...borderRadius,
  ...crop,
  ...rotation,
  type: v.literal("image"),
  assetId: v.string(),
  keepAspectRatio: v.boolean(),
  fadeInDurationInSeconds: numberValue,
  fadeOutDurationInSeconds: numberValue,
});
const videoItem = v.object({
  ...baseItem,
  ...sourceShot,
  ...borderRadius,
  ...crop,
  ...rotation,
  type: v.literal("video"),
  videoStartFromInSeconds: numberValue,
  decibelAdjustment: numberValue,
  playbackRate: numberValue,
  audioFadeInDurationInSeconds: numberValue,
  audioFadeOutDurationInSeconds: numberValue,
  fadeInDurationInSeconds: numberValue,
  fadeOutDurationInSeconds: numberValue,
  assetId: v.string(),
  keepAspectRatio: v.boolean(),
});
const gifItem = v.object({
  ...baseItem,
  ...sourceShot,
  ...borderRadius,
  ...crop,
  ...rotation,
  type: v.literal("gif"),
  gifStartFromInSeconds: numberValue,
  playbackRate: numberValue,
  assetId: v.string(),
  keepAspectRatio: v.boolean(),
  fadeInDurationInSeconds: numberValue,
  fadeOutDurationInSeconds: numberValue,
});
const audioItem = v.object({
  ...baseItem,
  ...sourceShot,
  type: v.literal("audio"),
  audioStartFromInSeconds: numberValue,
  decibelAdjustment: numberValue,
  playbackRate: numberValue,
  audioFadeInDurationInSeconds: numberValue,
  audioFadeOutDurationInSeconds: numberValue,
  assetId: v.string(),
});
const solidItem = v.object({
  ...baseItem,
  ...sourceShot,
  ...borderRadius,
  ...rotation,
  type: v.literal("solid"),
  color: v.string(),
  keepAspectRatio: v.boolean(),
  fadeInDurationInSeconds: numberValue,
  fadeOutDurationInSeconds: numberValue,
});
const textItem = v.object({
  ...baseItem,
  ...sourceShot,
  ...rotation,
  type: v.literal("text"),
  text: v.string(),
  color: v.string(),
  align: textAlign,
  fontFamily: v.string(),
  fontStyle,
  fontSize: numberValue,
  lineHeight: numberValue,
  letterSpacing: numberValue,
  resizeOnEdit: v.boolean(),
  direction,
  strokeWidth: numberValue,
  strokeColor: v.string(),
  fadeInDurationInSeconds: numberValue,
  fadeOutDurationInSeconds: numberValue,
  background: v.nullable(v.object({ color: v.string(), horizontalPadding: numberValue, borderRadius: numberValue })),
});
const captionsItem = v.object({
  ...baseItem,
  ...sourceShot,
  ...rotation,
  type: v.literal("captions"),
  assetId: v.string(),
  fontFamily: v.string(),
  fontStyle,
  lineHeight: numberValue,
  letterSpacing: numberValue,
  fontSize: numberValue,
  align: textAlign,
  color: v.string(),
  highlightColor: v.string(),
  strokeWidth: numberValue,
  strokeColor: v.string(),
  direction,
  pageDurationInMilliseconds: numberValue,
  captionStartInSeconds: numberValue,
  maxLines: numberValue,
  fadeInDurationInSeconds: numberValue,
  fadeOutDurationInSeconds: numberValue,
});

export const CompositionItemSchema = v.variant("type", [
  imageItem,
  videoItem,
  gifItem,
  audioItem,
  solidItem,
  textItem,
  captionsItem,
]);
const assetBase = {
  filename: v.string(),
  id: v.string(),
  size: numberValue,
  remoteUrl: v.nullable(v.string()),
  remoteFileKey: v.nullable(v.string()),
  mimeType: v.string(),
};
const assetSchema = v.variant("type", [
  v.object({ ...assetBase, type: v.literal("image"), width: numberValue, height: numberValue }),
  v.object({
    ...assetBase,
    type: v.literal("video"),
    durationInSeconds: numberValue,
    hasAudioTrack: v.boolean(),
    width: numberValue,
    height: numberValue,
  }),
  v.object({
    ...assetBase,
    type: v.literal("gif"),
    durationInSeconds: numberValue,
    width: numberValue,
    height: numberValue,
  }),
  v.object({ ...assetBase, type: v.literal("audio"), durationInSeconds: numberValue }),
  // Caption entries are vendor-owned and may gain fields with @remotion/captions releases.
  v.object({
    ...assetBase,
    type: v.literal("caption"),
    captions: v.array(
      v.looseObject({
        text: v.string(),
        startMs: numberValue,
        endMs: numberValue,
        timestampMs: v.optional(v.nullable(numberValue)),
        confidence: v.optional(v.nullable(numberValue)),
      }),
    ),
  }),
]);

const undoableState = v.strictObject({
  tracks: v.array(
    v.strictObject({ items: v.array(v.string()), id: v.string(), hidden: v.boolean(), muted: v.boolean() }),
  ),
  assets: v.record(v.string(), assetSchema),
  items: v.record(v.string(), CompositionItemSchema),
  fps: numberValue,
  compositionWidth: numberValue,
  compositionHeight: numberValue,
  deletedAssets: v.array(
    v.strictObject({
      remoteUrl: v.nullable(v.string()),
      remoteFileKey: v.nullable(v.string()),
      assetId: v.string(),
      statusAtDeletion: v.picklist(["pending-upload", "in-progress", "uploaded", "error"] as const),
    }),
  ),
});

export const CompositionDocSchema = v.strictObject({ schema_version: v.literal(1), composition: undoableState });
export type CompositionDoc = v.InferOutput<typeof CompositionDocSchema>;
export type CompositionDefaults = Pick<CompositionDoc["composition"], "fps" | "compositionWidth" | "compositionHeight">;

export function parseCompositionDoc(text: string): { ok: true; doc: CompositionDoc } | { ok: false; error: string } {
  if (text.length > 1_000_000) return { ok: false, error: "Composition document exceeds 1 MB" };
  try {
    const result = v.safeParse(CompositionDocSchema, JSON.parse(text));
    return result.success
      ? { ok: true, doc: result.output }
      : { ok: false, error: result.issues.map((issue) => issue.message).join("; ") || "Invalid composition document" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid composition document" };
  }
}

export function serializeCompositionDoc(doc: CompositionDoc): string {
  return JSON.stringify(doc, null, 2);
}

export function emptyCompositionDoc(defaults: CompositionDefaults): CompositionDoc {
  return {
    schema_version: 1,
    composition: {
      tracks: [],
      assets: {},
      items: {},
      fps: defaults.fps,
      compositionWidth: defaults.compositionWidth,
      compositionHeight: defaults.compositionHeight,
      deletedAssets: [],
    },
  };
}
