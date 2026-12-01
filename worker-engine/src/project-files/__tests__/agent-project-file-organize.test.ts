import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  commitProjectFileDeleteForAgent,
  commitProjectFileRestoreForAgent,
  createProjectFolderForAgent,
  deleteProjectFolderForAgent,
  listDeletedProjectFilesForAgent,
  listDeletedProjectFilesPageForAgent,
  listProjectTreeForAgent,
  moveProjectFilesForAgent,
  moveProjectFolderForAgent,
  prepareProjectFileDeleteForAgent,
  prepareProjectFileRestoreForAgent,
  renameProjectItemForAgent,
  requireDurableOnlyProjectFileMutation,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import { PROJECT_FILE_TOMBSTONE_RETENTION_DAYS } from "../project-file-tombstone.ts";

const PROJECT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWNER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const FILE_A = "11111111-1111-4111-8111-111111111111";
const FILE_B = "22222222-2222-4222-8222-222222222222";
const FOLDER_A = "33333333-3333-4333-8333-333333333333";
const FOLDER_B = "44444444-4444-4444-8444-444444444444";
const FOLDER_C = "55555555-5555-4555-8555-555555555555";
const WORKSPACE_ORIGIN_METADATA = {
  source_kind: "agent_write",
  task_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  source_path: "docs/approved.txt",
};

const DAY_MS = 86_400_000;
const RETENTION_MS = PROJECT_FILE_TOMBSTONE_RETENTION_DAYS * DAY_MS;

/**
 * Tombstone fixtures are derived from the clock at the moment of the assertion,
 * never written as an absolute instant.
 *
 * `isExpiredTombstone` compares `deleted_at` against `Date.now() - RETENTION_MS`,
 * so an absolute literal only satisfies "still restorable" until the retention
 * window slides past it, and then the suite turns red with no code change. That
 * is exactly how a `2026-08-01T12:00:00.000Z` fixture broke every worker PR at
 * 2026-08-31T12:00Z. Stating the fixture as an offset makes the property the
 * test actually depends on explicit, and independent of the day it is run.
 */
const deletedWithinRetentionWindow = (): string => new Date(Date.now() - DAY_MS).toISOString();
const deletedBeyondRetentionWindow = (): string => new Date(Date.now() - RETENTION_MS - DAY_MS).toISOString();

interface FolderRecord {
  id: string;
  parent_folder_id: string | null;
  name: string;
  deleted_at: string | null;
}
interface FileRecord {
  id: string;
  parent_folder_id: string | null;
  name: string;
  kind: string;
  deleted_at: string | null;
  size_bytes?: number | null;
  checksum_sha256?: string | null;
  version_number?: number | null;
  updated_at?: string;
  storage_path?: string | null;
  mime_type?: string | null;
  metadata?: unknown;
  purge_started_at?: string | null;
  upload_status?: string;
}
interface FakeState {
  createdBy: string;
  collaboratorRole: "editor" | "viewer" | null;
  folders: FolderRecord[];
  files: FileRecord[];
  canvasDeletes: string[];
  activity: { action: string; entityKind: string; entityId: string | null; summary: string }[];
  restoreUniqueNameRace?: boolean;
  /** Counts recursive folder-path walks so a test can pin query amplification. */
  folderPathQueries?: number;
  sourcePathStamps?: Record<string, string>;
}

function liveSubtreeFolderIds(state: FakeState, rootId: string): Set<string> {
  const ids = new Set<string>();
  const root = state.folders.find((f) => f.id === rootId && !f.deleted_at);
  if (!root) return ids;
  ids.add(rootId);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of state.folders) {
      if (folder.deleted_at || ids.has(folder.id)) continue;
      if (folder.parent_folder_id && ids.has(folder.parent_folder_id)) {
        ids.add(folder.id);
        grew = true;
      }
    }
  }
  return ids;
}

/** The live subtree as the folder fingerprint queries return it: folders, then the live files in them. */
function liveSubtreeRows(state: FakeState, rootId: string) {
  const subtree = liveSubtreeFolderIds(state, rootId);
  const folders = state.folders.filter((f) => subtree.has(f.id));
  const files = state.files.filter((f) => f.parent_folder_id && subtree.has(f.parent_folder_id) && !f.deleted_at);
  const rows = [
    ...folders.map((f) => ({
      kind: "folder",
      id: f.id,
      parent_folder_id: f.parent_folder_id,
      name: f.name,
      size_bytes: null,
      checksum_sha256: null,
      version_number: null,
    })),
    ...files.map((f) => ({
      kind: "file",
      id: f.id,
      parent_folder_id: f.parent_folder_id,
      name: f.name,
      size_bytes: f.size_bytes ?? null,
      checksum_sha256: f.checksum_sha256 ?? null,
      version_number: f.version_number ?? null,
    })),
  ];
  return { folders, files, rows };
}

/** The folder's fingerprint exactly as the agent reads it from list_project_tree. */
async function listedFingerprint(pool: PgPool, folderId: string): Promise<string> {
  const folder = (await listProjectTreeForAgent(pool, scope())).folders.find((f) => f.id === folderId);
  if (!folder) throw new Error(`folder ${folderId} not listed`);
  return folder.fingerprint;
}

