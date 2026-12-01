import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { isStorageObjectNotFoundError } from "./storage-object-not-found.ts";
import { PROJECT_WORKSPACE_ROLLOUT_IN_FLIGHT_SESSION_STATUSES } from "./workspace-project-rollout-state.ts";

export const WORKSPACE_PROJECT_REPAIR_ACTIONS = [
  "normalize",
  "rename",
  "reparent",
  "restamp_metadata_source_path",
  "tombstone_missing_object",
  "create_folder",
] as const;

export type WorkspaceProjectRepairActionKind = (typeof WORKSPACE_PROJECT_REPAIR_ACTIONS)[number];

type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface WorkspaceProjectRepairManifestAction {
  action: WorkspaceProjectRepairActionKind;
  entityKind: "file" | "folder";
  entityId: string;
  expectedBeforeHash?: string;
  name?: string;
  parentFolderId?: string | null;
  sourcePath?: string | null;
}

export interface WorkspaceProjectRepairManifest {
  schemaVersion: 1;
  projectId: string;
  actions: WorkspaceProjectRepairManifestAction[];
}

export interface WorkspaceProjectFileRepairDescriptor {
  absent: boolean;
  id: string;
  projectId: string;
  entityKind: "file" | "folder";
  parentFolderId: string | null;
  kind: string;
  name: string;
  metadata: Record<string, JsonValue>;
  storageBackend: string;
  storagePath: string | null;
  uploadStatus: string;
  deleted: boolean;
  currentVersionId: string | null;
  currentVersionStoragePath: string | null;
  currentVersionSizeBytes: number | null;
  currentVersionChecksumSha256: string | null;
}

export interface WorkspaceProjectRepairPlanEntry {
  ordinal: number;
  action: WorkspaceProjectRepairActionKind;
  entityKind: "file" | "folder";
  entityId: string;
  before: WorkspaceProjectFileRepairDescriptor;
  after: WorkspaceProjectFileRepairDescriptor;
  beforeHash: string;
  afterHash: string;
  restoreCapability: "full" | "metadata_only";
}

export interface WorkspaceProjectRepairPlan {
  schemaVersion: 1;
  operationId: string;
  projectId: string;
  fingerprint: string;
  accessAuthorityHash: string;
  entries: WorkspaceProjectRepairPlanEntry[];
}

export interface WorkspaceProjectRepairReceipt {
  operationId: string;
  projectId: string;
  fingerprint: string;
  accessAuthorityBeforeHash: string;
  accessAuthorityAfterHash: string | null;
  status: "applying" | "applied" | "rolling_back" | "rolled_back" | "failed";
  entries: WorkspaceProjectRepairPlanEntry[];
}

/**
 * The journal implementation owns persistence, but receives the same transaction
 * client as the repair engine. This keeps a repair and its durable receipt atomic.
 */
export interface WorkspaceProjectRepairReceiptSink {
  find(
    client: Pick<PoolClient, "query">,
    input: { projectId: string; fingerprint: string },
  ): Promise<WorkspaceProjectRepairReceipt | null>;
  beginApply(client: Pick<PoolClient, "query">, plan: WorkspaceProjectRepairPlan): Promise<void>;
  completeApply(
    client: Pick<PoolClient, "query">,
    input: { operationId: string; accessAuthorityAfterHash: string },
  ): Promise<void>;
  beginRollback(client: Pick<PoolClient, "query">, operationId: string): Promise<void>;
  completeRollback(client: Pick<PoolClient, "query">, operationId: string): Promise<void>;
}

export class WorkspaceProjectRepairError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceProjectRepairError";
  }
}

interface FileRow {
  id: string;
  project_id: string;
  parent_folder_id: string | null;
  kind: string;
  name: string;
  metadata: unknown;
  storage_backend: string;
  storage_path: string | null;
  upload_status: string;
  deleted_at: Date | string | null;
  current_version_id: string | null;
  current_version_storage_path: string | null;
  current_version_size_bytes: number | string | null;
  current_version_checksum_sha256: string | null;
}

interface FolderRow {
  id: string;
  project_id: string;
  parent_folder_id: string | null;
  name: string;
  deleted_at?: Date | string | null;
}

