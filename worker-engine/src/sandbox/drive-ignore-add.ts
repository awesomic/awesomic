/**
 * The one writer of a project Drive's ignore setting: a turn-end listing that
 * hit its caps adds the generated folders it met (owner directive, 2026-11-25).
 * The edit itself is `project-ignore-add.ts`; this module reads and saves.
 */

import { createHash, randomUUID } from "node:crypto";
import { DEV_SERVER_CONFIG_FILE } from "@/agent/dev-server-config.ts";
import {
  type AddedIgnoreEntries,
  addIgnoreEntriesToConfig,
  addIgnoreEntriesToFile,
} from "@/agent/project-ignore-add.ts";
import { MAX_RUNTIME_CONFIG_BYTES, MAX_WORKSPACE_IGNORE_FILE_BYTES } from "@/agent/workspace-ignore-rules.ts";
import { driveWriteTempPath } from "@/project-files/drive-stored-file-fetch.ts";
import { renameToFreeDriveName, withNameTag } from "@/project-files/drive-write-through.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ProjectDriveLease } from "./project-drive-access.ts";

const log = createLogger("drive-ignore-add");

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Random names a kept concurrent write tries once every `name (n).ext` is taken, as a Files save does. */
const KEPT_WRITE_UNIQUE_NAME_TRIES = 5;

/** What the edit did: the entries it wrote, and a concurrent write it kept beside the file for Files to pick up. */
export interface DriveIgnoreEdit {
  added: AddedIgnoreEntries | null;
  keptPath: string | null;
}

const NO_EDIT: DriveIgnoreEdit = { added: null, keptPath: null };

/** The hints Studio may add: folders only, since a file hint such as a SQLite `*-wal` can hold committed data. */
export function folderIgnoreHints(entries: readonly string[]): string[] {
  return entries.filter((entry) => entry.endsWith("/"));
}

/**
 * Save `text` over `path` only while it still holds `before` (null: still
 * absent), so an edit another chat made since the read is never lost.
 * `saved: false` when it changed: the next capped listing tries again.
 */
async function saveIfUnchanged(
  lease: ProjectDriveLease,
  path: string,
  before: Uint8Array | null,
  text: string,
): Promise<{ saved: boolean; keptPath: string | null }> {
  const bytes = new TextEncoder().encode(text);
  if (before === null) {
    return { saved: (await lease.writeFile(path, bytes, { exclusive: true })) === "written", keptPath: null };
  }
  // A write temp, which no sweep removes: the swap may leave another writer's bytes there.
  const temp = driveWriteTempPath(path);
  await lease.writeFile(temp, bytes, { exclusive: true });
  const sha256 = createHash("sha256").update(before).digest("hex");
  const replaced = await lease.replaceIfUnchanged(temp, path, sha256).catch(async (error) => {
    // A throw comes before anything moved: the temp holds only these bytes.
    await lease.remove(temp).catch(() => undefined);
    throw error;
  });
  if (replaced === "renamed") return { saved: true, keptPath: null };
  if (replaced !== "changed_temp_kept") {
    await lease.remove(temp).catch(() => undefined);
    return { saved: false, keptPath: null };
  }
  // The temp may hold another writer's edit: it goes beside the file as `name (n).ext`,
  // or a name of its own once those are taken, and the turn end refreshes it into Files.
  const slash = path.lastIndexOf("/");
  const folder = slash < 0 ? null : path.slice(0, slash);
  const name = path.slice(slash + 1);
  let kept = await renameToFreeDriveName(lease, temp, { folder, name, taken: [name], attempts: Infinity });
  for (let tries = 0; kept.kind === "taken" && tries < KEPT_WRITE_UNIQUE_NAME_TRIES; tries++) {
    const tagged = withNameTag(name, randomUUID().slice(0, 8));
    kept = await renameToFreeDriveName(lease, temp, { folder, name: tagged, taken: [], attempts: 1 });
  }
  const keptPath = kept.kind === "placed" ? (folder ? `${folder}/${kept.name}` : kept.name) : null;
  log.warn("ignore entries not added: a concurrent write was kept beside the file", {
    project_id: lease.projectId,
    path,
    kept: keptPath ?? temp,
  });
  return { saved: false, keptPath };
}

/**
 * Add the folder entries among `entries` to the project's ignore setting on the
 * Drive: the config's list, or the ignore file it names. Only folders: a file
 * hint such as a SQLite `*-wal` can hold committed data, never a reproducible cache. `added` is what was written, or null when
 * nothing was: the setting cannot be edited (the user's own warning stands),
 * every entry is already covered, or the file changed meanwhile. Never throws.
 */
export async function addDriveIgnoreEntries(
  lease: ProjectDriveLease,
  entries: readonly string[],
): Promise<DriveIgnoreEdit> {
  const folders = folderIgnoreHints(entries);
  if (folders.length === 0) return NO_EDIT;
  try {
    const config = await lease.readFile(DEV_SERVER_CONFIG_FILE, { maxBytes: MAX_RUNTIME_CONFIG_BYTES });
    const edit = addIgnoreEntriesToConfig(config === null ? null : utf8.decode(config), folders);
    if (edit === null) return NO_EDIT;
    if (edit.kind === "config") {
      const { saved, keptPath } = await saveIfUnchanged(lease, DEV_SERVER_CONFIG_FILE, config, edit.text);
      return { added: saved ? { file: DEV_SERVER_CONFIG_FILE, entries: edit.added } : null, keptPath };
    }
    const file = await lease.readFile(edit.path, { maxBytes: MAX_WORKSPACE_IGNORE_FILE_BYTES });
    // A missing ignore file is the user's to fix: its warning says so.
    const fileEdit = file === null ? null : addIgnoreEntriesToFile(utf8.decode(file), folders);
    if (fileEdit === null) return NO_EDIT;
    const { saved, keptPath } = await saveIfUnchanged(lease, edit.path, file, fileEdit.text);
    return { added: saved ? { file: edit.path, entries: fileEdit.added } : null, keptPath };
  } catch (error) {
    log.warn("ignore entries not added to the project config", {
      project_id: lease.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NO_EDIT;
  }
}
