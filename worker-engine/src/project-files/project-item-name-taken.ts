/**
 * One live name per folder: `idx_project_files_unique_name` and
 * `idx_project_folders_unique_name` (056-projects-files.sql) each hold
 * (project, parent folder, lower(name)) unique among live rows. A write that
 * lands on a taken name fails with Postgres 23505, and that raw text
 * ("duplicate key value violates unique constraint ...") tells the agent or
 * person nothing they can act on. This module turns it into one plain answer:
 * which name is taken, in which folder, and what to do.
 */

import type { PgPool } from "@/db/pool.ts";
import { WorkerError } from "@/shared/errors.ts";
import { resolveProjectFolderPath } from "./project-file-path.ts";

export type ProjectItemNameKind = "file" | "folder";

/** The two name indexes and the item each one holds. Any other constraint is not a name clash. */
const NAME_INDEX_KIND: Readonly<Record<string, ProjectItemNameKind>> = Object.freeze({
  idx_project_files_unique_name: "file",
  idx_project_folders_unique_name: "folder",
});

const NAME_TABLE: Readonly<Record<ProjectItemNameKind, string>> = Object.freeze({
  file: "project_files",
  folder: "project_folders",
});

export interface ProjectItemNameTarget {
  projectId: string;
  kind: ProjectItemNameKind;
  /** The name being written. */
  name: string;
  /** The folder the name is written into; null is the project root. */
  parentFolderId: string | null;
  /** The item being renamed or moved, absent for a new one: its own row never holds the name against it. */
  itemId?: string;
}

/** The item kind whose name index `error` violated, or null for any other error. */
export function projectItemNameTakenKind(error: unknown): ProjectItemNameKind | null {
  if (!error || typeof error !== "object") return null;
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  if (code !== "23505" || typeof constraint !== "string" || !Object.hasOwn(NAME_INDEX_KIND, constraint)) return null;
  return NAME_INDEX_KIND[constraint] ?? null;
}

export class ProjectItemNameTakenError extends WorkerError {
  constructor(message: string) {
    super(message, "PROJECT_ITEM_NAME_TAKEN", 409);
    this.name = "ProjectItemNameTakenError";
  }
}

/**
 * The live item already holding `target.name` in its folder, matched the way
 * the index matches (any case), or null when the name is free.
 */
async function findNameHolder(pool: Pick<PgPool, "query">, target: ProjectItemNameTarget): Promise<string | null> {
  const holder = await pool.query<{ name: string }>(
    `SELECT name FROM ${NAME_TABLE[target.kind]}
      WHERE project_id = $1 AND parent_folder_id IS NOT DISTINCT FROM $2
        AND lower(name) = lower($3) AND deleted_at IS NULL
        AND id IS DISTINCT FROM $4::uuid
      LIMIT 1`,
    [target.projectId, target.parentFolderId, target.name, target.itemId ?? null],
  );
  return holder.rows[0]?.name ?? null;
}

/** The plain answer for a taken name: the holder's own spelling, the folder, and the way out. */
async function describeProjectItemNameTaken(
  pool: Pick<PgPool, "query">,
  target: ProjectItemNameTarget,
): Promise<string> {
  const takenName = (await findNameHolder(pool, target)) ?? target.name;
  const folderPath =
    target.parentFolderId === null
      ? null
      : await resolveProjectFolderPath(pool, target.projectId, target.parentFolderId);
  const where = folderPath === null ? "the project root" : `the folder "${folderPath}"`;
  return `A ${target.kind} named "${takenName}" already exists in ${where} (names are compared ignoring case). Choose another name, or rename or move the existing ${target.kind} first.`;
}

/** Refuses up front, before any side effect outside the database, when the name is already taken. */
export async function requireProjectItemNameFree(
  pool: Pick<PgPool, "query">,
  target: ProjectItemNameTarget,
): Promise<void> {
  if ((await findNameHolder(pool, target)) === null) return;
  throw new ProjectItemNameTakenError(await describeProjectItemNameTaken(pool, target));
}

/**
 * Runs one write of `target.name` into its folder. A clash on that item's name
 * index becomes {@link ProjectItemNameTakenError}; every other error passes
 * through unchanged.
 */
export async function writeProjectItemName<T>(
  pool: Pick<PgPool, "query">,
  target: ProjectItemNameTarget,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (projectItemNameTakenKind(error) !== target.kind) throw error;
    throw new ProjectItemNameTakenError(await describeProjectItemNameTaken(pool, target));
  }
}