const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function hashWorkspaceProjectRepairDescriptor(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function parseWorkspaceProjectRepairManifest(value: unknown): WorkspaceProjectRepairManifest {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.projectId !== "string" ||
    !UUID.test(value.projectId)
  ) {
    throw new WorkspaceProjectRepairError(
      "PROJECT_WORKSPACE_REPAIR_INVALID_MANIFEST",
      "repair manifest header is invalid",
    );
  }
  if (!Array.isArray(value.actions) || value.actions.length === 0 || value.actions.length > 20_000) {
    throw new WorkspaceProjectRepairError(
      "PROJECT_WORKSPACE_REPAIR_INVALID_MANIFEST",
      "repair manifest action count is invalid",
    );
  }
  const projectId = value.projectId;
  const actions = value.actions.map((raw): WorkspaceProjectRepairManifestAction => {
    if (!isRecord(raw) || !WORKSPACE_PROJECT_REPAIR_ACTIONS.includes(raw.action as WorkspaceProjectRepairActionKind)) {
      throw new WorkspaceProjectRepairError(
        "PROJECT_WORKSPACE_REPAIR_INVALID_MANIFEST",
        "repair manifest action is invalid",
      );
    }
    if (
      (raw.entityKind !== "file" && raw.entityKind !== "folder") ||
      typeof raw.entityId !== "string" ||
      !UUID.test(raw.entityId)
    ) {
      throw new WorkspaceProjectRepairError(
        "PROJECT_WORKSPACE_REPAIR_INVALID_MANIFEST",
        "repair manifest precondition is invalid",
      );
    }
    const action = raw.action as WorkspaceProjectRepairActionKind;
    const absentHash =
      action === "create_folder" && raw.entityKind === "folder"
        ? hashWorkspaceProjectRepairDescriptor(workspaceProjectRepairAbsentFolderDescriptor(projectId, raw.entityId))
        : null;
    if (
      action !== "create_folder" &&
      (typeof raw.expectedBeforeHash !== "string" || !SHA256.test(raw.expectedBeforeHash))
    ) {
      throw new WorkspaceProjectRepairError(
        "PROJECT_WORKSPACE_REPAIR_INVALID_MANIFEST",
        "existing-entity repair requires an exact before hash",
      );
    }
    if (
      raw.expectedBeforeHash !== undefined &&
      (typeof raw.expectedBeforeHash !== "string" || !SHA256.test(raw.expectedBeforeHash))
    )
      throw invalidManifest();
    const expectedBeforeHash = typeof raw.expectedBeforeHash === "string" ? raw.expectedBeforeHash : absentHash;
    if (!expectedBeforeHash) throw invalidManifest();
    const parsed: WorkspaceProjectRepairManifestAction = {
      action,
      entityKind: raw.entityKind,
      entityId: raw.entityId,
      expectedBeforeHash,
    };
    if (raw.name !== undefined) {
      if (typeof raw.name !== "string") throw invalidManifest();
      parsed.name = raw.name;
    }
    if (raw.parentFolderId !== undefined) {
      if (raw.parentFolderId !== null && (typeof raw.parentFolderId !== "string" || !UUID.test(raw.parentFolderId)))
        throw invalidManifest();
      parsed.parentFolderId = raw.parentFolderId as string | null;
    }
    if (raw.sourcePath !== undefined) {
      if (raw.sourcePath !== null && typeof raw.sourcePath !== "string") throw invalidManifest();
      parsed.sourcePath = raw.sourcePath as string | null;
    }
    validateActionShape(parsed);
    return parsed;
  });
  const uniqueIds = new Set(actions.map((entry) => `${entry.entityKind}:${entry.entityId}`));
  if (uniqueIds.size !== actions.length) {
    throw new WorkspaceProjectRepairError(
      "PROJECT_WORKSPACE_REPAIR_DUPLICATE_ENTITY",
      "each file may appear only once in a repair manifest",
    );
  }
  return { schemaVersion: 1, projectId, actions };
}

export async function planWorkspaceProjectRepair(
  pool: Pick<PgPool, "query">,
  rawManifest: unknown,
): Promise<WorkspaceProjectRepairPlan> {
  const manifest = parseWorkspaceProjectRepairManifest(rawManifest);
  const [fileRows, folderRows, accessAuthorityHash] = await Promise.all([
    loadFiles(
      pool,
      manifest.projectId,
      manifest.actions.filter((entry) => entry.entityKind === "file").map((entry) => entry.entityId),
      false,
    ),
    loadFolders(
      pool,
      manifest.projectId,
      manifest.actions.filter((entry) => entry.entityKind === "folder").map((entry) => entry.entityId),
      false,
    ),
    loadAccessAuthorityHash(pool, manifest.projectId),
  ]);
  const filesById = new Map(fileRows.map((row) => [row.id, row]));
  const foldersById = new Map(folderRows.map((row) => [row.id, row]));
  const entries = manifest.actions
    .map((action) =>
      buildPlanEntry(manifest.projectId, action, filesById.get(action.entityId), foldersById.get(action.entityId)),
    )
    .sort(compareEntries)
    .map((entry, ordinal) => ({ ...entry, ordinal }));
  await assertProjectedInvariants(pool, manifest.projectId, entries, false);
  const fingerprint = hashWorkspaceProjectRepairDescriptor({
    schemaVersion: 1,
    projectId: manifest.projectId,
    accessAuthorityHash,
    entries: entries.map(({ ordinal: _ordinal, ...entry }) => entry),
  });
  return {
    schemaVersion: 1,
    operationId: randomUUID(),
    projectId: manifest.projectId,
    fingerprint,
    accessAuthorityHash,
    entries,
  };
}

