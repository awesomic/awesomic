import type { PgPool } from "@/db/pool.ts";
import { PROJECT_VM_DRIVE_MAX_SIZE_BYTES } from "@/sandbox/project-vm-drive.ts";
import type { IgnoredUsageEntry, ProjectVmIgnoredUsage } from "@/sandbox/project-vm-ignored-usage.ts";

/** Top-level folders listed by name besides the root; the rest are summed into `other`. */
const STORAGE_USAGE_FOLDER_LIMIT = 8;
/** Biggest live files listed so a user can open them from settings. */
const STORAGE_USAGE_LARGEST_FILE_LIMIT = 5;

export interface StorageUsageGroup {
  bytes: number;
  file_count: number;
}

export interface ProjectStorageUsage {
  /** Bytes of every live file's current content. */
  total_bytes: number;
  file_count: number;
  /** Earlier saved versions of live files, kept for version history. */
  version_history_bytes: number;
  version_count: number;
  by_kind: Array<StorageUsageGroup & { kind: string }>;
  /** Largest top-level folders first, plus the project root (`folder_id: null`) when it holds files. */
  by_folder: Array<StorageUsageGroup & { folder_id: string | null; name: string | null }>;
  other: StorageUsageGroup;
  /** Biggest live files first, at most five. */
  largest_files: Array<{ id: string; name: string; parent_folder_id: string | null; size_bytes: number }>;
  /**
   * The project computer's disk, as last read by `df` in the project VM. It
   * holds everything agents wrote, including paths the project's ignore list
   * keeps out of Files, so it can be far bigger than `total_bytes`. Null until
   * the VM has reported once.
   */
  disk: {
    used_bytes: number;
    /** The Drive's reported size, else 1 TiB once switched to it; null while unknown. */
    capacity_bytes: number | null;
    measured_at: string;
    /**
     * Disk held by each `somic.runtime.json` ignore entry, largest first, only
     * entries above zero. Null until the background walk has run once.
     */
    ignored: { measured_at: string; entries: IgnoredUsageEntry[] } | null;
  } | null;
}

interface GroupRow {
  grouping: "kind" | "folder" | "root" | "orphan";
  key: string | null;
  name: string | null;
  bytes: string;
  file_count: number;
}

/**
 * How much storage a project's live files use, by file kind and by top-level
 * folder. Folder chains are walked down from the roots, so a folder at any
 * depth counts toward the top-level folder that holds it. Files at the project
 * root are always listed; a live file under a deleted folder chain belongs to
 * no top-level folder and is summed into `other`.
 *
 * The queries run one after the other so a settings view holds a single
 * pooled client.
 */
export async function loadProjectStorageUsage(pool: PgPool, projectId: string): Promise<ProjectStorageUsage> {
  const groups = await pool.query<GroupRow>(
    `WITH RECURSIVE top_folder AS (
         SELECT id, id AS top_id, name AS top_name
           FROM project_folders
          WHERE project_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL
         UNION ALL
         SELECT child.id, parent.top_id, parent.top_name
           FROM project_folders child
           JOIN top_folder parent ON child.parent_folder_id = parent.id
          WHERE child.project_id = $1 AND child.deleted_at IS NULL
       ),
       live AS (
         SELECT pf.kind, COALESCE(pf.size_bytes, 0) AS bytes, tf.top_id, tf.top_name,
                CASE WHEN pf.parent_folder_id IS NULL THEN 'root'
                     WHEN tf.top_id IS NULL THEN 'orphan'
                     ELSE 'folder' END AS placement
           FROM project_files pf
           LEFT JOIN top_folder tf ON tf.id = pf.parent_folder_id
          WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
       )
       SELECT 'kind' AS grouping, kind AS key, NULL::text AS name, SUM(bytes)::text AS bytes, COUNT(*)::int AS file_count
         FROM live GROUP BY kind
       UNION ALL
       SELECT placement, top_id::text, top_name, SUM(bytes)::text, COUNT(*)::int
         FROM live GROUP BY placement, top_id, top_name`,
    [projectId],
  );
  const versions = await pool.query<{ bytes: string; version_count: number }>(
    `SELECT COALESCE(SUM(v.size_bytes), 0)::text AS bytes, COUNT(v.id)::int AS version_count
         FROM project_file_versions v
         JOIN project_files pf ON pf.id = v.file_id
        WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
          AND v.id IS DISTINCT FROM pf.current_version_id`,
    [projectId],
  );

  const largest = await pool.query<{ id: string; name: string; parent_folder_id: string | null; size_bytes: string }>(
    // Ordered by the bigint column, not the text alias of the same name.
    `SELECT pf.id, pf.name, pf.parent_folder_id, pf.size_bytes::text AS size_bytes
         FROM project_files pf
        WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active' AND pf.size_bytes > 0
        ORDER BY pf.size_bytes DESC, pf.id
        LIMIT $2`,
    [projectId, STORAGE_USAGE_LARGEST_FILE_LIMIT],
  );
  const drive = await pool.query<DriveRow>(
    `SELECT drive_used_bytes::text AS used_bytes, drive_used_sampled_at AS measured_at,
            legacy_drive_copied_at IS NOT NULL AS switched, drive_size_bytes::text AS size_bytes,
            drive_ignored_usage AS ignored, drive_ignored_measured_at AS ignored_measured_at
         FROM project_drive_state
        WHERE project_id = $1 AND drive_used_bytes IS NOT NULL AND drive_used_sampled_at IS NOT NULL`,
    [projectId],
  );

  const byKind: ProjectStorageUsage["by_kind"] = [];
  const folders: ProjectStorageUsage["by_folder"] = [];
  let root: ProjectStorageUsage["by_folder"][number] | null = null;
  let orphaned: StorageUsageGroup = { bytes: 0, file_count: 0 };
  for (const row of groups.rows) {
    const group = { bytes: Number(row.bytes), file_count: row.file_count };
    if (row.grouping === "kind" && row.key) byKind.push({ kind: row.key, ...group });
    else if (row.grouping === "folder") folders.push({ folder_id: row.key, name: row.name, ...group });
    else if (row.grouping === "root") root = { folder_id: null, name: null, ...group };
    else if (row.grouping === "orphan") orphaned = group;
  }
  const largestFirst = (a: StorageUsageGroup, b: StorageUsageGroup) => b.bytes - a.bytes || b.file_count - a.file_count;
  byKind.sort(largestFirst);
  folders.sort(largestFirst);

  const listed = folders.slice(0, STORAGE_USAGE_FOLDER_LIMIT);
  if (root) listed.push(root);
  listed.sort(largestFirst);
  const other = folders
    .slice(STORAGE_USAGE_FOLDER_LIMIT)
    .reduce(
      (sum, folder) => ({ bytes: sum.bytes + folder.bytes, file_count: sum.file_count + folder.file_count }),
      orphaned,
    );
  return {
    total_bytes: byKind.reduce((sum, group) => sum + group.bytes, 0),
    file_count: byKind.reduce((sum, group) => sum + group.file_count, 0),
    version_history_bytes: Number(versions.rows[0]?.bytes ?? 0),
    version_count: versions.rows[0]?.version_count ?? 0,
    by_kind: byKind,
    by_folder: listed,
    other,
    largest_files: largest.rows.map((row) => ({ ...row, size_bytes: Number(row.size_bytes) })),
    disk: diskUsage(drive.rows[0]),
  };
}

