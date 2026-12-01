import type { GalleryCoverRenderJob, GalleryCoverSourceFile } from "./types.ts";

export type GalleryCoverRenderErrorCode =
  | "toolchain_unavailable"
  | "source_unavailable"
  | "source_superseded"
  | "render_timeout"
  | "render_failed"
  | "probe_rejected"
  | "media_invalid"
  | "completion_indeterminate";

export class GalleryCoverRenderError extends Error {
  constructor(
    readonly code: GalleryCoverRenderErrorCode,
    cause?: unknown,
  ) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = "GalleryCoverRenderError";
  }
}

export const GALLERY_COVER_RENDER_ENV_KEYS = [
  "CHROME_EXECUTABLE",
  "HOME",
  "LANG",
  "LC_ALL",
  "PATH",
  "REMOTION_BROWSER_EXECUTABLE",
  "TMP",
  "TMPDIR",
] as const;

export function buildGalleryCoverRenderEnv(source: NodeJS.ProcessEnv, tempDir: string): Record<string, string> {
  const env: Record<string, string> = { TMP: tempDir, TMPDIR: tempDir };
  for (const key of GALLERY_COVER_RENDER_ENV_KEYS) if (source[key]) env[key] = source[key] as string;
  return env;
}

export interface GalleryCoverRenderedMedia {
  video: Uint8Array;
  poster: Uint8Array;
  probe: unknown;
}

/** Implemented by the Vercel adapter: its only input is trusted P1 identity plus a server-resolved frozen directory. */
export interface GalleryCoverRenderer {
  render(input: {
    job: GalleryCoverRenderJob;
    frozenContentDir: string;
    entryPath: string;
    files: GalleryCoverSourceFile[];
    timeoutMs: 300_000;
  }): Promise<GalleryCoverRenderedMedia>;
}

export const GALLERY_COVER_COMPOSITION = {
  id: "GalleryCover",
  motion: "hero-settle-slow-scroll",
  width: 960,
  height: 540,
  fps: 24,
  durationInFrames: 144,
} as const;