export async function applyWorkspaceProjectRepair(
  pool: Pick<PgPool, "connect">,
  input: {
    plan: WorkspaceProjectRepairPlan;
    fingerprint: string;
    storage: Pick<StorageDriver, "kind" | "head">;
    receipts: WorkspaceProjectRepairReceiptSink;
  },
): Promise<{ status: "applied" | "already_applied"; operationId: string; appliedCount: number }> {
  assertSuppliedFingerprint(input.plan, input.fingerprint);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockRepairProject(client, input.plan.projectId);
    await assertRepairWindow(client, input.plan.projectId);
    const existing = await input.receipts.find(client, {
      projectId: input.plan.projectId,
      fingerprint: input.fingerprint,
    });
    if (existing?.status === "applied") {
      await client.query("COMMIT");
      return { status: "already_applied", operationId: existing.operationId, appliedCount: existing.entries.length };
    }
    if (existing && existing.status !== "rolled_back")
      throw conflict(
        "PROJECT_WORKSPACE_REPAIR_OPERATION_ACTIVE",
        "repair fingerprint already has a non-terminal journal operation",
      );

    const currentRows = await loadRepairDescriptors(client, input.plan, true);
    assertExactRows(input.plan.entries, currentRows, "before");
    await assertProjectedInvariants(client, input.plan.projectId, input.plan.entries, true);
    const accessBefore = await loadAccessAuthorityHash(client, input.plan.projectId);
    if (accessBefore !== input.plan.accessAuthorityHash)
      throw conflict("PROJECT_WORKSPACE_REPAIR_ACCESS_DRIFT", "project access authority changed after planning");

    for (const entry of input.plan.entries) {
      if (entry.action === "tombstone_missing_object") await assertStorageObjectMissing(input.storage, entry.before);
    }
    await input.receipts.beginApply(client, input.plan);
    for (const entry of orderEntriesForApply(input.plan.entries))
      await applyEntry(client, input.plan.operationId, entry);

    const finalRows = await loadRepairDescriptors(client, input.plan, true);
    assertExactRows(input.plan.entries, finalRows, "after");
    const accessAfter = await loadAccessAuthorityHash(client, input.plan.projectId);
    if (accessAfter !== accessBefore)
      throw conflict("PROJECT_WORKSPACE_REPAIR_ACCESS_DRIFT", "repair changed project access authority");
    await input.receipts.completeApply(client, {
      operationId: input.plan.operationId,
      accessAuthorityAfterHash: accessAfter,
    });
    await client.query("COMMIT");
    return { status: "applied", operationId: input.plan.operationId, appliedCount: input.plan.entries.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function rollbackWorkspaceProjectRepair(
  pool: Pick<PgPool, "connect">,
  input: { projectId: string; fingerprint: string; receipts: WorkspaceProjectRepairReceiptSink },
): Promise<{ status: "rolled_back" | "already_rolled_back"; operationId: string; rolledBackCount: number }> {
  if (!UUID.test(input.projectId) || !SHA256.test(input.fingerprint)) throw invalidManifest();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockRepairProject(client, input.projectId);
    await assertRepairWindow(client, input.projectId);
    const receipt = await input.receipts.find(client, input);
    if (!receipt) throw conflict("PROJECT_WORKSPACE_REPAIR_RECEIPT_NOT_FOUND", "repair receipt was not found");
    if (receipt.status === "rolled_back") {
      await client.query("COMMIT");
      return {
        status: "already_rolled_back",
        operationId: receipt.operationId,
        rolledBackCount: receipt.entries.length,
      };
    }
    if (receipt.status !== "applied")
      throw conflict("PROJECT_WORKSPACE_REPAIR_NOT_APPLIED", "only an applied repair can roll back");
    const currentRows = await loadRepairDescriptors(
      client,
      { projectId: input.projectId, entries: receipt.entries },
      true,
    );
    assertExactRows(receipt.entries, currentRows, "after");
    const accessBeforeRollback = await loadAccessAuthorityHash(client, input.projectId);
    if (receipt.accessAuthorityAfterHash !== accessBeforeRollback)
      throw conflict("PROJECT_WORKSPACE_REPAIR_ACCESS_DRIFT", "project access authority changed after repair");
    await input.receipts.beginRollback(client, receipt.operationId);
    for (const entry of orderEntriesForApply(receipt.entries).reverse()) await restoreEntry(client, entry);
    const restoredRows = await loadRepairDescriptors(
      client,
      { projectId: input.projectId, entries: receipt.entries },
      true,
    );
    assertExactRows(receipt.entries, restoredRows, "before");
    const accessAfterRollback = await loadAccessAuthorityHash(client, input.projectId);
    if (accessAfterRollback !== receipt.accessAuthorityBeforeHash)
      throw conflict("PROJECT_WORKSPACE_REPAIR_ACCESS_DRIFT", "rollback changed project access authority");
    await input.receipts.completeRollback(client, receipt.operationId);
    await client.query("COMMIT");
    return { status: "rolled_back", operationId: receipt.operationId, rolledBackCount: receipt.entries.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function buildPlanEntry(
  projectId: string,
  action: WorkspaceProjectRepairManifestAction,
  file: FileRow | undefined,
  folder: FolderRow | undefined,
) {
  const existing =
    action.entityKind === "file" ? file && descriptorFromFileRow(file) : folder && descriptorFromFolderRow(folder);
  const before =
    action.action === "create_folder"
      ? workspaceProjectRepairAbsentFolderDescriptor(projectId, action.entityId)
      : existing;
  if (!before || before.projectId !== projectId)
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_ENTITY_NOT_FOUND",
      "manifest entity is not active in the selected project",
    );
  if (action.action === "create_folder" && existing)
    throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "create-folder entity already exists");
  if (!before.absent && before.deleted)
    throw conflict("PROJECT_WORKSPACE_REPAIR_ENTITY_DELETED", "repair manifest cannot target a deleted entity");
  const beforeHash = hashWorkspaceProjectRepairDescriptor(before);
  if (beforeHash !== action.expectedBeforeHash)
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT",
      "manifest entity precondition does not match current authority",
    );
  const metadata = { ...before.metadata };
  if (action.sourcePath !== undefined) {
    if (action.sourcePath === null) delete metadata.source_path;
    else metadata.source_path = normalizeRelativePath(action.sourcePath);
  }
  if (action.action === "tombstone_missing_object") {
    metadata.workspace_repair_tombstone = { absence_probe_count: 2, restore_capability: "metadata_only" };
  }
  const after: WorkspaceProjectFileRepairDescriptor = {
    ...before,
    absent: false,
    name:
      action.name === undefined
        ? before.name
        : action.entityKind === "file"
          ? validateFileName(action.name)
          : validateLeafName(action.name),
    parentFolderId: action.parentFolderId === undefined ? before.parentFolderId : action.parentFolderId,
    metadata,
    uploadStatus: action.action === "create_folder" ? "active" : before.uploadStatus,
    deleted: action.action === "tombstone_missing_object" ? true : before.deleted,
  };
  return {
    ordinal: 0,
    action: action.action,
    entityKind: action.entityKind,
    entityId: action.entityId,
    before,
    after,
    beforeHash,
    afterHash: hashWorkspaceProjectRepairDescriptor(after),
    restoreCapability: action.action === "tombstone_missing_object" ? ("metadata_only" as const) : ("full" as const),
  };
}

async function assertRepairWindow(client: Pick<PoolClient, "query">, projectId: string): Promise<void> {
  const project = await client.query<{ workspace_model_enabled: boolean }>(
    `SELECT workspace_model_enabled FROM projects WHERE id = $1 FOR UPDATE`,
    [projectId],
  );
  if (!project.rows[0]) throw conflict("PROJECT_WORKSPACE_REPAIR_PROJECT_NOT_FOUND", "repair project was not found");
  const rollout = await client.query<{ state: string }>(
    `SELECT state FROM project_workspace_rollout_state WHERE project_id = $1 FOR UPDATE`,
    [projectId],
  );
  if (project.rows[0].workspace_model_enabled || rollout.rows[0]?.state !== "rolled_back") {
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_WINDOW_CLOSED",
      "repair requires rolled_back authority with workspace mode disabled",
    );
  }
  const active = await client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
      WHERE t.project_id = $1 AND s.status = ANY($2::text[])`,
    [projectId, [...PROJECT_WORKSPACE_ROLLOUT_IN_FLIGHT_SESSION_STATUSES]],
  );
  if (Number(active.rows[0]?.count ?? 0) !== 0)
    throw conflict("PROJECT_WORKSPACE_REPAIR_ACTIVE_SESSIONS", "repair project still has active sessions");
}

async function lockRepairProject(client: Pick<PoolClient, "query">, projectId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `project-workspace-repair:${projectId}`,
  ]);
}

async function loadFiles(
  client: Pick<PoolClient, "query">,
  projectId: string,
  fileIds: string[],
  lock: boolean,
): Promise<FileRow[]> {
  const result = await client.query<FileRow>(
    `SELECT pf.id::text, pf.project_id::text, pf.parent_folder_id::text, pf.kind, pf.name, pf.metadata,
            pf.storage_backend, pf.storage_path, pf.upload_status, pf.deleted_at,
            pf.current_version_id::text, pfv.storage_path AS current_version_storage_path,
            pfv.size_bytes AS current_version_size_bytes,
            pfv.checksum_sha256 AS current_version_checksum_sha256
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.id = ANY($2::uuid[])
      ORDER BY pf.id${lock ? " FOR UPDATE OF pf" : ""}`,
    [projectId, fileIds],
  );
  return result.rows;
}

async function loadFolders(
  client: Pick<PoolClient, "query">,
  projectId: string,
  folderIds: string[],
  lock: boolean,
): Promise<FolderRow[]> {
  const result = await client.query<FolderRow>(
    `SELECT id::text, project_id::text, parent_folder_id::text, name, deleted_at
       FROM project_folders
      WHERE project_id = $1 AND id = ANY($2::uuid[])
      ORDER BY id${lock ? " FOR UPDATE" : ""}`,
    [projectId, folderIds],
  );
  return result.rows;
}

async function loadRepairDescriptors(
  client: Pick<PoolClient, "query">,
  input: { projectId: string; entries: WorkspaceProjectRepairPlanEntry[] },
  lock: boolean,
): Promise<WorkspaceProjectFileRepairDescriptor[]> {
  const [files, folders] = await Promise.all([
    loadFiles(
      client,
      input.projectId,
      input.entries.filter((entry) => entry.entityKind === "file").map((entry) => entry.entityId),
      lock,
    ),
    loadFolders(
      client,
      input.projectId,
      input.entries.filter((entry) => entry.entityKind === "folder").map((entry) => entry.entityId),
      lock,
    ),
  ]);
  return [...files.map(descriptorFromFileRow), ...folders.map(descriptorFromFolderRow)];
}

async function assertProjectedInvariants(
  client: Pick<PoolClient, "query">,
  projectId: string,
  entries: WorkspaceProjectRepairPlanEntry[],
  lock: boolean,
): Promise<void> {
  const files = await client.query<FileRow>(
    `SELECT pf.id::text, pf.project_id::text, pf.parent_folder_id::text, pf.kind, pf.name, pf.metadata,
              pf.storage_backend, pf.storage_path, pf.upload_status, pf.deleted_at,
              pf.current_version_id::text, pfv.storage_path AS current_version_storage_path,
              pfv.size_bytes AS current_version_size_bytes,
              pfv.checksum_sha256 AS current_version_checksum_sha256
         FROM project_files pf LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
        WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.private_chat_id IS NULL ORDER BY pf.id${lock ? " FOR UPDATE OF pf" : ""}`,
    [projectId],
  );
  const folders = await client.query<FolderRow>(
    `SELECT id::text, project_id::text, parent_folder_id::text, name
         FROM project_folders WHERE project_id = $1 AND deleted_at IS NULL ORDER BY id${lock ? " FOR UPDATE" : ""}`,
    [projectId],
  );
  const folderIds = new Set(folders.rows.map((row) => row.id));
  const projected = new Map(entries.map((entry) => [`${entry.entityKind}:${entry.entityId}`, entry.after]));
  const projectedFolders = folders.rows.map(
    (folder) => projected.get(`folder:${folder.id}`) ?? descriptorFromFolderRow(folder),
  );
  projectedFolders.push(...entries.filter((entry) => entry.action === "create_folder").map((entry) => entry.after));
  for (const entry of entries) if (entry.action === "create_folder") folderIds.add(entry.entityId);
  const occupied = new Set<string>();
  for (const descriptor of projectedFolders) {
    if (descriptor.deleted) continue;
    validateLeafName(descriptor.name);
    if (descriptor.parentFolderId === descriptor.id)
      throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "folder cannot be its own parent");
    if (descriptor.parentFolderId !== null && !folderIds.has(descriptor.parentFolderId))
      throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "repair parent folder is not active");
    const key = destinationKey(descriptor.parentFolderId, descriptor.name);
    if (occupied.has(key))
      throw conflict("PROJECT_WORKSPACE_REPAIR_CASE_COLLISION", "active folder destinations collide by case");
    occupied.add(key);
  }
  assertFolderGraphAcyclic(projectedFolders);
  const projectedFiles: WorkspaceProjectFileRepairDescriptor[] = [];
  for (const row of files.rows) {
    const descriptor = projected.get(`file:${row.id}`) ?? descriptorFromFileRow(row);
    if (descriptor.deleted) continue;
    projectedFiles.push(descriptor);
    validateFileName(descriptor.name);
    if (descriptor.parentFolderId !== null && !folderIds.has(descriptor.parentFolderId)) {
      throw conflict(
        "PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID",
        "repair destination folder is not active in the project",
      );
    }
    const key = destinationKey(descriptor.parentFolderId, descriptor.name);
    if (occupied.has(key))
      throw conflict("PROJECT_WORKSPACE_REPAIR_CASE_COLLISION", "active destinations collide by case");
    occupied.add(key);
    const sourcePath = descriptor.metadata.source_path;
    if (sourcePath !== undefined && typeof sourcePath !== "string")
      throw conflict("PROJECT_WORKSPACE_REPAIR_PATH_INVALID", "metadata source_path is not a string");
    if (typeof sourcePath === "string") normalizeRelativePath(sourcePath);
  }
  assertCanonicalPathCollisions(projectedFolders, projectedFiles);
  assertFolderPathRestamps(
    folders.rows.map(descriptorFromFolderRow),
    projectedFolders,
    files.rows.map(descriptorFromFileRow),
    projected,
  );
}

async function loadAccessAuthorityHash(client: Pick<PoolClient, "query">, projectId: string): Promise<string> {
  const project = await client.query(
    `SELECT id::text, team_id::text, created_by::text, visibility, default_access, kind, status FROM projects WHERE id = $1`,
    [projectId],
  );
  const collaborators = await client.query(
    `SELECT user_id::text, role, added_by::text FROM project_collaborators WHERE project_id = $1 ORDER BY user_id`,
    [projectId],
  );
  const tasks = await client.query(
    `SELECT id::text, team_id::text, created_by::text, project_id::text FROM tasks WHERE project_id = $1 ORDER BY id`,
    [projectId],
  );
  const memberships = await client.query(
    `SELECT m.user_id::text, m.role, m.invited_by::text
         FROM memberships m JOIN projects p ON p.team_id = m.team_id
        WHERE p.id = $1 ORDER BY m.user_id`,
    [projectId],
  );
  if (!project.rows[0]) throw conflict("PROJECT_WORKSPACE_REPAIR_PROJECT_NOT_FOUND", "repair project was not found");
  return hashWorkspaceProjectRepairDescriptor({
    project: project.rows[0],
    collaborators: [...collaborators.rows].sort(compareCanonicalValues),
    tasks: [...tasks.rows].sort(compareCanonicalValues),
    memberships: [...memberships.rows].sort(compareCanonicalValues),
  });
}

async function assertStorageObjectMissing(
  storage: Pick<StorageDriver, "kind" | "head">,
  descriptor: WorkspaceProjectFileRepairDescriptor,
): Promise<void> {
  if (descriptor.entityKind !== "file")
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_STORAGE_PATH_MISSING",
      "only a file can be tombstoned for missing storage",
    );
  if (storage.kind !== descriptor.storageBackend)
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_STORAGE_BACKEND_MISMATCH",
      "tombstone probe is not bound to the row storage backend",
    );
  if (descriptor.currentVersionId !== null && descriptor.currentVersionStoragePath === null) {
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_CURRENT_VERSION_LOCATOR_MISSING",
      "tombstone current version has no exact storage locator",
    );
  }
  const exactStorageLocator =
    descriptor.currentVersionId === null ? descriptor.storagePath : descriptor.currentVersionStoragePath;
  if (!exactStorageLocator)
    throw conflict("PROJECT_WORKSPACE_REPAIR_STORAGE_PATH_MISSING", "tombstone target has no durable storage locator");
  try {
    for (let probe = 0; probe < 2; probe += 1) {
      try {
        const head = await storage.head(exactStorageLocator);
        if (head !== null)
          throw conflict("PROJECT_WORKSPACE_REPAIR_STORAGE_OBJECT_PRESENT", "tombstone target storage object exists");
      } catch (error) {
        if (error instanceof WorkspaceProjectRepairError) throw error;
        if (!isStorageObjectNotFoundError(error)) throw error;
      }
    }
  } catch (error) {
    if (error instanceof WorkspaceProjectRepairError) throw error;
    throw error;
  }
}

async function applyEntry(
  client: Pick<PoolClient, "query">,
  _operationId: string,
  entry: WorkspaceProjectRepairPlanEntry,
): Promise<void> {
  if (entry.action === "create_folder") {
    const result = await client.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name)
       SELECT $1, $2, $3, $4
        WHERE NOT EXISTS (SELECT 1 FROM project_folders WHERE id = $1)
       RETURNING id`,
      [entry.entityId, entry.after.projectId, entry.after.parentFolderId, entry.after.name],
    );
    if (result.rowCount !== 1)
      throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "create-folder absence precondition changed");
    return;
  }
  if (entry.entityKind === "folder") {
    const result = await client.query(
      `UPDATE project_folders
          SET name = $4, parent_folder_id = $5
        WHERE id = $1 AND project_id = $2 AND name = $3
          AND parent_folder_id IS NOT DISTINCT FROM $6::uuid AND deleted_at IS NULL
        RETURNING id`,
      [
        entry.entityId,
        entry.before.projectId,
        entry.before.name,
        entry.after.name,
        entry.after.parentFolderId,
        entry.before.parentFolderId,
      ],
    );
    if (result.rowCount !== 1)
      throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "repair folder changed before update");
    return;
  }
  const metadata = { ...entry.after.metadata };
  const result = await client.query(
    `UPDATE project_files
        SET name = $4, parent_folder_id = $5, metadata = $6::jsonb,
            deleted_at = CASE WHEN $7::boolean THEN NOW() ELSE NULL END
      WHERE id = $1 AND project_id = $2
        AND name = $3
        AND parent_folder_id IS NOT DISTINCT FROM $8::uuid
        AND metadata = $9::jsonb
        AND deleted_at IS ${entry.before.deleted ? "NOT NULL" : "NULL"}
      RETURNING id`,
    [
      entry.entityId,
      entry.before.projectId,
      entry.before.name,
      entry.after.name,
      entry.after.parentFolderId,
      JSON.stringify(metadata),
      entry.after.deleted,
      entry.before.parentFolderId,
      JSON.stringify(entry.before.metadata),
    ],
  );
  if (result.rowCount !== 1)
    throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "repair row changed before update");
}

