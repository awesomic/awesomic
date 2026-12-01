import { getVideoStudioModelOption } from "./video-models";

export const DEFAULT_VIDEO_NODE_SECONDS = 4;
export const MAX_VIDEO_NODE_SECONDS = 8;

const DEFAULT_MIN_SECONDS = 3;

export interface VideoDurationBounds {
  min: number;
  max: number;
  step: number;
  supportedSeconds: ReadonlyArray<number> | null;
  note: string;
}

export function videoDurationBoundsForModel(model: string | null | undefined): VideoDurationBounds {
  const supportedSeconds = getVideoStudioModelOption(model).capabilities.supportedDurationSeconds;
  if (supportedSeconds?.length) {
    return {
      min: supportedSeconds[0] ?? DEFAULT_VIDEO_NODE_SECONDS,
      max: supportedSeconds.at(-1) ?? MAX_VIDEO_NODE_SECONDS,
      step: supportedSeconds.length > 1 ? (supportedSeconds[1] ?? 1) - (supportedSeconds[0] ?? 0) : 1,
      supportedSeconds,
      note: `This model supports ${formatSupportedSeconds(supportedSeconds)} second clips.`,
    };
  }
  return {
    min: DEFAULT_MIN_SECONDS,
    max: MAX_VIDEO_NODE_SECONDS,
    step: 1,
    supportedSeconds: null,
    note: "This duration is sent to the video provider; prompt text alone will not change it.",
  };
}

export function normalizeVideoDurationSeconds(value: unknown, model: string | null | undefined): number {
  const bounds = videoDurationBoundsForModel(model);
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_VIDEO_NODE_SECONDS;
  const seconds = Math.floor(value);
  if (bounds.supportedSeconds?.length) {
    return bounds.supportedSeconds.reduce((closest, candidate) =>
      Math.abs(candidate - seconds) < Math.abs(closest - seconds) ? candidate : closest,
    );
  }
  return Math.min(bounds.max, Math.max(bounds.min, seconds));
}

function formatSupportedSeconds(values: ReadonlyArray<number>): string {
  const first = values[0] ?? DEFAULT_VIDEO_NODE_SECONDS;
  const last = values.at(-1) ?? first;
  if (values.length <= 1) return String(first);
  if (isConsecutive(values)) return `${first}–${last}`;
  return `${values.slice(0, -1).join(", ")}, or ${last}`;
}

function isConsecutive(values: ReadonlyArray<number>): boolean {
  return values.every((value, index) => index === 0 || value === (values[index - 1] ?? value) + 1);
}
