/**
 * `somic.runtime.json` on the project Drive (L3 item 3).
 *
 * On a project VM the Drive is the single source of truth, so its config is the
 * one ignore source for the Files mirror. What the mirror skips is the
 * project's own choice: no config or no `ignore` skips nothing, an explicit list
 * applies exactly as written. Studio writes into it in one case only: a capped
 * turn-end listing adds the generated folders it met (`drive-ignore-add.ts`). A config that cannot be
 * applied (invalid JSON, a missing ignore file) skips nothing either and says
 * why in `warnings`, so the user can fix it. Only Studio's own names are
 * structural and never reach Files: its temp files and the Drive filesystem's
 * `lost+found/`.
 */

import {
  compileWorkspaceIgnoreEntries,
  loadWorkspaceIgnoreRules,
  type WorkspaceIgnoreFileReader,
  type WorkspaceIgnoreRules,
} from "@/agent/workspace-ignore-rules.ts";
import { STREAM_TEMP_NAME_PATTERN, WRITE_TEMP_NAME_PATTERN } from "@/project-files/drive-stored-file-fetch.ts";
import type { ProjectDriveLease } from "./project-drive-access.ts";

/**
 * Never Files rows, whatever the config says: a stored file streaming in (a
 * dead worker can leave one behind), a Drive write before its atomic rename,
 * and the filesystem's own `lost+found/`. None of them is user data.
 */
const DRIVE_STRUCTURAL_IGNORE = Object.freeze(["lost+found/", STREAM_TEMP_NAME_PATTERN, WRITE_TEMP_NAME_PATTERN]);

/** Reads project files from the Drive for the ignore loader; a refused or failed read is unreadable. */
export function driveIgnoreFileReader(lease: Pick<ProjectDriveLease, "readFile">): WorkspaceIgnoreFileReader {
  return async (relPath, maxBytes) => {
    try {
      const bytes = await lease.readFile(relPath, { maxBytes });
      return bytes === null ? { kind: "absent" } : { kind: "data", bytes };
    } catch {
      return { kind: "unreadable" };
    }
  };
}

export interface DriveIgnoreRules {
  rules: WorkspaceIgnoreRules;
  /** False when the project's own setting could not be applied; callers then delete nothing. */
  usable: boolean;
  /** Why an entry, or the whole setting, was not applied: shown to the user. */
  warnings: string[];
}

/** The project's ignore rules exactly as the Drive config states them, plus Studio's structural names. */
export async function loadDriveIgnoreRules(lease: Pick<ProjectDriveLease, "readFile">): Promise<DriveIgnoreRules> {
  const loaded = await loadWorkspaceIgnoreRules(driveIgnoreFileReader(lease));
  const structural = compileWorkspaceIgnoreEntries([...DRIVE_STRUCTURAL_IGNORE], []).rules;
  return { rules: [...loaded.rules, ...structural], usable: loaded.usable, warnings: loaded.warnings };
}