async function restoreEntry(client: Pick<PoolClient, "query">, entry: WorkspaceProjectRepairPlanEntry): Promise<void> {
  if (entry.action === "create_folder") {
    const result = await client.query(
      `DELETE FROM project_folders f
        WHERE f.id = $1 AND f.project_id = $2 AND f.name = $3
          AND f.parent_folder_id IS NOT DISTINCT FROM $4::uuid AND f.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM project_folders child WHERE child.parent_folder_id = f.id AND child.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM project_files child WHERE child.parent_folder_id = f.id AND child.deleted_at IS NULL)
        RETURNING f.id`,
      [entry.entityId, entry.after.projectId, entry.after.name, entry.after.parentFolderId],
    );
    if (result.rowCount !== 1)
      throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "operation-created folder is not exact and empty");
    return;
  }
  if (entry.entityKind === "folder") {
    const result = await client.query(
      `UPDATE project_folders
          SET name = $4, parent_folder_id = $5
        WHERE id = $1 AND project_id = $2 AND name = $3
          AND parent_folder_id IS NOT DISTINCT FROM $6::uuid AND deleted_at IS NULL
        RETURNING id`,
      [
        entry.entityId,
        entry.after.projectId,
        entry.after.name,
        entry.before.name,
        entry.before.parentFolderId,
        entry.after.parentFolderId,
      ],
    );
    if (result.rowCount !== 1)
      throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "repair folder changed before rollback");
    return;
  }
  const result = await client.query(
    `UPDATE project_files
        SET name = $4, parent_folder_id = $5, metadata = $6::jsonb, deleted_at = NULL
      WHERE id = $1 AND project_id = $2 AND name = $3
        AND parent_folder_id IS NOT DISTINCT FROM $7::uuid
        AND metadata = $8::jsonb AND deleted_at IS ${entry.after.deleted ? "NOT NULL" : "NULL"}
      RETURNING id`,
    [
      entry.entityId,
      entry.after.projectId,
      entry.after.name,
      entry.before.name,
      entry.before.parentFolderId,
      JSON.stringify(entry.before.metadata),
      entry.after.parentFolderId,
      JSON.stringify(entry.after.metadata),
    ],
  );
  if (result.rowCount !== 1)
    throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", "repair row changed before rollback");
}

