/**
 * Deterministic hash of an artifact directory tree.
 *
 * Cache key for export results: same artifact bytes → same hash → cache hit.
 * Excludes the `exports/` subdirectory itself so a successful export does not
 * invalidate its own cache entry on the next request.
 *
 * Hash is sha256 over a canonical listing: sorted relative paths + file sizes
 * + file mtimes. We deliberately avoid hashing file contents — this directory
 * contains MBs of HTML/images and the goal is "did anything change", not
 * cryptographic integrity.
 */

import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export const ARTIFACT_HASH_EXCLUDE_DIRS: readonly string[] = ["exports"];

interface FileEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

async function walk(root: string, current: string, excludeDirs: ReadonlySet<string>): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  const dirents = await readdir(current, { withFileTypes: true });
  for (const dirent of dirents) {
    const abs = join(current, dirent.name);
    if (dirent.isDirectory()) {
      // Exclude only at the top level — a nested folder happening to be named
      // "exports" deeper in the tree is content, not our cache directory.
      const isTopLevel = current === root;
      if (isTopLevel && excludeDirs.has(dirent.name)) continue;
      entries.push(...(await walk(root, abs, excludeDirs)));
    } else if (dirent.isFile()) {
      const s = await stat(abs);
      entries.push({
        path: relative(root, abs),
        size: s.size,
        mtimeMs: Math.floor(s.mtimeMs),
      });
    }
  }
  return entries;
}

/**
 * sha256 over a canonical listing of artifacts/{runId}/ — sorted by path.
 * Returns null if the directory does not exist (run never produced artifacts).
 */
export async function hashArtifactDir(artifactRoot: string): Promise<string | null> {
  try {
    const exists = await stat(artifactRoot);
    if (!exists.isDirectory()) return null;
  } catch {
    return null;
  }

  const exclude = new Set(ARTIFACT_HASH_EXCLUDE_DIRS);
  const files = await walk(artifactRoot, artifactRoot, exclude);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const hasher = createHash("sha256");
  for (const f of files) {
    hasher.update(`${f.path}\0${f.size}\0${f.mtimeMs}\n`);
  }
  return hasher.digest("hex");
}
