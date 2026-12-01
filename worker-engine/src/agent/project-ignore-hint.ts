/**
 * Which well-known generated folders and live database sidecars a project
 * actually has. They are user data until the project's own `ignore` says so:
 * when a turn-end listing of a project Drive hits its caps, Studio adds the
 * ones it met to that `ignore` (`addDriveIgnoreEntries`); the legacy host
 * folder-limit message names them as entries to add. One hint list for both.
 *
 * `dist`, `build` and `out` are never suggested: site publish reads them, and
 * a crawl-mode site can reference files there without naming a publish root.
 */

import { closeSync, openSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DIRECTORY_OPEN_FLAGS } from "./directory-fd.ts";
import {
  compileWorkspaceIgnoreEntries,
  hostWorkspaceIgnoreFileReader,
  loadProjectIgnoreRules,
  matchesWorkspaceIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "./workspace-ignore-rules.ts";

/** Every `ignore` entry Studio may suggest, in suggestion order. */
export const IGNORE_HINT_ENTRIES = Object.freeze([
  "node_modules/",
  ".next/",
  ".venv/",
  "__pycache__/",
  ".cache/",
  ".git/",
  "*-wal",
  "*-shm",
]);
const IGNORE_HINT_RULES = IGNORE_HINT_ENTRIES.map((entry) => ({
  entry,
  rules: compileWorkspaceIgnoreEntries([entry], []).rules,
}));

/** The folder names among the hints, for the host folder scan. */
const GENERATED_FOLDER_HINTS = IGNORE_HINT_ENTRIES.filter((entry) => entry.endsWith("/")).map((entry) =>
  entry.slice(0, -1),
);

/** The hint entries that match at least one of the file `paths` or folder `directories`, in hint order. */
export function findIgnoreHints(paths: readonly string[], directories: readonly string[] = []): string[] {
  return IGNORE_HINT_RULES.filter(
    ({ rules }) =>
      paths.some((path) => matchesWorkspaceIgnoreRules(path, rules)) ||
      directories.some((path) => matchesWorkspaceIgnoreRules(path, rules, true)),
  ).map(({ entry }) => entry);
}

/** Bounds the failure-path scan; a hint does not need the whole tree. */
const MAX_SCANNED_FOLDERS = 2_000;

/**
 * Generated folder names present in the project and not already ignored, in
 * `GENERATED_FOLDER_HINTS` order. Breadth-first, so root-level folders are
 * found first; never descends into a hit. Fails open to `[]`.
 */
export async function findGeneratedFolders(projectDir: string): Promise<string[]> {
  const rules = await loadIgnoreRules(projectDir);
  const found = new Set<string>();
  const queue = [""];
  for (let scanned = 0; scanned < queue.length && scanned < MAX_SCANNED_FOLDERS; scanned++) {
    const rel = queue[scanned] ?? "";
    const entries = await readdir(join(projectDir, rel), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (matchesWorkspaceIgnoreRules(child, rules, true)) continue;
      if (GENERATED_FOLDER_HINTS.includes(entry.name)) found.add(entry.name);
      else queue.push(child);
    }
    if (found.size === GENERATED_FOLDER_HINTS.length) break;
  }
  return GENERATED_FOLDER_HINTS.filter((name) => found.has(name));
}

async function loadIgnoreRules(projectDir: string): Promise<WorkspaceIgnoreRules> {
  let fd: number;
  try {
    fd = openSync(projectDir, DIRECTORY_OPEN_FLAGS);
  } catch {
    return NO_WORKSPACE_IGNORE_RULES;
  }
  try {
    return await loadProjectIgnoreRules(hostWorkspaceIgnoreFileReader(fd), { scope: "ignore_hint" });
  } finally {
    closeSync(fd);
  }
}