function assertExactRows(
  entries: WorkspaceProjectRepairPlanEntry[],
  rows: WorkspaceProjectFileRepairDescriptor[],
  side: "before" | "after",
): void {
  const byId = new Map(rows.map((row) => [`${row.entityKind}:${row.id}`, row]));
  for (const entry of entries) {
    const actual = byId.get(`${entry.entityKind}:${entry.entityId}`);
    const expected = entry[side];
    if (!actual && expected.absent) continue;
    if (!actual) throw conflict("PROJECT_WORKSPACE_REPAIR_ENTITY_NOT_FOUND", "repair row is missing");
    if (hashWorkspaceProjectRepairDescriptor(actual) !== hashWorkspaceProjectRepairDescriptor(expected)) {
      throw conflict("PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT", `repair ${side} descriptor mismatch`);
    }
  }
}

function descriptorFromFileRow(row: FileRow): WorkspaceProjectFileRepairDescriptor {
  return {
    absent: false,
    id: row.id,
    projectId: row.project_id,
    entityKind: "file",
    parentFolderId: row.parent_folder_id,
    kind: row.kind,
    name: row.name,
    metadata: parseMetadata(row.metadata),
    storageBackend: row.storage_backend,
    storagePath: row.storage_path,
    uploadStatus: row.upload_status,
    deleted: row.deleted_at !== null,
    currentVersionId: row.current_version_id,
    currentVersionStoragePath: row.current_version_storage_path,
    currentVersionSizeBytes: row.current_version_size_bytes === null ? null : Number(row.current_version_size_bytes),
    currentVersionChecksumSha256: row.current_version_checksum_sha256,
  };
}

