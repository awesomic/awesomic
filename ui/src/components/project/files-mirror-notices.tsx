import type { ReactElement } from "react";
import type { ProjectFile } from "@/api/files";
import { Alert, AlertDescription } from "@/components/ui";

/**
 * The worker's per-file Files-mirror copy. Mirrors `FILES_MIRROR_STALE_MESSAGE`
 * and `FILES_MIRROR_NOT_ON_DRIVE_MESSAGE` in
 * `worker-engine/src/queue/turn-workspace-export.ts` (parity-tested).
 */
/**
 * The Files-page banner while `files_mirror_incomplete` is set. Its causes
 * differ (a capped scan, a failed refresh, a listing that could not run), so it
 * names none; the chat note at the turn end says why and what to change.
 */
export const FILES_BEHIND_MESSAGE =
  "Files may be behind the project computer: the last update couldn't copy or list everything, so nothing was removed from Files. It catches up on its own; until then, the newest version of a file may be only on the project computer.";
export const FILES_MIRROR_STALE_MESSAGE =
  "A newer version of this file is on the project computer. It's too large to copy into Files.";
export const FILES_MIRROR_NOT_ON_DRIVE_MESSAGE =
  "This file couldn't be copied to the project computer, so the agent can't see it. It's kept here in Files.";
/** camelCase of the worker's `MIRROR_STALE_METADATA_KEY` after the API boundary converts metadata keys. */
export const MIRROR_STALE_METADATA_KEY = "mirrorStale";
/** camelCase of the worker's `MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY`. */
export const MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY = "mirrorNotOnDriveVersion";

export function isProjectFileMirrorStale(file: Pick<ProjectFile, "metadata">): boolean {
  return file.metadata?.[MIRROR_STALE_METADATA_KEY] === true;
}

/** The project computer never got this version: the Drive bootstrap could not copy it. */
export function isProjectFileNotOnDrive(file: Pick<ProjectFile, "metadata" | "currentVersionId">): boolean {
  return (
    file.currentVersionId !== null &&
    file.metadata?.[MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY] === file.currentVersionId
  );
}

/** The per-file Files-mirror note, or null when the file has none. */
export function projectFileMirrorNote(file: Pick<ProjectFile, "metadata" | "currentVersionId">): string | null {
  if (isProjectFileMirrorStale(file)) return FILES_MIRROR_STALE_MESSAGE;
  if (isProjectFileNotOnDrive(file)) return FILES_MIRROR_NOT_ON_DRIVE_MESSAGE;
  return null;
}

/** In the file preview: the Drive holds a newer copy than Files could take, or never got this one. */
export function StaleMirrorFileAlert({
  file,
}: {
  file: Pick<ProjectFile, "metadata" | "currentVersionId">;
}): ReactElement | null {
  const note = projectFileMirrorNote(file);
  if (!note) return null;
  return (
    <Alert variant="accent" data-testid="files-mirror-stale">
      <AlertDescription>{note}</AlertDescription>
    </Alert>
  );
}

/** On the project's Files page: Files may not hold everything the project computer has. */
export function IncompleteFilesMirrorBanner({ incomplete }: { incomplete: boolean }): ReactElement | null {
  if (!incomplete) return null;
  return (
    <Alert variant="accent" data-testid="files-mirror-incomplete">
      <AlertDescription>{FILES_BEHIND_MESSAGE}</AlertDescription>
    </Alert>
  );
}
