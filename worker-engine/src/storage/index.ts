/**
 * Storage driver factory — the single entry point every file route should
 * use. Reading `process.env` elsewhere for storage config is a regression
 * (autoplan-09 §7.1 principle; codified as AGENTS.md § Non-negotiable implementation rules new invariant
 * landed in T4.3 doc sync).
 */

import { loadProjectsConfig } from "@/config/projects-config.ts";
import type { StorageDriver } from "./driver.ts";
import { LocalDiskDriver } from "./local-disk-driver.ts";
import { SpacesDriver } from "./spaces-driver.ts";

let cached: StorageDriver | null = null;

export function getStorageDriver(): StorageDriver {
  if (cached) return cached;
  const cfg = loadProjectsConfig();

  if (cfg.storageDriver === "local") {
    cached = new LocalDiskDriver({ root: cfg.storageRoot });
    return cached;
  }
  if (!cfg.spaces) throw new Error("storage driver 'spaces' requires Spaces config");
  cached = new SpacesDriver(cfg.spaces);
  return cached;
}

/** Test helper — clears the memoised driver so the next call re-reads config. */
export function resetStorageDriverForTesting(): void {
  cached = null;
}

export type { StorageBackendKind, StorageDriver } from "./driver.ts";
export {
  buildFileKey,
  buildForumAttachmentKey,
  FILE_KEY_REGEX,
  FORUM_ATTACHMENT_KEY_REGEX,
  sanitizeExtension,
} from "./keys.ts";
export { LocalDiskDriver } from "./local-disk-driver.ts";
export { SpacesDriver } from "./spaces-driver.ts";