function descriptorFromFolderRow(row: FolderRow): WorkspaceProjectFileRepairDescriptor {
  return {
    absent: false,
    id: row.id,
    projectId: row.project_id,
    entityKind: "folder",
    parentFolderId: row.parent_folder_id,
    kind: "folder",
    name: row.name,
    metadata: {},
    storageBackend: "none",
    storagePath: null,
    uploadStatus: "active",
    deleted: row.deleted_at != null,
    currentVersionId: null,
    currentVersionStoragePath: null,
    currentVersionSizeBytes: null,
    currentVersionChecksumSha256: null,
  };
}

function parseMetadata(raw: unknown): Record<string, JsonValue> {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!isRecord(value))
    throw conflict("PROJECT_WORKSPACE_REPAIR_METADATA_INVALID", "project file metadata is not an object");
  return value as Record<string, JsonValue>;
}

function validateActionShape(action: WorkspaceProjectRepairManifestAction): void {
  if (action.action === "rename" && action.name === undefined) throw invalidManifest();
  if (action.action === "reparent" && action.parentFolderId === undefined) throw invalidManifest();
  if (action.action === "restamp_metadata_source_path" && action.sourcePath === undefined) throw invalidManifest();
  if (
    action.action === "tombstone_missing_object" &&
    (action.name !== undefined || action.parentFolderId !== undefined || action.sourcePath !== undefined)
  )
    throw invalidManifest();
  if (
    action.action === "normalize" &&
    action.name === undefined &&
    action.parentFolderId === undefined &&
    action.sourcePath === undefined
  )
    throw invalidManifest();
  if (
    action.entityKind === "folder" &&
    (action.action === "restamp_metadata_source_path" ||
      action.action === "tombstone_missing_object" ||
      action.sourcePath !== undefined)
  )
    throw invalidManifest();
  if (
    action.action === "create_folder" &&
    (action.entityKind !== "folder" ||
      action.name === undefined ||
      action.parentFolderId === undefined ||
      action.sourcePath !== undefined)
  )
    throw invalidManifest();
}

