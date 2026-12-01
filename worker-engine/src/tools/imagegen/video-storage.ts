/**
 * Video storage: downloads and saves generated videos to the local artifacts directory.
 */

import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACT_PATHS } from "../../shared/artifact-paths.ts";
import {
  type AnchoredImageWriteOptions,
  verifyPreparedImageOutputStorage,
  writeImageThroughAnchoredDirectory,
} from "./output-directory.ts";

/**
 * Every generated video is saved under this extension. The worker reads the
 * saved name back from the tool result and registers it as `video/mp4`, so it
 * admits only this extension there.
 */
export const GENERATED_VIDEO_FILE_EXTENSION = ".mp4";

/** Result of saving a video. */
export interface StoredVideo {
  id: string;
  url: string;
  path: string;
  size_bytes: number;
  source_url: string;
  created_at: string;
}

/** Configuration for video storage. */
export interface VideoStorageConfig {
  /** Base directory for video artifacts. */
  storageDir: string;
  /** Base URL prefix for HTML references. */
  baseUrl: string;
  /** Canonical task workspace used to revalidate prepared output paths. */
  workspaceRoot?: string;
}

const DEFAULT_CONFIG: VideoStorageConfig = {
  storageDir: join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.VIDEOS_DIR),
  baseUrl: ARTIFACT_PATHS.VIDEOS_DIR,
};

const MP4_FILE_TYPE_BOX = "ftyp";
const MIN_MP4_FILE_TYPE_BOX_BYTES = 16;

/**
 * Minimal ISO BMFF/MP4 validation at the persistence boundary. This rejects
 * HTML/JSON/error bodies renamed to .mp4 without pretending to decode media.
 */
export function isMp4VideoData(videoData: ArrayBuffer | Uint8Array): boolean {
  const bytes = videoData instanceof ArrayBuffer ? new Uint8Array(videoData) : videoData;
  if (bytes.byteLength < MIN_MP4_FILE_TYPE_BOX_BYTES) return false;

  const declaredBoxSize = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  const boxType = String.fromCharCode(...bytes.subarray(4, 8));
  return (
    declaredBoxSize >= MIN_MP4_FILE_TYPE_BOX_BYTES &&
    declaredBoxSize <= bytes.byteLength &&
    boxType === MP4_FILE_TYPE_BOX
  );
}

function generateVideoId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 10);
  return `vid-${timestamp}-${random}`;
}

async function writeVideoBuffer(
  buffer: Buffer,
  sourceUrl: string,
  config: VideoStorageConfig,
  options: AnchoredImageWriteOptions,
): Promise<StoredVideo> {
  const videoId = generateVideoId();
  const filename = `${videoId}${GENERATED_VIDEO_FILE_EXTENSION}`;
  const filePath = join(config.storageDir, filename);

  if (!config.workspaceRoot) {
    await mkdir(config.storageDir, { recursive: true });
  }
  const workspaceRoot = await verifyPreparedImageOutputStorage(config);
  if (workspaceRoot) {
    await writeImageThroughAnchoredDirectory(workspaceRoot, config.baseUrl, filename, buffer, options);
  } else {
    const handle = await open(
      filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      await handle.writeFile(buffer);
    } finally {
      await handle.close();
    }
  }

  const url = `${config.baseUrl}/${filename}`;

  return {
    id: videoId,
    url,
    path: filePath,
    size_bytes: buffer.length,
    source_url: sourceUrl,
    created_at: new Date().toISOString(),
  };
}

/**
 * Save already downloaded video bytes locally.
 * Returns stored video metadata including relative URL for HTML references.
 */
export async function saveVideoData(
  videoData: ArrayBuffer | Uint8Array,
  sourceUrl: string,
  config: VideoStorageConfig = DEFAULT_CONFIG,
  options: AnchoredImageWriteOptions = {},
): Promise<StoredVideo> {
  if (!sourceUrl || sourceUrl.trim().length === 0) {
    throw new Error("Video source URL cannot be empty");
  }

  const buffer = Buffer.from(videoData instanceof ArrayBuffer ? new Uint8Array(videoData) : videoData);
  if (buffer.length === 0) {
    throw new Error("Video data cannot be empty");
  }
  if (!isMp4VideoData(buffer)) {
    throw new Error("Video data was not a valid MP4");
  }

  return await writeVideoBuffer(buffer, sourceUrl, config, options);
}

/**
 * Download a video from a URL and save it locally.
 * Returns stored video metadata including relative URL for HTML references.
 */
export async function saveVideo(
  sourceUrl: string,
  config: VideoStorageConfig = DEFAULT_CONFIG,
  options: AnchoredImageWriteOptions = {},
): Promise<StoredVideo> {
  if (!sourceUrl || sourceUrl.trim().length === 0) {
    throw new Error("Video source URL cannot be empty");
  }

  const response = await fetch(sourceUrl);
  if (!response.ok) {
    throw new Error(`Failed to download video: HTTP ${response.status}`);
  }
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "video/mp4") {
    throw new Error(`Downloaded video content type was not video/mp4 (received ${contentType ?? "missing"})`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error("Video data cannot be empty");
  }
  if (!isMp4VideoData(buffer)) {
    throw new Error("Video data was not a valid MP4");
  }

  return await writeVideoBuffer(buffer, sourceUrl, config, options);
}
