import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Reported when the build carries no root `VERSION` file. */
export const APP_VERSION_UNKNOWN = "unknown";

/** Repo root `VERSION`, three levels above `worker-engine/src/shared/`. */
const DEFAULT_VERSION_FILE = join(import.meta.dir, "..", "..", "..", "VERSION");

/**
 * The release this build runs: the first line of the root `VERSION` file. One source for every
 * place that reports a version (the `worker.started` log event today).
 */
export function readAppVersion(versionFile: string = DEFAULT_VERSION_FILE): string {
  try {
    return readFileSync(versionFile, "utf8").split("\n")[0]?.trim() || APP_VERSION_UNKNOWN;
  } catch {
    return APP_VERSION_UNKNOWN;
  }
}