function assertSuppliedFingerprint(plan: WorkspaceProjectRepairPlan, fingerprint: string): void {
  const entries = [...plan.entries].sort(compareEntries).map((entry, ordinal) => {
    if (
      entry.ordinal !== ordinal ||
      entry.beforeHash !== hashWorkspaceProjectRepairDescriptor(entry.before) ||
      entry.afterHash !== hashWorkspaceProjectRepairDescriptor(entry.after)
    ) {
      throw conflict("PROJECT_WORKSPACE_REPAIR_FINGERPRINT_MISMATCH", "repair plan descriptor authority is invalid");
    }
    const { ordinal: _ordinal, ...canonicalEntry } = entry;
    return canonicalEntry;
  });
  const recomputed = hashWorkspaceProjectRepairDescriptor({
    schemaVersion: 1,
    projectId: plan.projectId,
    accessAuthorityHash: plan.accessAuthorityHash,
    entries,
  });
  if (!SHA256.test(fingerprint) || plan.fingerprint !== fingerprint || recomputed !== fingerprint)
    throw conflict(
      "PROJECT_WORKSPACE_REPAIR_FINGERPRINT_MISMATCH",
      "supplied repair fingerprint does not match the plan",
    );
}

function validateLeafName(name: string): string {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    containsControlCharacter(name) ||
    name !== name.trim()
  ) {
    throw conflict("PROJECT_WORKSPACE_REPAIR_PATH_INVALID", "repair destination leaf is invalid");
  }
  return name;
}

function validateFileName(name: string): string {
  const normalized = normalizeRelativePath(name);
  for (const segment of normalized.split("/")) validateLeafName(segment);
  return normalized;
}

function normalizeRelativePath(path: string): string {
  if (!path || path.startsWith("/") || path.includes("\\") || containsControlCharacter(path)) {
    throw conflict("PROJECT_WORKSPACE_REPAIR_PATH_INVALID", "repair source path is invalid");
  }
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw conflict("PROJECT_WORKSPACE_REPAIR_PATH_INVALID", "repair source path is not normalized");
  }
  return segments.join("/");
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function destinationKey(parentFolderId: string | null, name: string): string {
  return `${parentFolderId ?? "root"}\u0000${name.normalize("NFC").toLocaleLowerCase("en-US")}`;
}

function compareEntries(a: WorkspaceProjectRepairPlanEntry, b: WorkspaceProjectRepairPlanEntry): number {
  return (
    a.entityKind.localeCompare(b.entityKind) ||
    a.entityId.localeCompare(b.entityId) ||
    a.action.localeCompare(b.action) ||
    a.afterHash.localeCompare(b.afterHash)
  );
}

export function workspaceProjectRepairAbsentFolderDescriptor(
  projectId: string,
  id: string,
): WorkspaceProjectFileRepairDescriptor {
  return {
    absent: true,
    id,
    projectId,
    entityKind: "folder",
    parentFolderId: null,
    kind: "folder",
    name: "",
    metadata: {},
    storageBackend: "none",
    storagePath: null,
    uploadStatus: "absent",
    deleted: false,
    currentVersionId: null,
    currentVersionStoragePath: null,
    currentVersionSizeBytes: null,
    currentVersionChecksumSha256: null,
  };
}

function orderEntriesForApply(entries: WorkspaceProjectRepairPlanEntry[]): WorkspaceProjectRepairPlanEntry[] {
  const creates = entries.filter((entry) => entry.action === "create_folder");
  const byId = new Map(creates.map((entry) => [entry.entityId, entry]));
  const depth = (entry: WorkspaceProjectRepairPlanEntry, seen = new Set<string>()): number => {
    if (seen.has(entry.entityId))
      throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "create-folder actions contain a cycle");
    const parent = entry.after.parentFolderId && byId.get(entry.after.parentFolderId);
    if (!parent) return 0;
    seen.add(entry.entityId);
    return 1 + depth(parent, seen);
  };
  creates.sort((a, b) => depth(a) - depth(b) || a.ordinal - b.ordinal);
  return [
    ...creates,
    ...entries.filter((entry) => entry.action !== "create_folder").sort((a, b) => a.ordinal - b.ordinal),
  ];
}