function liveFolderPath(state: FakeState, folderId: string): string | null {
  const segments: string[] = [];
  let current: string | null = folderId;
  for (let depth = 0; current && depth < 64; depth += 1) {
    const folder = state.folders.find((f) => f.id === current && !f.deleted_at);
    if (!folder) return null;
    segments.unshift(folder.name);
    current = folder.parent_folder_id;
  }
  return segments.join("/");
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function makePool(state: FakeState): PgPool {
  let seq = 0;
  const query = async (sql: string, params: unknown[] = []) => {
    const q = normalize(sql);

    if (q.includes("FROM projects") && q.includes("status = 'active'") && q.includes("team_id, status")) {
      return {
        rows: [
          {
            team_id: TEAM_ID,
            status: "active",
            visibility: "private",
            default_access: "view",
            created_by: state.createdBy,
          },
        ],
      };
    }
    if (q.includes("FROM project_collaborators")) {
      return { rows: state.collaboratorRole ? [{ role: state.collaboratorRole }] : [] };
    }
    if (q.includes("FROM tasks") && q.includes("created_by = $2")) {
      return { rows: [{ exists: false }] };
    }

    // Recursive project_folders path walk used by project-file-path.ts. Counted
    // by the amplification test below, so it must be a real handler and not the
    // catch-all empty fallback.
    if (q.includes("WITH RECURSIVE folder_paths")) {
      state.folderPathQueries = (state.folderPathQueries ?? 0) + 1;
      const wanted = new Set((params[1] as string[]) ?? []);
      const pathOf = (id: string): string | null => {
        const seen = new Set<string>();
        const parts: string[] = [];
        let cursor: string | null = id;
        while (cursor) {
          if (seen.has(cursor)) return null;
          seen.add(cursor);
          const folder = state.folders.find((f) => f.id === cursor && !f.deleted_at);
          if (!folder) return null;
          parts.unshift(folder.name);
          cursor = folder.parent_folder_id;
        }
        return parts.join("/");
      };
      const rows: { id: string; path: string }[] = [];
      for (const id of wanted) {
        const path = pathOf(id);
        if (path) rows.push({ id, path });
      }
      return { rows };
    }

    if (q.includes("FROM project_folders") && q.includes("ORDER BY sort_order")) {
      return {
        rows: state.folders
          .filter((f) => !f.deleted_at)
          .map((f) => ({ id: f.id, parent_folder_id: f.parent_folder_id, name: f.name })),
      };
    }
    if (q.includes("FROM project_files pf") && q.includes("pf.upload_status") && q.includes("ORDER BY pf.name")) {
      return {
        rows: state.files
          .filter((f) => !f.deleted_at)
          .map((f) => ({
            id: f.id,
            parent_folder_id: f.parent_folder_id,
            name: f.name,
            kind: f.kind,
            size_bytes: f.size_bytes ?? null,
            checksum_sha256: f.checksum_sha256 ?? null,
            version_number: f.version_number ?? null,
            updated_at: f.updated_at ?? "2026-08-01T00:00:00.000Z",
            upload_status: f.upload_status ?? "active",
          })),
      };
    }

    if (q.includes("FROM project_files pf") && q.includes("pf.metadata") && q.includes("pf.id = $1")) {
      const expectsDeleted = q.includes("pf.deleted_at IS NOT NULL");
      const file = state.files.find((f) => f.id === params[0] && Boolean(f.deleted_at) === expectsDeleted);
      return {
        rows: file
          ? [
              {
                id: file.id,
                parent_folder_id: file.parent_folder_id,
                name: file.name,
                size_bytes: file.size_bytes ?? null,
                checksum_sha256: file.checksum_sha256 ?? null,
                version_number: file.version_number ?? null,
                deleted_at: file.deleted_at,
                storage_path: file.storage_path ?? null,
                mime_type: file.mime_type ?? null,
                purge_started_at: file.purge_started_at ?? null,
                metadata: file.metadata ?? {},
              },
            ]
          : [],
      };
    }
    if (q.includes("FROM project_files pf") && q.includes("ORDER BY pf.deleted_at DESC")) {
      const cursorDeletedAt = params[1] as string | null;
      const cursorFileId = params[2] as string | null;
      const cursorEntry = params[3] as string | null;
      const limit = params[4] as number;
      return {
        rows: state.files
          .filter((file) => Boolean(file.deleted_at))
          .sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)) || b.id.localeCompare(a.id))
          .filter(
            (file) =>
              !cursorDeletedAt ||
              String(file.deleted_at) < cursorDeletedAt ||
              (String(file.deleted_at) === cursorDeletedAt &&
                (cursorEntry === "folder" || file.id < String(cursorFileId))),
          )
          .slice(0, limit)
          .map((file) => ({
            id: file.id,
            parent_folder_id: file.parent_folder_id,
            name: file.name,
            kind: file.kind,
            size_bytes: file.size_bytes ?? null,
            checksum_sha256: file.checksum_sha256 ?? null,
            version_number: file.version_number ?? null,
            deleted_at: file.deleted_at,
            sort_key: file.deleted_at,
            entry: "file",
            parent_deleted: false,
            active_name_collision: false,
            storage_path: file.storage_path ?? null,
            purge_started_at: file.purge_started_at ?? null,
          })),
      };
    }

    if (q.includes("revive_collision")) {
      const rows: { id: string; parent_folder_id: string | null; revive_collision: boolean }[] = [];
      let cursor: string | null = params[0] as string;
      for (let depth = 0; cursor && depth < 64; depth += 1) {
        const folder = state.folders.find((f) => f.id === cursor);
        if (!folder) break;
        const collision =
          Boolean(folder.deleted_at) &&
          state.folders.some(
            (sibling) =>
              !sibling.deleted_at &&
              sibling.id !== folder.id &&
              sibling.parent_folder_id === folder.parent_folder_id &&
              sibling.name.toLowerCase() === folder.name.toLowerCase(),
          );
        rows.push({ id: folder.id, parent_folder_id: folder.parent_folder_id, revive_collision: collision });
        cursor = folder.parent_folder_id;
      }
      return { rows };
    }
    if (q.includes("UPDATE project_folders SET deleted_at = NULL")) {
      let cursor: string | null = params[0] as string;
      for (let depth = 0; cursor && depth < 64; depth += 1) {
        const folder = state.folders.find((f) => f.id === cursor);
        if (!folder) break;
        folder.deleted_at = null;
        cursor = folder.parent_folder_id;
      }
      return { rows: [] };
    }
    if (q.startsWith("SELECT id FROM project_folders WHERE id = $1 AND project_id = $2")) {
      const folder = state.folders.find((f) => f.id === params[0] && !f.deleted_at);
      return { rows: folder ? [{ id: folder.id }] : [] };
    }

    if (q.startsWith("SELECT name, parent_folder_id::text FROM project_folders WHERE id = $1")) {
      const folder = state.folders.find((f) => f.id === params[0] && !f.deleted_at);
      return { rows: folder ? [{ name: folder.name, parent_folder_id: folder.parent_folder_id }] : [] };
    }
    if (q.includes("SELECT EXISTS (SELECT 1 FROM subtree WHERE id = $3) AS inside")) {
      return { rows: [{ inside: liveSubtreeFolderIds(state, params[0] as string).has(params[2] as string) }] };
    }
    if (q.includes("FROM project_folders") && q.includes("lower(name) = lower($3)")) {
      const collision = state.folders.find(
        (f) =>
          !f.deleted_at &&
          f.parent_folder_id === ((params[1] as string | null) ?? null) &&
          f.name.toLowerCase() === (params[2] as string).toLowerCase() &&
          f.id !== params[3],
      );
      return { rows: collision ? [{ id: collision.id }] : [] };
    }
    if (q.startsWith("UPDATE project_folders SET parent_folder_id = $1")) {
      const folder = state.folders.find((f) => f.id === params[1] && !f.deleted_at);
      if (folder) folder.parent_folder_id = (params[0] as string | null) ?? null;
      return { rows: [] };
    }
    if (q.includes("SELECT pf.id::text, pf.name, pf.parent_folder_id::text") && q.includes("WITH RECURSIVE subtree")) {
      const subtree = liveSubtreeFolderIds(state, params[0] as string);
      return {
        rows: state.files
          .filter((f) => !f.deleted_at && f.parent_folder_id !== null && subtree.has(f.parent_folder_id))
          .map((f) => ({ id: f.id, name: f.name, parent_folder_id: f.parent_folder_id })),
      };
    }
    if (q.includes("SELECT id::text, path FROM folder_paths")) {
      const requested = params[1] as string[];
      return {
        rows: requested
          .map((id) => ({ id, path: liveFolderPath(state, id) }))
          .filter((row): row is { id: string; path: string } => row.path !== null),
      };
    }
    if (q.startsWith("UPDATE project_files SET metadata = metadata || jsonb_build_object('source_path'")) {
      const file = state.files.find((f) => f.id === params[0] && !f.deleted_at);
      if (file) {
        const current = (file.metadata ?? {}) as Record<string, unknown>;
        file.metadata = { ...current, source_path: params[1] as string };
      }
      state.sourcePathStamps = { ...state.sourcePathStamps, [params[0] as string]: params[1] as string };
      return { rows: [] };
    }
    if (
      q.startsWith("UPDATE project_files pf SET metadata = pf.metadata || jsonb_build_object('source_path', v.path)")
    ) {
      const ids = params[0] as string[];
      const paths = params[1] as string[];
      ids.forEach((id, index) => {
        state.sourcePathStamps = { ...state.sourcePathStamps, [id]: paths[index] as string };
      });
      return { rows: [] };
    }

    if (q.startsWith("INSERT INTO project_folders")) {
      seq += 1;
      const id = `f0000000-0000-4000-8000-00000000000${seq}`;
      const record: FolderRecord = {
        id,
        parent_folder_id: (params[1] as string | null) ?? null,
        name: params[2] as string,
        deleted_at: null,
      };
      state.folders.push(record);
      return { rows: [{ id, parent_folder_id: record.parent_folder_id, name: record.name }] };
    }

    if (q.includes("SELECT id::text, name, parent_folder_id::text, metadata FROM project_files")) {
      const wanted = new Set((params[0] as string[]) ?? []);
      return {
        rows: state.files
          .filter((f) => wanted.has(f.id) && !f.deleted_at)
          .map((f) => ({ id: f.id, name: f.name, parent_folder_id: f.parent_folder_id, metadata: f.metadata ?? {} })),
      };
    }
    if (q.includes("SELECT name, parent_folder_id::text, metadata FROM project_files")) {
      const file = state.files.find((f) => f.id === params[0] && !f.deleted_at);
      return {
        rows: file ? [{ name: file.name, parent_folder_id: file.parent_folder_id, metadata: file.metadata ?? {} }] : [],
      };
    }
    if (q.startsWith("UPDATE project_files SET parent_folder_id = $1")) {
      const file = state.files.find((f) => f.id === params[1] && !f.deleted_at);
      if (file) file.parent_folder_id = (params[0] as string | null) ?? null;
      return { rows: [] };
    }
    if (q.includes("UPDATE project_files SET metadata = metadata ||") && q.includes("'source_path'")) {
      const file = state.files.find((f) => f.id === params[0] && !f.deleted_at);
      if (file) {
        const current = (file.metadata ?? {}) as Record<string, unknown>;
        file.metadata = { ...current, source_path: params[1] as string };
      }
      return { rows: [] };
    }
    if (q.startsWith("DELETE FROM project_canvas_items")) {
      state.canvasDeletes.push(params[1] as string);
      return { rows: [] };
    }

    if (q.startsWith("UPDATE project_folders SET name = $1")) {
      const folder = state.folders.find((f) => f.id === params[1] && !f.deleted_at);
      if (folder) folder.name = params[0] as string;
      return { rows: folder ? [{ id: folder.id }] : [] };
    }
    if (q.startsWith("UPDATE project_files SET name = $1")) {
      const file = state.files.find((f) => f.id === params[1] && !f.deleted_at);
      if (file) file.name = params[0] as string;
      return { rows: file ? [{ id: file.id, parent_folder_id: file.parent_folder_id }] : [] };
    }

    if (q.startsWith("SELECT name FROM project_files WHERE id = $1 AND project_id = $2")) {
      const file = state.files.find((f) => f.id === params[0] && !f.deleted_at);
      return { rows: file ? [{ name: file.name }] : [] };
    }
    if (q.startsWith("UPDATE project_files SET deleted_at = NOW(),")) {
      const file = state.files.find((f) => f.id === params[0] && !f.deleted_at);
      if (file) file.deleted_at = "now";
      return { rows: file ? [{ deleted_at: "now" }] : [] };
    }
    if (q.startsWith("UPDATE project_files SET deleted_at = NULL,")) {
      if (state.restoreUniqueNameRace) {
        const error = new Error("duplicate key") as Error & { code: string; constraint: string };
        error.code = "23505";
        error.constraint = "idx_project_files_unique_name";
        throw error;
      }
      const file = state.files.find((f) => f.id === params[0] && Boolean(f.deleted_at));
      if (file) file.deleted_at = null;
      return { rows: file ? [{ id: file.id }] : [] };
    }

    if (q.startsWith("SELECT name FROM project_folders WHERE id = $1 AND project_id = $2")) {
      const folder = state.folders.find((f) => f.id === params[0] && !f.deleted_at);
      return { rows: folder ? [{ name: folder.name }] : [] };
    }
    if (
      q.includes("deleted_files AS ( UPDATE project_files") &&
      q.includes("deleted_folders AS ( UPDATE project_folders")
    ) {
      // softDeleteProjectFolderTree: params are [folderId, projectId]; returns the rows it deleted.
      const { folders, files, rows } = liveSubtreeRows(state, params[0] as string);
      for (const file of files) file.deleted_at = "now";
      for (const folder of folders) folder.deleted_at = "now";
      return { rows };
    }
    if (q.startsWith("WITH RECURSIVE subtree(id)") && q.includes("FROM project_folders f WHERE f.id IN")) {
      // The delete_folder fingerprint check before anything changes: params are [folderId, projectId].
      return { rows: liveSubtreeRows(state, params[0] as string).rows };
    }

    if (q.startsWith("INSERT INTO project_activity_events")) {
      state.activity.push({
        entityKind: params[2] as string,
        entityId: (params[3] as string | null) ?? null,
        action: params[4] as string,
        summary: params[5] as string,
      });
      return { rows: [] };
    }

    return { rows: [] };
  };
  return {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as PgPool;
}