interface DriveRow {
  used_bytes: string;
  measured_at: Date;
  switched: boolean;
  size_bytes: string | null;
  ignored: unknown;
  ignored_measured_at: Date | null;
}

function diskUsage(row: DriveRow | undefined): ProjectStorageUsage["disk"] {
  if (!row) return null;
  return {
    used_bytes: Number(row.used_bytes),
    // The Drive's own reported size first. Before one is stored, only a switched
    // project is known to be on its 1 TiB Drive; any other may still sample its 32 GiB one.
    capacity_bytes:
      row.size_bytes !== null ? Number(row.size_bytes) : row.switched ? PROJECT_VM_DRIVE_MAX_SIZE_BYTES : null,
    measured_at: row.measured_at.toISOString(),
    ignored: ignoredUsage(row.ignored, row.ignored_measured_at),
  };
}

/** The stored JSONB, re-checked at the read: a malformed row reads as not measured. */
function ignoredUsage(value: unknown, measuredAt: Date | null): NonNullable<ProjectStorageUsage["disk"]>["ignored"] {
  if (!measuredAt || !Array.isArray(value)) return null;
  const entries: IgnoredUsageEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { entry, bytes } = item as Record<string, unknown>;
    if (typeof entry !== "string" || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
      return null;
    }
    if (bytes > 0) entries.push({ entry, bytes });
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return { measured_at: measuredAt.toISOString(), entries };
}

/** Keeps the newest per-ignore-entry reading; an older one than the stored one is dropped. */
export async function recordProjectIgnoredUsage(
  pool: Pick<PgPool, "query">,
  projectId: string,
  usage: ProjectVmIgnoredUsage,
): Promise<void> {
  await pool.query(
    `INSERT INTO project_drive_state (project_id, drive_ignored_usage, drive_ignored_measured_at)
     VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (project_id) DO UPDATE
       SET drive_ignored_usage = EXCLUDED.drive_ignored_usage,
           drive_ignored_measured_at = EXCLUDED.drive_ignored_measured_at
     WHERE project_drive_state.drive_ignored_measured_at IS NULL
        OR project_drive_state.drive_ignored_measured_at < EXCLUDED.drive_ignored_measured_at`,
    [projectId, JSON.stringify(usage.entries), new Date(usage.measuredAtMs)],
  );
}

/**
 * Claims this hour's per-ignore-entry walk for a project, atomically across
 * every worker process: true for exactly one caller while neither a stored
 * reading nor another claim is newer than `minIntervalMs`. The row lock taken
 * by the upsert serializes concurrent claimers, so two workers attached to the
 * same project VM never both start the root walk.
 */
export async function claimProjectIgnoredUsageWalk(
  pool: Pick<PgPool, "query">,
  projectId: string,
  claimedAt: Date,
  minIntervalMs: number,
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO project_drive_state (project_id, drive_ignored_claimed_at)
     VALUES ($1, $2)
     ON CONFLICT (project_id) DO UPDATE
       SET drive_ignored_claimed_at = EXCLUDED.drive_ignored_claimed_at
     WHERE (project_drive_state.drive_ignored_claimed_at IS NULL
            OR project_drive_state.drive_ignored_claimed_at <= $3)
       AND (project_drive_state.drive_ignored_measured_at IS NULL
            OR project_drive_state.drive_ignored_measured_at <= $3)
     RETURNING project_id`,
    [projectId, claimedAt, new Date(claimedAt.getTime() - minIntervalMs)],
  );
  return (result.rowCount ?? 0) > 0;
}