function assertFolderGraphAcyclic(folders: WorkspaceProjectFileRepairDescriptor[]): void {
  const parentById = new Map(
    folders.filter((folder) => !folder.deleted).map((folder) => [folder.id, folder.parentFolderId]),
  );
  for (const id of parentById.keys()) {
    const visited = new Set<string>();
    let cursor: string | null | undefined = id;
    while (cursor !== null && cursor !== undefined) {
      if (visited.has(cursor))
        throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "repair would create a folder cycle");
      visited.add(cursor);
      cursor = parentById.get(cursor);
    }
  }
}

function assertCanonicalPathCollisions(
  folders: WorkspaceProjectFileRepairDescriptor[],
  files: WorkspaceProjectFileRepairDescriptor[],
): void {
  const foldersById = new Map(folders.filter((folder) => !folder.deleted).map((folder) => [folder.id, folder]));
  const pathByFolder = new Map<string, string>();
  const resolveFolderPath = (id: string): string => {
    const cached = pathByFolder.get(id);
    if (cached) return cached;
    const folder = foldersById.get(id);
    if (!folder) throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "folder path authority is missing");
    const path =
      folder.parentFolderId === null ? folder.name : `${resolveFolderPath(folder.parentFolderId)}/${folder.name}`;
    pathByFolder.set(id, path);
    return path;
  };
  const occupied = new Map<string, "file" | "folder">();
  const claim = (path: string, type: "file" | "folder") => {
    const key = canonicalPathKey(path);
    const prior = occupied.get(key);
    if (prior)
      throw conflict("PROJECT_WORKSPACE_REPAIR_CASE_COLLISION", `canonical ${prior}/${type} destinations collide`);
    occupied.set(key, type);
  };
  for (const folder of foldersById.values()) claim(resolveFolderPath(folder.id), "folder");
  for (const file of files) {
    const sourcePath = file.metadata.source_path;
    const path =
      file.parentFolderId !== null
        ? `${resolveFolderPath(file.parentFolderId)}/${file.name}`
        : typeof sourcePath === "string"
          ? normalizeRelativePath(sourcePath)
          : file.name;
    claim(path, "file");
  }
}

function assertFolderPathRestamps(
  beforeFolders: WorkspaceProjectFileRepairDescriptor[],
  afterFolders: WorkspaceProjectFileRepairDescriptor[],
  beforeFiles: WorkspaceProjectFileRepairDescriptor[],
  projected: Map<string, WorkspaceProjectFileRepairDescriptor>,
): void {
  const beforePaths = resolveFolderPaths(beforeFolders);
  const afterPaths = resolveFolderPaths(afterFolders);
  for (const beforeFile of beforeFiles) {
    if (beforeFile.deleted || beforeFile.parentFolderId === null) continue;
    const beforeFolderPath = beforePaths.get(beforeFile.parentFolderId);
    const afterFile = projected.get(`file:${beforeFile.id}`) ?? beforeFile;
    if (afterFile.deleted || afterFile.parentFolderId === null) continue;
    const afterFolderPath = afterPaths.get(afterFile.parentFolderId);
    if (!beforeFolderPath || !afterFolderPath)
      throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "descendant folder path authority is missing");
    const beforePath = `${beforeFolderPath}/${beforeFile.name}`;
    const afterPath = `${afterFolderPath}/${afterFile.name}`;
    if (beforePath === afterPath) continue;
    if (!projected.has(`file:${beforeFile.id}`) || afterFile.metadata.source_path !== afterPath) {
      throw conflict(
        "PROJECT_WORKSPACE_REPAIR_DESCENDANT_RESTAMP_REQUIRED",
        "folder path change requires every affected file restamp in the same manifest",
      );
    }
  }
}

function resolveFolderPaths(folders: WorkspaceProjectFileRepairDescriptor[]): Map<string, string> {
  const byId = new Map(folders.filter((folder) => !folder.deleted).map((folder) => [folder.id, folder]));
  const paths = new Map<string, string>();
  const resolve = (id: string): string => {
    const cached = paths.get(id);
    if (cached) return cached;
    const folder = byId.get(id);
    if (!folder) throw conflict("PROJECT_WORKSPACE_REPAIR_FOLDER_INVALID", "folder path authority is missing");
    const path = folder.parentFolderId === null ? folder.name : `${resolve(folder.parentFolderId)}/${folder.name}`;
    paths.set(id, path);
    return path;
  };
  for (const id of byId.keys()) resolve(id);
  return paths;
}

function canonicalPathKey(path: string): string {
  return path
    .split("/")
    .map((segment) => segment.normalize("NFC").toLocaleLowerCase("en-US"))
    .join("/");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical JSON cannot encode non-finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new TypeError("canonical JSON received a non-JSON value");
}

function compareCanonicalValues(a: unknown, b: unknown): number {
  return canonicalJson(a).localeCompare(canonicalJson(b));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidManifest(): WorkspaceProjectRepairError {
  return new WorkspaceProjectRepairError(
    "PROJECT_WORKSPACE_REPAIR_INVALID_MANIFEST",
    "repair manifest action shape is invalid",
  );
}

function conflict(code: string, message: string): WorkspaceProjectRepairError {
  return new WorkspaceProjectRepairError(code, message);
}
