import { lstat, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { loadGalleryPublishConfig } from "./config.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function galleryItemProofRoot(publishRoot: string, galleryItemId: string): string {
  if (!UUID_PATTERN.test(galleryItemId)) throw new Error("INVALID_GALLERY_ITEM_ID");
  const root = resolve(publishRoot);
  const target = resolve(root, galleryItemId);
  if (!target.startsWith(`${root}${sep}`)) throw new Error("GALLERY_PUBLISH_PATH_OUTSIDE_ROOT");
  return target;
}

/**
 * Remove one gallery item's public frozen copies and prove the item root is
 * gone. The UUID-scoped directory makes retries safe and prevents one account
 * deletion from touching another item's proof tree.
 */
export async function deleteGalleryItemPublishContent(
  galleryItemId: string,
  publishRoot = loadGalleryPublishConfig().publishRoot,
): Promise<void> {
  const target = galleryItemProofRoot(publishRoot, galleryItemId);
  const thumbnail = resolve(publishRoot, `${galleryItemId}.jpg`);
  await rm(target, { recursive: true, force: true });
  await rm(thumbnail, { force: true });
  for (const [label, path] of [
    ["root", target],
    ["thumbnail", thumbnail],
  ] as const) {
    try {
      await lstat(path);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    throw new Error(`GALLERY_PUBLISH_${label.toUpperCase()}_DELETE_READBACK_FAILED`);
  }
}
