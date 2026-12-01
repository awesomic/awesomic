/**
 * Image storage: saves generated images to the local artifacts directory.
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

/** Result of saving an image. */
export interface StoredImage {
  id: string;
  url: string;
  path: string;
  extension: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
}

/** Configuration for image storage. */
export interface ImageStorageConfig {
  /** Base directory for image artifacts. */
  storageDir: string;
  /** Base URL for serving images. */
  baseUrl: string;
  /** Real task-workspace root for security revalidation before writes. */
  workspaceRoot?: string;
}

/** Optional naming and anchored-write controls for a saved image. */
export interface ImageSaveOptions extends AnchoredImageWriteOptions {
  /** Short descriptive filename stem. Invalid or empty values fall back to a random image id. */
  basename?: string;
}

const DEFAULT_CONFIG: ImageStorageConfig = {
  storageDir: join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMAGES_DIR),
  baseUrl: "file://",
};

function generateImageId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 10);
  return `img-${timestamp}-${random}`;
}

const MAX_IMAGE_BASENAME_LENGTH = 80;

/** Convert an agent-provided filename stem to a safe lowercase ASCII kebab. */
export function sanitizeImageBasename(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const withoutImageExtension = value.trim().replace(/\.(?:avif|gif|jpe?g|png|webp)$/i, "");
  const sanitized = withoutImageExtension
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_IMAGE_BASENAME_LENGTH)
    .replace(/-+$/g, "");
  return sanitized.length > 0 ? sanitized : undefined;
}

function isFileExistsError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}

/**
 * Extract binary data from a base64 data URI or raw base64 string.
 */
function decodeImageData(imageData: string): { buffer: Buffer; extension: string; mimeType: string } {
  // Check for data URI format
  const dataUriMatch = imageData.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);

  if (dataUriMatch) {
    const subtype = dataUriMatch[1] ?? "png";
    const extension = subtype === "jpeg" ? "jpg" : subtype;
    const base64 = dataUriMatch[2] ?? "";
    return {
      buffer: Buffer.from(base64, "base64"),
      extension,
      mimeType: `image/${subtype}`,
    };
  }

  // Assume raw base64 PNG
  return {
    buffer: Buffer.from(imageData, "base64"),
    extension: "png",
    mimeType: "image/png",
  };
}

/**
 * Save image data (base64 or data URI) to the artifacts directory.
 * Returns the stored image metadata including URL and path.
 */
export async function saveImage(
  imageData: string,
  config: ImageStorageConfig = DEFAULT_CONFIG,
  options: ImageSaveOptions = {},
): Promise<StoredImage> {
  if (!imageData || imageData.trim().length === 0) {
    throw new Error("Image data cannot be empty");
  }

  const { buffer, extension, mimeType } = decodeImageData(imageData);
  const preferredBasename = sanitizeImageBasename(options.basename);
  const baseImageId = preferredBasename ?? generateImageId();
  const anchoredWriteOptions: AnchoredImageWriteOptions = options;

  if (!config.workspaceRoot) {
    await mkdir(config.storageDir, { recursive: true });
  }
  const workspaceRoot = await verifyPreparedImageOutputStorage(config);

  let suffix = 1;
  let imageId = baseImageId;
  let filename = `${imageId}.${extension}`;
  let filePath = join(config.storageDir, filename);
  while (true) {
    try {
      if (workspaceRoot) {
        await writeImageThroughAnchoredDirectory(workspaceRoot, config.baseUrl, filename, buffer, anchoredWriteOptions);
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
      break;
    } catch (error) {
      // Descriptive names intentionally converge. Exclusive creation makes
      // concurrent variants safe; only an actual collision advances the suffix.
      if (!preferredBasename || !isFileExistsError(error)) throw error;
      suffix += 1;
      imageId = `${preferredBasename}-${suffix}`;
      filename = `${imageId}.${extension}`;
      filePath = join(config.storageDir, filename);
    }
  }

  const url = config.baseUrl === "file://" ? `file://${filePath}` : `${config.baseUrl}/${filename}`;

  return {
    id: imageId,
    url,
    path: filePath,
    extension,
    mime_type: mimeType,
    size_bytes: buffer.length,
    created_at: new Date().toISOString(),
  };
}