function scope(): ProjectFileSyncScope {
  return {
    sessionId: null,
    taskId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
    actorUserId: OWNER_ID,
    actorUserRole: "user",
    actorTeamRole: "member",
  };
}

function ownerState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    createdBy: OWNER_ID,
    collaboratorRole: null,
    folders: [],
    files: [],
    canvasDeletes: [],
    activity: [],
    ...overrides,
  };
}

function viewerState(overrides: Partial<FakeState> = {}): FakeState {
  return { ...ownerState(overrides), createdBy: OTHER_ID, collaboratorRole: "viewer" };
}

describe("agent project-file organize", () => {
  test("lists folders and files for the current project", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Logos", deleted_at: null }],
      files: [{ id: FILE_A, parent_folder_id: null, name: "logo.png", kind: "image", deleted_at: null }],
    });
    const tree = await listProjectTreeForAgent(makePool(state), scope());
    expect(tree.projectId).toBe(PROJECT_ID);
    expect(tree.folders).toEqual([
      { id: FOLDER_A, parentFolderId: null, name: "Logos", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
    expect(tree.files).toEqual([
      {
        id: FILE_A,
        parentFolderId: null,
        name: "logo.png",
        kind: "image",
        sizeBytes: null,
        sha256: null,
        currentVersion: null,
        updatedAt: "2026-08-01T00:00:00.000Z",
      },
    ]);
  });

  test("a folder's fingerprint changes when anything inside it changes, and only for folders holding the change", async () => {
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Brand", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "Logos", deleted_at: null },
        { id: FOLDER_C, parent_folder_id: null, name: "Other", deleted_at: null },
      ],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_B, name: "logo.png", kind: "image", deleted_at: null }],
    });
    const pool = makePool(state);
    const fingerprints = async () =>
      Object.fromEntries((await listProjectTreeForAgent(pool, scope())).folders.map((f) => [f.id, f.fingerprint]));
    const before = await fingerprints();
    expect(await fingerprints()).toEqual(before);

    // A new version of a file two levels down: both folders above it change, the sibling does not.
    const logo = state.files[0];
    if (!logo) throw new Error("missing fixture file");
    logo.version_number = 2;
    const afterEdit = await fingerprints();
    expect(afterEdit[FOLDER_A]).not.toBe(before[FOLDER_A]);
    expect(afterEdit[FOLDER_B]).not.toBe(before[FOLDER_B]);
    expect(afterEdit[FOLDER_C]).toBe(before[FOLDER_C]);

    // An unfinished upload is not listed as a file, yet its folder's delete would take it.
    state.files.push({
      id: FILE_B,
      parent_folder_id: FOLDER_C,
      name: "draft.mov",
      kind: "video",
      deleted_at: null,
      upload_status: "pending",
    });
    const tree = await listProjectTreeForAgent(pool, scope());
    expect(tree.files.map((f) => f.id)).toEqual([FILE_A]);
    expect(Object.fromEntries(tree.folders.map((f) => [f.id, f.fingerprint]))[FOLDER_C]).not.toBe(before[FOLDER_C]);
  });

  test("creates a folder and records activity", async () => {
    const state = ownerState();
    const folder = await createProjectFolderForAgent(makePool(state), scope(), { name: "Brand Guidelines" });
    expect(folder.name).toBe("Brand Guidelines");
    expect(state.folders).toHaveLength(1);
    expect(state.activity).toMatchObject([{ entityKind: "folder", action: "created" }]);
  });

  test("sanitizes agent-supplied item names through the shared project-file name rules", async () => {
    const state = ownerState({
      files: [{ id: FILE_A, parent_folder_id: null, name: "IMG_0001.png", kind: "image", deleted_at: null }],
    });
    const pool = makePool(state);
    const folder = await createProjectFolderForAgent(pool, scope(), { name: " Bad/\u0000Name\\ " });
    await renameProjectItemForAgent(pool, scope(), { kind: "file", id: FILE_A, name: " hero/\u0000image.png " });

    expect(folder.name).toBe("BadName");
    expect(state.files.find((f) => f.id === FILE_A)?.name).toBe("heroimage.png");
  });

  test("moves files into a folder, drops the canvas pin, and skips no-ops", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Logos", deleted_at: null }],
      files: [
        { id: FILE_A, parent_folder_id: null, name: "logo.png", kind: "image", deleted_at: null },
        { id: FILE_B, parent_folder_id: FOLDER_A, name: "old.png", kind: "image", deleted_at: null },
      ],
    });
    const result = await moveProjectFilesForAgent(makePool(state), scope(), {
      fileIds: [FILE_A, FILE_B, "99999999-9999-4999-8999-999999999999"],
      destinationFolderId: FOLDER_A,
    });
    expect(result.moved).toEqual([FILE_A]);
    expect(result.skipped).toEqual([
      { fileId: FILE_B, reason: "already_in_destination" },
      { fileId: "99999999-9999-4999-8999-999999999999", reason: "not_found" },
    ]);
    expect(state.files.find((f) => f.id === FILE_A)?.parent_folder_id).toBe(FOLDER_A);
    expect(state.canvasDeletes).toContain(FILE_A);
  });

  // Pins query amplification, not output: a per-file resolve returns the same
  // paths, so an output-only assertion would pass on the N+1 version.
  test("resolves the destination folder chain once regardless of how many files move", async () => {
    const movedFileIds = Array.from({ length: 5 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${i + 1}`);
    const buildState = (ids: string[]) =>
      ownerState({
        folders: [
          { id: FOLDER_A, parent_folder_id: null, name: "Brand", deleted_at: null },
          { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "Logos", deleted_at: null },
        ],
        files: ids.map((id, i) => ({
          id,
          parent_folder_id: null,
          name: `logo-${i + 1}.png`,
          kind: "image",
          deleted_at: null,
        })),
      });

    const many = buildState(movedFileIds);
    const manyResult = await moveProjectFilesForAgent(makePool(many), scope(), {
      fileIds: movedFileIds,
      destinationFolderId: FOLDER_B,
    });
    expect(manyResult.moved).toHaveLength(5);
    // Constant, not once per file. On the pre-fix code this was 5.
    expect(many.folderPathQueries).toBe(1);

    // Same constant for a different N proves it does not scale with file count.
    const few = buildState(movedFileIds.slice(0, 2));
    const fewResult = await moveProjectFilesForAgent(makePool(few), scope(), {
      fileIds: movedFileIds.slice(0, 2),
      destinationFolderId: FOLDER_B,
    });
    expect(fewResult.moved).toHaveLength(2);
    expect(few.folderPathQueries).toBe(1);
    expect(few.folderPathQueries).toBe(many.folderPathQueries);

    // Semantics unchanged: the stamp still follows the live destination chain.
    const stamped = many.files.find((f) => f.id === movedFileIds[0]);
    expect((stamped?.metadata as { source_path?: string } | undefined)?.source_path).toBe("Brand/Logos/logo-1.png");
  });

  test("renames a file and a folder", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Untitled", deleted_at: null }],
      files: [{ id: FILE_A, parent_folder_id: null, name: "IMG_0001.png", kind: "image", deleted_at: null }],
    });
    const pool = makePool(state);
    await renameProjectItemForAgent(pool, scope(), { kind: "file", id: FILE_A, name: "hero.png" });
    await renameProjectItemForAgent(pool, scope(), { kind: "folder", id: FOLDER_A, name: "Photos" });
    expect(state.files.find((f) => f.id === FILE_A)?.name).toBe("hero.png");
    expect(state.folders.find((f) => f.id === FOLDER_A)?.name).toBe("Photos");
  });

  test("soft-deletes a file", async () => {
    const state = ownerState({
      files: [{ id: FILE_A, parent_folder_id: null, name: "junk.tmp", kind: "other", deleted_at: null }],
    });
    const pool = makePool(state);
    const fingerprint = {
      fileId: FILE_A,
      name: "junk.tmp",
      sizeBytes: null,
      sha256: null,
      currentVersion: null,
    };
    await prepareProjectFileDeleteForAgent(pool, scope(), fingerprint);
    await commitProjectFileDeleteForAgent(pool, scope(), fingerprint);
    expect(state.files.find((f) => f.id === FILE_A)?.deleted_at).toBe("now");
    expect(state.activity).toMatchObject([{ entityKind: "file", action: "deleted" }]);
  });

  test("deletes an empty folder", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Empty", deleted_at: null }],
    });
    const pool = makePool(state);
    await deleteProjectFolderForAgent(pool, scope(), {
      folderId: FOLDER_A,
      expectedFingerprint: await listedFingerprint(pool, FOLDER_A),
    });
    expect(state.folders.find((f) => f.id === FOLDER_A)?.deleted_at).toBe("now");
  });

  test("deletes a folder together with its files and subfolders in one call", async () => {
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "course-docs", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "node_modules", deleted_at: null },
        { id: FOLDER_C, parent_folder_id: null, name: "Keep", deleted_at: null },
      ],
      files: [
        { id: FILE_A, parent_folder_id: FOLDER_A, name: "README.md", kind: "file", deleted_at: null },
        { id: FILE_B, parent_folder_id: FOLDER_B, name: "index.js", kind: "file", deleted_at: null },
      ],
    });
    const pool = makePool(state);
    const result = await deleteProjectFolderForAgent(pool, scope(), {
      folderId: FOLDER_A,
      expectedFingerprint: await listedFingerprint(pool, FOLDER_A),
    });

    expect(result).toEqual({ folderId: FOLDER_A, deletedFolders: 2, deletedFiles: 2 });
    expect(state.folders.filter((f) => f.deleted_at).map((f) => f.id)).toEqual([FOLDER_A, FOLDER_B]);
    expect(state.files.every((f) => f.deleted_at === "now")).toBe(true);
    expect(state.folders.find((f) => f.id === FOLDER_C)?.deleted_at).toBeNull();
    expect(state.activity).toMatchObject([
      { entityKind: "folder", action: "deleted", summary: "Deleted folder course-docs" },
    ]);
  });

  test("a viewer cannot delete a folder with contents", async () => {
    const state = viewerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Logos", deleted_at: null }],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_A, name: "logo.png", kind: "image", deleted_at: null }],
    });
    await expect(
      deleteProjectFolderForAgent(makePool(state), scope(), {
        folderId: FOLDER_A,
        expectedFingerprint: "a".repeat(64),
      }),
    ).rejects.toThrow();
    expect(state.folders.find((f) => f.id === FOLDER_A)?.deleted_at).toBeNull();
    expect(state.files.find((f) => f.id === FILE_A)?.deleted_at).toBeNull();
  });

  test("deletes a folder whose remaining children are soft-deleted tombstones", async () => {
    // Regression: delete_file tombstones counted as children, so an emptied
    // folder could never be deleted ("folder is not empty" forever).
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Logos", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "Old", deleted_at: "now" },
      ],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_A, name: "logo.png", kind: "image", deleted_at: "now" }],
    });
    const pool = makePool(state);
    await deleteProjectFolderForAgent(pool, scope(), {
      folderId: FOLDER_A,
      expectedFingerprint: await listedFingerprint(pool, FOLDER_A),
    });
    expect(state.folders.find((f) => f.id === FOLDER_A)?.deleted_at).toBe("now");
  });

  test("restoring a file revives its tombstoned parent folder chain", async () => {
    // Regression for the review finding: deleting a folder over tombstoned
    // files must not strand them — restore brings the folder back too.
    const deletedAt = deletedWithinRetentionWindow();
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Archive", deleted_at: "now" },
        { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "Logos", deleted_at: "now" },
      ],
      files: [
        {
          id: FILE_A,
          parent_folder_id: FOLDER_B,
          name: "logo.png",
          kind: "image",
          deleted_at: deletedAt,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          storage_path: "projects/file-a/v2",
        },
      ],
    });
    const restored = await commitProjectFileRestoreForAgent(makePool(state), scope(), {
      fileId: FILE_A,
      expectedDeletedAt: deletedAt,
    });
    expect(restored.deletedAt).toBeNull();
    expect(state.files[0]?.deleted_at).toBeNull();
    expect(state.folders.find((f) => f.id === FOLDER_A)?.deleted_at).toBeNull();
    expect(state.folders.find((f) => f.id === FOLDER_B)?.deleted_at).toBeNull();
  });

  test("restore still fails closed when reviving the parent would collide with a live folder", async () => {
    const deletedAt = deletedWithinRetentionWindow();
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Logos", deleted_at: "now" },
        { id: FOLDER_B, parent_folder_id: null, name: "logos", deleted_at: null },
      ],
      files: [
        {
          id: FILE_A,
          parent_folder_id: FOLDER_A,
          name: "logo.png",
          kind: "image",
          deleted_at: deletedAt,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          storage_path: "projects/file-a/v2",
        },
      ],
    });
    await expect(
      commitProjectFileRestoreForAgent(makePool(state), scope(), { fileId: FILE_A, expectedDeletedAt: deletedAt }),
    ).rejects.toMatchObject({ reason: "parent_folder_deleted", statusCode: 409 });
    expect(state.files[0]?.deleted_at).toBe(deletedAt);
    expect(state.folders.find((f) => f.id === FOLDER_A)?.deleted_at).toBe("now");
  });

  test("renaming a folder reports canonical paths and restamps descendants", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Slides", deleted_at: null }],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_A, name: "slide-01.html", kind: "html", deleted_at: null }],
    });
    const result = await renameProjectItemForAgent(makePool(state), scope(), {
      kind: "folder",
      id: FOLDER_A,
      name: "Deck",
    });
    expect(result).toMatchObject({
      previousName: "Slides",
      movedPaths: [{ fromPath: "Slides", toPath: "Deck" }],
    });
    expect(state.sourcePathStamps?.[FILE_A]).toBe("Deck/slide-01.html");
  });

  test("renaming a file reports canonical before/after paths", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Slides", deleted_at: null }],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_A, name: "old.html", kind: "html", deleted_at: null }],
    });
    const result = await renameProjectItemForAgent(makePool(state), scope(), {
      kind: "file",
      id: FILE_A,
      name: "new.html",
    });
    expect(result).toMatchObject({
      previousName: "old.html",
      movedPaths: [{ fromPath: "Slides/old.html", toPath: "Slides/new.html" }],
    });
  });

  test("moves a folder into another folder and restamps descendant source paths", async () => {
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Slides", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: null, name: "Archive", deleted_at: null },
      ],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_A, name: "slide-01.html", kind: "html", deleted_at: null }],
    });
    const result = await moveProjectFolderForAgent(makePool(state), scope(), {
      folderId: FOLDER_A,
      destinationFolderId: FOLDER_B,
    });
    expect(result).toMatchObject({ folderId: FOLDER_A, parentFolderId: FOLDER_B, restampedFiles: 1 });
    expect(state.folders.find((f) => f.id === FOLDER_A)?.parent_folder_id).toBe(FOLDER_B);
    expect(state.sourcePathStamps?.[FILE_A]).toBe("Archive/Slides/slide-01.html");
    expect(state.canvasDeletes).toContain(FOLDER_A);
    expect(state.activity).toMatchObject([{ entityKind: "folder", action: "moved" }]);
  });

  test("moves a folder to the project root", async () => {
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Archive", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "Slides", deleted_at: null },
      ],
      files: [{ id: FILE_A, parent_folder_id: FOLDER_B, name: "slide-01.html", kind: "html", deleted_at: null }],
    });
    const result = await moveProjectFolderForAgent(makePool(state), scope(), { folderId: FOLDER_B });
    expect(result).toMatchObject({ folderId: FOLDER_B, parentFolderId: null, restampedFiles: 1 });
    expect(state.folders.find((f) => f.id === FOLDER_B)?.parent_folder_id).toBeNull();
    expect(state.sourcePathStamps?.[FILE_A]).toBe("Slides/slide-01.html");
  });

  test("refuses to move a folder into itself or its own subtree", async () => {
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Slides", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: FOLDER_A, name: "Nested", deleted_at: null },
      ],
    });
    await expect(
      moveProjectFolderForAgent(makePool(state), scope(), { folderId: FOLDER_A, destinationFolderId: FOLDER_A }),
    ).rejects.toThrow("into itself");
    await expect(
      moveProjectFolderForAgent(makePool(state), scope(), { folderId: FOLDER_A, destinationFolderId: FOLDER_B }),
    ).rejects.toThrow("its own subtree");
    expect(state.folders.find((f) => f.id === FOLDER_A)?.parent_folder_id).toBeNull();
  });

  test("refuses to move a folder onto a same-named sibling", async () => {
    const state = ownerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "slides", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: null, name: "Archive", deleted_at: null },
        { id: FOLDER_C, parent_folder_id: FOLDER_B, name: "Slides", deleted_at: null },
      ],
    });
    await expect(
      moveProjectFolderForAgent(makePool(state), scope(), { folderId: FOLDER_A, destinationFolderId: FOLDER_B }),
    ).rejects.toThrow("already exists");
  });

  test("folder move is a no-op when already in the destination", async () => {
    const state = ownerState({
      folders: [{ id: FOLDER_A, parent_folder_id: null, name: "Slides", deleted_at: null }],
    });
    const result = await moveProjectFolderForAgent(makePool(state), scope(), { folderId: FOLDER_A });
    expect(result).toMatchObject({ folderId: FOLDER_A, parentFolderId: null, restampedFiles: 0 });
    expect(state.activity).toEqual([]);
  });

  test("viewer cannot move a folder", async () => {
    const state = viewerState({
      folders: [
        { id: FOLDER_A, parent_folder_id: null, name: "Slides", deleted_at: null },
        { id: FOLDER_B, parent_folder_id: null, name: "Archive", deleted_at: null },
      ],
    });
    await expect(
      moveProjectFolderForAgent(makePool(state), scope(), { folderId: FOLDER_A, destinationFolderId: FOLDER_B }),
    ).rejects.toThrow("no edit access");
  });

  test("viewer can list but cannot mutate", async () => {
    const listState = viewerState({
      files: [{ id: FILE_A, parent_folder_id: null, name: "logo.png", kind: "image", deleted_at: null }],
    });
    const tree = await listProjectTreeForAgent(makePool(listState), scope());
    expect(tree.files).toHaveLength(1);

    await expect(createProjectFolderForAgent(makePool(viewerState()), scope(), { name: "X" })).rejects.toThrow(
      "no edit access to project",
    );
    await expect(
      moveProjectFilesForAgent(makePool(viewerState()), scope(), { fileIds: [FILE_A], destinationFolderId: null }),
    ).rejects.toThrow("no edit access to project");
    await expect(
      prepareProjectFileDeleteForAgent(makePool(viewerState()), scope(), {
        fileId: FILE_A,
        name: "logo.png",
        sizeBytes: null,
        sha256: null,
        currentVersion: null,
      }),
    ).rejects.toThrow("no edit access to project");
  });

  test("rejects deletion when the inspected fingerprint is stale", async () => {
    const state = ownerState({
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "final.png",
          kind: "image",
          deleted_at: null,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
        },
      ],
    });
    await expect(
      prepareProjectFileDeleteForAgent(makePool(state), scope(), {
        fileId: FILE_A,
        name: "draft.png",
        sizeBytes: 12,
        sha256: "a".repeat(64),
        currentVersion: 2,
      }),
    ).rejects.toThrow("changed after it was inspected");
    expect(state.files[0]?.deleted_at).toBeNull();
    expect(state.activity).toHaveLength(0);
  });

  test("fails closed for workspace-origin direct mutations but permits ordinary library rows", async () => {
    const workspaceState = ownerState({
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "approved.txt",
          kind: "file",
          deleted_at: null,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          metadata: WORKSPACE_ORIGIN_METADATA,
        },
      ],
    });
    const fingerprint = {
      fileId: FILE_A,
      name: "approved.txt",
      sizeBytes: 12,
      sha256: "a".repeat(64),
      currentVersion: 2,
    };
    const preparedWorkspace = await prepareProjectFileDeleteForAgent(makePool(workspaceState), scope(), fingerprint);

    expect(() => requireDurableOnlyProjectFileMutation(preparedWorkspace)).toThrow(
      "descriptor-bound project-files client",
    );

    const workspaceFile = workspaceState.files[0];
    if (!workspaceFile) throw new Error("missing workspace test file");
    const libraryState = ownerState({ files: [{ ...workspaceFile, metadata: {} }] });
    const preparedLibrary = await prepareProjectFileDeleteForAgent(makePool(libraryState), scope(), fingerprint);
    expect(() => requireDurableOnlyProjectFileMutation(preparedLibrary)).not.toThrow();
  });

  test("rejects delete when workspace origin attaches between prepare and locked commit", async () => {
    const state = ownerState({
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "approved.txt",
          kind: "file",
          deleted_at: null,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          metadata: {},
        },
      ],
    });
    const pool = makePool(state);
    const fingerprint = {
      fileId: FILE_A,
      name: "approved.txt",
      sizeBytes: 12,
      sha256: "a".repeat(64),
      currentVersion: 2,
    };
    const prepared = await prepareProjectFileDeleteForAgent(pool, scope(), fingerprint);
    expect(() => requireDurableOnlyProjectFileMutation(prepared)).not.toThrow();

    const file = state.files[0];
    if (!file) throw new Error("missing test file");
    file.metadata = WORKSPACE_ORIGIN_METADATA;

    await expect(commitProjectFileDeleteForAgent(pool, scope(), fingerprint)).rejects.toMatchObject({
      code: "PROJECT_FILE_WORKSPACE_CLIENT_REQUIRED",
      statusCode: 409,
    });
    expect(file.deleted_at).toBeNull();
    expect(state.activity).toHaveLength(0);
  });

  test("rejects restore when workspace origin attaches between prepare and locked commit", async () => {
    const deletedAt = deletedWithinRetentionWindow();
    const state = ownerState({
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "approved.txt",
          kind: "file",
          deleted_at: deletedAt,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          storage_path: "projects/file-a/v2",
          metadata: {},
        },
      ],
    });
    const pool = makePool(state);
    const input = { fileId: FILE_A, expectedDeletedAt: deletedAt };
    const prepared = await prepareProjectFileRestoreForAgent(pool, scope(), input);
    expect(() => requireDurableOnlyProjectFileMutation(prepared)).not.toThrow();

    const file = state.files[0];
    if (!file) throw new Error("missing test file");
    file.metadata = WORKSPACE_ORIGIN_METADATA;

    await expect(commitProjectFileRestoreForAgent(pool, scope(), input)).rejects.toMatchObject({
      code: "PROJECT_FILE_WORKSPACE_CLIENT_REQUIRED",
      statusCode: 409,
    });
    expect(file.deleted_at).toBe(deletedAt);
    expect(state.activity).toHaveLength(0);
  });

  test("maps a concurrent exact-name restore race to the typed collision", async () => {
    const deletedAt = deletedWithinRetentionWindow();
    const state = ownerState({
      restoreUniqueNameRace: true,
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "approved.txt",
          kind: "file",
          deleted_at: deletedAt,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          storage_path: "projects/file-a/v2",
        },
      ],
    });

    await expect(
      commitProjectFileRestoreForAgent(makePool(state), scope(), {
        fileId: FILE_A,
        expectedDeletedAt: deletedAt,
      }),
    ).rejects.toMatchObject({
      code: "PROJECT_FILE_MUTATION_CONFLICT",
      reason: "active_name_collision",
      statusCode: 409,
    });
    expect(state.files[0]?.deleted_at).toBe(deletedAt);
  });

  test("lists current-project tombstones with explicit restore availability", async () => {
    const state = ownerState({
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "recoverable.png",
          kind: "image",
          deleted_at: new Date(Date.now() - 86_400_000).toISOString(),
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          storage_path: "projects/file-a/v2",
        },
        {
          id: FILE_B,
          parent_folder_id: null,
          name: "missing.bin",
          kind: "file",
          deleted_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        },
      ],
    });

    const tombstones = await listDeletedProjectFilesForAgent(makePool(state), scope());

    expect(tombstones).toMatchObject([
      { fileId: FILE_A, restoreAvailable: true, restoreUnavailableReason: null },
      {
        fileId: FILE_B,
        restoreAvailable: false,
        restoreUnavailableReason: "durable_version_unavailable",
      },
    ]);
  });

  test("paginates deterministically beyond 100 tombstones without dropping rows", async () => {
    const deletedAt = new Date(Date.now() - 86_400_000).toISOString();
    const files = Array.from(
      { length: 121 },
      (_, index): FileRecord => ({
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        parent_folder_id: null,
        name: `deleted-${index}.txt`,
        kind: "file",
        deleted_at: deletedAt,
        size_bytes: 1,
        checksum_sha256: "a".repeat(64),
        version_number: 1,
        storage_path: `projects/deleted-${index}/v1`,
      }),
    );
    const pool = makePool(ownerState({ files }));

    const first = await listDeletedProjectFilesPageForAgent(pool, scope(), { limit: 100 });
    const second = await listDeletedProjectFilesPageForAgent(pool, scope(), {
      cursor: first.nextCursor ?? undefined,
      limit: 100,
    });

    expect(first.files).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
    expect(second.files).toHaveLength(21);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.files, ...second.files].map((file) => file.fileId)).size).toBe(121);
  });

  test("rejects restore after the age cutoff and while GC owns the tombstone", async () => {
    const base: FileRecord = {
      id: FILE_A,
      parent_folder_id: null,
      name: "expired.txt",
      kind: "file",
      deleted_at: deletedBeyondRetentionWindow(),
      size_bytes: 1,
      checksum_sha256: "a".repeat(64),
      version_number: 1,
      storage_path: "projects/expired/v1",
    };
    await expect(
      prepareProjectFileRestoreForAgent(makePool(ownerState({ files: [base] })), scope(), {
        fileId: FILE_A,
        expectedDeletedAt: base.deleted_at as string,
      }),
    ).rejects.toMatchObject({ reason: "expired_tombstone" });

    const claimed = {
      ...base,
      deleted_at: deletedWithinRetentionWindow(),
      purge_started_at: new Date().toISOString(),
    };
    await expect(
      prepareProjectFileRestoreForAgent(makePool(ownerState({ files: [claimed] })), scope(), {
        fileId: FILE_A,
        expectedDeletedAt: claimed.deleted_at,
      }),
    ).rejects.toMatchObject({ reason: "expired_tombstone" });
  });
});

/**
 * The retention window is the one thing in this file that is evaluated against
 * the wall clock, so it gets its own deliberate coverage on BOTH sides of the
 * cutoff. Every test here freezes the clock: a boundary assertion cannot be
 * written against a clock that advances between building the fixture and making
 * the assertion.
 */
describe("project-file tombstone retention window", () => {
  afterEach(() => setSystemTime());

  function restorable(deletedAt: string): FakeState {
    return ownerState({
      files: [
        {
          id: FILE_A,
          parent_folder_id: null,
          name: "approved.txt",
          kind: "file",
          deleted_at: deletedAt,
          size_bytes: 12,
          checksum_sha256: "a".repeat(64),
          version_number: 2,
          storage_path: "projects/file-a/v2",
        },
      ],
    });
  }

  test("keeps the product's 30-day restore window", () => {
    // Pinned so that widening retention to rescue an expiring fixture fails
    // loudly here instead of silently changing what users can restore.
    expect(PROJECT_FILE_TOMBSTONE_RETENTION_DAYS).toBe(30);
  });

  test("restores one millisecond inside the cutoff and refuses exactly on it", async () => {
    const now = new Date("2027-03-05T09:41:17.000Z");
    setSystemTime(now);

    // `isExpiredTombstone` refuses on `deletedAt <= now - RETENTION_MS`, so the
    // cutoff instant itself is already expired and the live side starts 1ms later.
    const live = new Date(now.getTime() - RETENTION_MS + 1).toISOString();
    const restored = await commitProjectFileRestoreForAgent(makePool(restorable(live)), scope(), {
      fileId: FILE_A,
      expectedDeletedAt: live,
    });
    expect(restored.deletedAt).toBeNull();

    const onCutoff = new Date(now.getTime() - RETENTION_MS).toISOString();
    await expect(
      prepareProjectFileRestoreForAgent(makePool(restorable(onCutoff)), scope(), {
        fileId: FILE_A,
        expectedDeletedAt: onCutoff,
      }),
    ).rejects.toMatchObject({ reason: "expired_tombstone", statusCode: 409 });
  });

  test("a relative fixture survives clock travel that expires an absolute one", async () => {
    // The regression this file exists to prevent. A tombstone fixture written as
    // an absolute instant states a date that merely happened to be inside the
    // window on the day it was typed; the window then slides past it and the
    // suite turns red with no code change. Travelling the clock far past any
    // plausible literal proves the offset-derived fixture is time-independent
    // and that the old style is not — this assertion fails on the pre-fix file.
    setSystemTime(new Date("2099-01-01T00:00:00.000Z"));

    const relative = deletedWithinRetentionWindow();
    const restored = await commitProjectFileRestoreForAgent(makePool(restorable(relative)), scope(), {
      fileId: FILE_A,
      expectedDeletedAt: relative,
    });
    expect(restored.deletedAt).toBeNull();

    const absolute = "2026-08-01T12:00:00.000Z";
    await expect(
      prepareProjectFileRestoreForAgent(makePool(restorable(absolute)), scope(), {
        fileId: FILE_A,
        expectedDeletedAt: absolute,
      }),
    ).rejects.toMatchObject({ reason: "expired_tombstone" });
  });
});
