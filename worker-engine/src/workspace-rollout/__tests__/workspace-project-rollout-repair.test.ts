import { describe, expect, test } from "bun:test";
import {
  applyWorkspaceProjectRepair,
  hashWorkspaceProjectRepairDescriptor,
  parseWorkspaceProjectRepairManifest,
  planWorkspaceProjectRepair,
  rollbackWorkspaceProjectRepair,
  type WorkspaceProjectFileRepairDescriptor,
  WorkspaceProjectRepairError,
  type WorkspaceProjectRepairReceiptSink,
  workspaceProjectRepairAbsentFolderDescriptor,
} from "../workspace-project-rollout-repair.ts";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const FILE_ID = "20000000-0000-4000-8000-000000000002";
const FOLDER_ID = "30000000-0000-4000-8000-000000000003";
const VERSION_ID = "40000000-0000-4000-8000-000000000004";

function fileDescriptor(
  overrides: Partial<WorkspaceProjectFileRepairDescriptor> = {},
): WorkspaceProjectFileRepairDescriptor {
  return {
    absent: false,
    id: FILE_ID,
    projectId: PROJECT_ID,
    entityKind: "file",
    parentFolderId: null,
    kind: "file",
    name: "before.txt",
    metadata: { source_path: "before.txt" },
    storageBackend: "local",
    storagePath: "project/original",
    uploadStatus: "active",
    deleted: false,
    currentVersionId: VERSION_ID,
    currentVersionStoragePath: "project/version-1",
    currentVersionSizeBytes: 7,
    currentVersionChecksumSha256: "a".repeat(64),
    ...overrides,
  };
}

function descriptorToFileRow(descriptor: WorkspaceProjectFileRepairDescriptor) {
  return {
    id: descriptor.id,
    project_id: descriptor.projectId,
    parent_folder_id: descriptor.parentFolderId,
    kind: descriptor.kind,
    name: descriptor.name,
    metadata: descriptor.metadata,
    storage_backend: descriptor.storageBackend,
    storage_path: descriptor.storagePath,
    upload_status: descriptor.uploadStatus,
    deleted_at: descriptor.deleted ? "2026-08-04T00:00:00.000Z" : null,
    current_version_id: descriptor.currentVersionId,
    current_version_storage_path: descriptor.currentVersionStoragePath,
    current_version_size_bytes: descriptor.currentVersionSizeBytes,
    current_version_checksum_sha256: descriptor.currentVersionChecksumSha256,
  };
}

async function planRename(memberships: Array<Record<string, string>> = []) {
  const file = fileDescriptor();
  const pool = {
    async query(sql: string) {
      if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [descriptorToFileRow(file)] };
      if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
        return { rows: [descriptorToFileRow(file)] };
      if (sql.includes("FROM project_folders")) return { rows: [] };
      if (sql.includes("FROM projects WHERE"))
        return {
          rows: [
            {
              id: PROJECT_ID,
              team_id: "team",
              created_by: "owner",
              visibility: "team",
              default_access: "edit",
              kind: "standard",
              status: "active",
            },
          ],
        };
      if (sql.includes("FROM memberships")) return { rows: memberships };
      if (sql.includes("FROM project_collaborators") || sql.includes("FROM tasks")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return planWorkspaceProjectRepair(pool as never, {
    schemaVersion: 1,
    projectId: PROJECT_ID,
    actions: [
      {
        action: "rename",
        entityKind: "file",
        entityId: FILE_ID,
        expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(file),
        name: "after.txt",
      },
    ],
  });
}

const emptyReceipts: WorkspaceProjectRepairReceiptSink = {
  async find() {
    return null;
  },
  async beginApply() {},
  async completeApply() {},
  async beginRollback() {},
  async completeRollback() {},
};

describe("workspace project rollout repair", () => {
  test("validates entity-specific manifest actions", () => {
    const before = fileDescriptor();
    expect(
      parseWorkspaceProjectRepairManifest({
        schemaVersion: 1,
        projectId: PROJECT_ID,
        actions: [
          {
            action: "rename",
            entityKind: "file",
            entityId: FILE_ID,
            expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(before),
            name: "after.txt",
          },
        ],
      }).actions[0]?.entityKind,
    ).toBe("file");
    expect(() =>
      parseWorkspaceProjectRepairManifest({
        schemaVersion: 1,
        projectId: PROJECT_ID,
        actions: [
          {
            action: "tombstone_missing_object",
            entityKind: "folder",
            entityId: FOLDER_ID,
            expectedBeforeHash: "a".repeat(64),
          },
        ],
      }),
    ).toThrow(WorkspaceProjectRepairError);
    const create = parseWorkspaceProjectRepairManifest({
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions: [
        { action: "create_folder", entityKind: "folder", entityId: FOLDER_ID, name: "nested", parentFolderId: null },
      ],
    });
    expect(create.actions[0]?.expectedBeforeHash).toBe(
      hashWorkspaceProjectRepairDescriptor(workspaceProjectRepairAbsentFolderDescriptor(PROJECT_ID, FOLDER_ID)),
    );
  });

  test("produces the same fingerprint regardless of manifest and authority row order", async () => {
    const file = fileDescriptor();
    const folder: WorkspaceProjectFileRepairDescriptor = {
      absent: false,
      id: FOLDER_ID,
      projectId: PROJECT_ID,
      entityKind: "folder",
      parentFolderId: null,
      kind: "folder",
      name: "Folder",
      metadata: {},
      storageBackend: "none",
      storagePath: null,
      uploadStatus: "active",
      deleted: false,
      currentVersionId: null,
      currentVersionStoragePath: null,
      currentVersionSizeBytes: null,
      currentVersionChecksumSha256: null,
    };
    const actions = [
      {
        action: "rename",
        entityKind: "file",
        entityId: FILE_ID,
        expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(file),
        name: "after.txt",
      },
      {
        action: "rename",
        entityKind: "folder",
        entityId: FOLDER_ID,
        expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(folder),
        name: "Renamed",
      },
    ] as const;
    const makePool = (reverse: boolean, membershipRole = "admin") => ({
      async query(sql: string) {
        if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_folders") && sql.includes("ANY"))
          return {
            rows: [{ id: FOLDER_ID, project_id: PROJECT_ID, parent_folder_id: null, name: "Folder", deleted_at: null }],
          };
        if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
          return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_folders") && sql.includes("deleted_at IS NULL"))
          return { rows: [{ id: FOLDER_ID, project_id: PROJECT_ID, parent_folder_id: null, name: "Folder" }] };
        if (sql.includes("FROM projects WHERE"))
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: "team",
                created_by: "owner",
                visibility: "team",
                default_access: "edit",
                kind: "inbox",
                status: "active",
              },
            ],
          };
        if (sql.includes("FROM project_collaborators")) {
          const rows = [
            { user_id: "b", role: "viewer", added_by: "a" },
            { user_id: "a", role: "editor", added_by: "b" },
          ];
          return { rows: reverse ? rows.reverse() : rows };
        }
        if (sql.includes("FROM memberships")) {
          const rows = [
            { user_id: "b", role: "member", invited_by: "a" },
            { user_id: "a", role: membershipRole, invited_by: "b" },
          ];
          return { rows: reverse ? rows.reverse() : rows };
        }
        if (sql.includes("FROM tasks")) {
          const rows = [
            { id: "b", team_id: "team", created_by: "b", project_id: PROJECT_ID },
            { id: "a", team_id: "team", created_by: "a", project_id: PROJECT_ID },
          ];
          return { rows: reverse ? rows.reverse() : rows };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    });
    const first = await planWorkspaceProjectRepair(makePool(false) as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions,
    });
    const second = await planWorkspaceProjectRepair(makePool(true) as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions: [...actions].reverse(),
    });
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(first.entries.map((entry) => entry.entityKind)).toEqual(["file", "folder"]);
    const membershipChanged = await planWorkspaceProjectRepair(makePool(false, "owner") as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions,
    });
    expect(membershipChanged.fingerprint).not.toBe(first.fingerprint);
  });

  test("rejects an already deleted source entity", async () => {
    const deleted = fileDescriptor({ deleted: true });
    const pool = {
      async query(sql: string) {
        if (sql.includes("FROM project_files pf") && sql.includes("ANY"))
          return { rows: [descriptorToFileRow(deleted)] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE")) return { rows: [{ id: PROJECT_ID }] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    await expect(
      planWorkspaceProjectRepair(pool as never, {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        actions: [
          {
            action: "rename",
            entityKind: "file",
            entityId: FILE_ID,
            expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(deleted),
            name: "after.txt",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_ENTITY_DELETED" });
  });

  test("requires every descendant file to be restamped when a folder path changes", async () => {
    const nestedFile = fileDescriptor({ parentFolderId: FOLDER_ID, metadata: { source_path: "Folder/before.txt" } });
    const folder = { id: FOLDER_ID, project_id: PROJECT_ID, parent_folder_id: null, name: "Folder", deleted_at: null };
    const folderDescriptor: WorkspaceProjectFileRepairDescriptor = {
      absent: false,
      id: FOLDER_ID,
      projectId: PROJECT_ID,
      entityKind: "folder",
      parentFolderId: null,
      kind: "folder",
      name: "Folder",
      metadata: {},
      storageBackend: "none",
      storagePath: null,
      uploadStatus: "active",
      deleted: false,
      currentVersionId: null,
      currentVersionStoragePath: null,
      currentVersionSizeBytes: null,
      currentVersionChecksumSha256: null,
    };
    const pool = {
      async query(sql: string) {
        if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [] };
        if (sql.includes("FROM project_folders") && sql.includes("ANY")) return { rows: [folder] };
        if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
          return { rows: [descriptorToFileRow(nestedFile)] };
        if (sql.includes("FROM project_folders") && sql.includes("deleted_at IS NULL")) return { rows: [folder] };
        if (sql.includes("FROM projects WHERE")) return { rows: [{ id: PROJECT_ID }] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    await expect(
      planWorkspaceProjectRepair(pool as never, {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        actions: [
          {
            action: "rename",
            entityKind: "folder",
            entityId: FOLDER_ID,
            expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(folderDescriptor),
            name: "Renamed",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_DESCENDANT_RESTAMP_REQUIRED" });
  });

  test("tombstones only after probing the exact current-version locator and never deletes storage bytes", async () => {
    let file = fileDescriptor();
    const queryLog: string[] = [];
    const client = {
      async query(sql: string) {
        queryLog.push(sql);
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("pg_advisory_xact_lock"))
          return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT workspace_model_enabled"))
          return { rows: [{ workspace_model_enabled: false }], rowCount: 1 };
        if (sql.includes("FROM project_workspace_rollout_state"))
          return { rows: [{ state: "rolled_back" }], rowCount: 1 };
        if (sql.includes("COUNT(*)::text")) return { rows: [{ count: "0" }], rowCount: 1 };
        if (sql.includes("FROM project_files pf") && sql.includes("ANY"))
          return { rows: [descriptorToFileRow(file)], rowCount: 1 };
        if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
          return { rows: file.deleted ? [] : [descriptorToFileRow(file)], rowCount: file.deleted ? 0 : 1 };
        if (sql.includes("FROM project_folders") && sql.includes("ANY")) return { rows: [], rowCount: 0 };
        if (sql.includes("FROM project_folders") && sql.includes("deleted_at IS NULL"))
          return { rows: [], rowCount: 0 };
        if (sql.includes("FROM projects WHERE"))
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: "team",
                created_by: "owner",
                visibility: "team",
                default_access: "edit",
                kind: "standard",
                status: "active",
              },
            ],
          };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        if (sql.includes("UPDATE project_files")) {
          file = sql.includes("deleted_at = NULL")
            ? fileDescriptor()
            : {
                ...file,
                deleted: true,
                metadata: {
                  ...file.metadata,
                  workspace_repair_tombstone: { absence_probe_count: 2, restore_capability: "metadata_only" },
                },
              };
          return { rows: [{ id: FILE_ID }], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const pool = { connect: async () => client };
    const expectedBeforeHash = hashWorkspaceProjectRepairDescriptor(file);
    const planningPool = {
      async query(sql: string) {
        if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
          return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE"))
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: "team",
                created_by: "owner",
                visibility: "team",
                default_access: "edit",
                kind: "standard",
                status: "active",
              },
            ],
          };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const plan = await planWorkspaceProjectRepair(planningPool as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions: [{ action: "tombstone_missing_object", entityKind: "file", entityId: FILE_ID, expectedBeforeHash }],
    });
    let persisted = false;
    const receipts: WorkspaceProjectRepairReceiptSink = {
      async find() {
        return null;
      },
      async beginApply() {
        persisted = true;
      },
      async completeApply() {},
      async beginRollback() {},
      async completeRollback() {},
    };
    const probed: string[] = [];
    const result = await applyWorkspaceProjectRepair(pool as never, {
      plan,
      fingerprint: plan.fingerprint,
      storage: {
        kind: "local",
        async head(key) {
          probed.push(key);
          return null;
        },
      },
      receipts,
    });
    expect(result.status).toBe("applied");
    expect(probed).toEqual(["project/version-1", "project/version-1"]);
    expect(persisted).toBe(true);
    expect(queryLog.some((sql) => /DELETE\s+FROM/i.test(sql))).toBe(false);
    const rollbackReceipts: WorkspaceProjectRepairReceiptSink = {
      ...emptyReceipts,
      async find() {
        return {
          operationId: plan.operationId,
          projectId: PROJECT_ID,
          fingerprint: plan.fingerprint,
          accessAuthorityBeforeHash: plan.accessAuthorityHash,
          accessAuthorityAfterHash: plan.accessAuthorityHash,
          status: "applied",
          entries: plan.entries,
        };
      },
    };
    expect(
      (
        await rollbackWorkspaceProjectRepair(pool as never, {
          projectId: PROJECT_ID,
          fingerprint: plan.fingerprint,
          receipts: rollbackReceipts,
        })
      ).status,
    ).toBe("rolled_back");
    expect(file).toEqual(fileDescriptor());
    expect(queryLog.some((sql) => sql.includes("SET name = $4") && sql.includes("deleted_at IS NOT NULL"))).toBe(true);

    file = fileDescriptor({ currentVersionStoragePath: null });
    const missingLocatorPlan = await planWorkspaceProjectRepair(planningPool as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions: [
        {
          action: "tombstone_missing_object",
          entityKind: "file",
          entityId: FILE_ID,
          expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(file),
        },
      ],
    });
    let fallbackHeadCalled = false;
    await expect(
      applyWorkspaceProjectRepair(pool as never, {
        plan: missingLocatorPlan,
        fingerprint: missingLocatorPlan.fingerprint,
        storage: {
          kind: "local",
          async head() {
            fallbackHeadCalled = true;
            return null;
          },
        },
        receipts,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_CURRENT_VERSION_LOCATOR_MISSING" });
    expect(fallbackHeadCalled).toBe(false);
  });

  test("refuses flag-on, non-rolled-back, and active-session repair windows", async () => {
    const plan = await planRename();
    const attempt = async (workspaceEnabled: boolean, state: string, activeCount: string) => {
      const queries: string[] = [];
      const client = {
        async query(sql: string) {
          queries.push(sql);
          if (sql === "BEGIN" || sql === "ROLLBACK" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
          if (sql.includes("SELECT workspace_model_enabled"))
            return { rows: [{ workspace_model_enabled: workspaceEnabled }] };
          if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [{ state }] };
          if (sql.includes("COUNT(*)::text")) return { rows: [{ count: activeCount }] };
          throw new Error(`unexpected query: ${sql}`);
        },
        release() {},
      };
      await expect(
        applyWorkspaceProjectRepair({ connect: async () => client } as never, {
          plan,
          fingerprint: plan.fingerprint,
          storage: {
            kind: "local",
            async head() {
              return null;
            },
          },
          receipts: emptyReceipts,
        }),
      ).rejects.toBeInstanceOf(WorkspaceProjectRepairError);
      expect(queries).toContain("ROLLBACK");
      expect(queries.some((sql) => sql.includes("UPDATE project_files"))).toBe(false);
    };
    await attempt(true, "rolled_back", "0");
    await attempt(false, "enabled", "0");
    await attempt(false, "rolled_back", "1");
  });

  test("rejects a stale expected hash without issuing a write", async () => {
    const queries: string[] = [];
    const file = fileDescriptor();
    const pool = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE")) return { rows: [{ id: PROJECT_ID }] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    await expect(
      planWorkspaceProjectRepair(pool as never, {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        actions: [
          {
            action: "rename",
            entityKind: "file",
            entityId: FILE_ID,
            expectedBeforeHash: "f".repeat(64),
            name: "after.txt",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT" });
    expect(queries.some((sql) => /\b(UPDATE|INSERT|DELETE)\b/.test(sql))).toBe(false);
  });

  test("rejects canonical case and file-vs-folder destination collisions", async () => {
    const file = fileDescriptor();
    const folder = {
      id: FOLDER_ID,
      project_id: PROJECT_ID,
      parent_folder_id: null,
      name: "AFTER.TXT",
      deleted_at: null,
    };
    const pool = {
      async query(sql: string) {
        if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
          return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_folders") && sql.includes("ANY")) return { rows: [] };
        if (sql.includes("FROM project_folders") && sql.includes("deleted_at IS NULL")) return { rows: [folder] };
        if (sql.includes("FROM projects WHERE")) return { rows: [{ id: PROJECT_ID }] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    await expect(
      planWorkspaceProjectRepair(pool as never, {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        actions: [
          {
            action: "rename",
            entityKind: "file",
            entityId: FILE_ID,
            expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(file),
            name: "after.txt",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_CASE_COLLISION" });
  });

  test("accepts an unaffected active file whose name is a valid nested relative path", async () => {
    const file = fileDescriptor();
    const nestedId = "50000000-0000-4000-8000-000000000005";
    const nested = fileDescriptor({ id: nestedId, name: "nested/path.txt", metadata: {} });
    const pool = {
      async query(sql: string) {
        if (sql.includes("FROM project_files pf") && sql.includes("ANY")) return { rows: [descriptorToFileRow(file)] };
        if (sql.includes("FROM project_files pf") && sql.includes("deleted_at IS NULL"))
          return { rows: [descriptorToFileRow(file), descriptorToFileRow(nested)] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE")) return { rows: [{ id: PROJECT_ID }] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const plan = await planWorkspaceProjectRepair(pool as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions: [
        {
          action: "rename",
          entityKind: "file",
          entityId: FILE_ID,
          expectedBeforeHash: hashWorkspaceProjectRepairDescriptor(file),
          name: "after.txt",
        },
      ],
    });
    expect(plan.entries).toHaveLength(1);
  });

  test("returns an idempotent applied journal replay without mutating rows", async () => {
    const plan = await planRename();
    const queries: string[] = [];
    const client = {
      async query(sql: string) {
        queries.push(sql);
        if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
        if (sql.includes("SELECT workspace_model_enabled")) return { rows: [{ workspace_model_enabled: false }] };
        if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [{ state: "rolled_back" }] };
        if (sql.includes("COUNT(*)::text")) return { rows: [{ count: "0" }] };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const receipts: WorkspaceProjectRepairReceiptSink = {
      ...emptyReceipts,
      async find() {
        return {
          operationId: plan.operationId,
          projectId: PROJECT_ID,
          fingerprint: plan.fingerprint,
          accessAuthorityBeforeHash: plan.accessAuthorityHash,
          accessAuthorityAfterHash: plan.accessAuthorityHash,
          status: "applied",
          entries: plan.entries,
        };
      },
    };
    const result = await applyWorkspaceProjectRepair({ connect: async () => client } as never, {
      plan,
      fingerprint: plan.fingerprint,
      storage: {
        kind: "local",
        async head() {
          return null;
        },
      },
      receipts,
    });
    expect(result.status).toBe("already_applied");
    expect(queries.some((sql) => sql.includes("UPDATE project_files"))).toBe(false);
  });

  test("rolls back the transaction when an entry update loses its precondition", async () => {
    const plan = await planRename();
    const before = fileDescriptor();
    const queries: string[] = [];
    let journalStarted = false;
    const client = {
      async query(sql: string) {
        queries.push(sql);
        if (sql === "BEGIN" || sql === "ROLLBACK" || sql.includes("pg_advisory_xact_lock"))
          return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT workspace_model_enabled")) return { rows: [{ workspace_model_enabled: false }] };
        if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [{ state: "rolled_back" }] };
        if (sql.includes("COUNT(*)::text")) return { rows: [{ count: "0" }] };
        if (sql.includes("FROM project_files pf")) return { rows: [descriptorToFileRow(before)] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE"))
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: "team",
                created_by: "owner",
                visibility: "team",
                default_access: "edit",
                kind: "standard",
                status: "active",
              },
            ],
          };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        if (sql.includes("UPDATE project_files")) return { rows: [], rowCount: 0 };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const receipts: WorkspaceProjectRepairReceiptSink = {
      ...emptyReceipts,
      async beginApply() {
        journalStarted = true;
      },
    };
    await expect(
      applyWorkspaceProjectRepair({ connect: async () => client } as never, {
        plan,
        fingerprint: plan.fingerprint,
        storage: {
          kind: "local",
          async head() {
            return null;
          },
        },
        receipts,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_PRECONDITION_DRIFT" });
    expect(journalStarted).toBe(true);
    expect(queries.at(-1)).toBe("ROLLBACK");
  });

  test("aborts before journal writes when team membership access authority drifts", async () => {
    const plannedMembership = [{ user_id: "member", role: "member", invited_by: "owner" }];
    const plan = await planRename(plannedMembership);
    const before = fileDescriptor();
    let journalStarted = false;
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN" || sql === "ROLLBACK" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
        if (sql.includes("SELECT workspace_model_enabled")) return { rows: [{ workspace_model_enabled: false }] };
        if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [{ state: "rolled_back" }] };
        if (sql.includes("COUNT(*)::text")) return { rows: [{ count: "0" }] };
        if (sql.includes("FROM project_files pf")) return { rows: [descriptorToFileRow(before)] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE"))
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: "team",
                created_by: "owner",
                visibility: "team",
                default_access: "edit",
                kind: "standard",
                status: "active",
              },
            ],
          };
        if (sql.includes("FROM memberships"))
          return { rows: [{ user_id: "member", role: "admin", invited_by: "owner" }] };
        if (sql.includes("FROM project_collaborators") || sql.includes("FROM tasks")) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    await expect(
      applyWorkspaceProjectRepair({ connect: async () => client } as never, {
        plan,
        fingerprint: plan.fingerprint,
        storage: {
          kind: "local",
          async head() {
            return null;
          },
        },
        receipts: {
          ...emptyReceipts,
          async beginApply() {
            journalStarted = true;
          },
        },
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_REPAIR_ACCESS_DRIFT" });
    expect(journalStarted).toBe(false);
  });

  test("rolls a reversible repair back to the exact captured before descriptor", async () => {
    const plan = await planRename();
    const entry = plan.entries[0];
    if (!entry) throw new Error("missing rename fixture");
    let current = entry.after;
    let began = false;
    let completed = false;
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
        if (sql.includes("SELECT workspace_model_enabled")) return { rows: [{ workspace_model_enabled: false }] };
        if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [{ state: "rolled_back" }] };
        if (sql.includes("COUNT(*)::text")) return { rows: [{ count: "0" }] };
        if (sql.includes("FROM project_files pf") && sql.includes("ANY"))
          return { rows: [descriptorToFileRow(current)] };
        if (sql.includes("FROM project_folders") && sql.includes("ANY")) return { rows: [] };
        if (sql.includes("FROM projects WHERE"))
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: "team",
                created_by: "owner",
                visibility: "team",
                default_access: "edit",
                kind: "standard",
                status: "active",
              },
            ],
          };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        if (sql.includes("UPDATE project_files")) {
          current = entry.before;
          return { rows: [{ id: FILE_ID }], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const receipts: WorkspaceProjectRepairReceiptSink = {
      ...emptyReceipts,
      async find() {
        return {
          operationId: plan.operationId,
          projectId: PROJECT_ID,
          fingerprint: plan.fingerprint,
          accessAuthorityBeforeHash: plan.accessAuthorityHash,
          accessAuthorityAfterHash: plan.accessAuthorityHash,
          status: "applied",
          entries: plan.entries,
        };
      },
      async beginRollback() {
        began = true;
      },
      async completeRollback() {
        completed = true;
      },
    };
    const result = await rollbackWorkspaceProjectRepair({ connect: async () => client } as never, {
      projectId: PROJECT_ID,
      fingerprint: plan.fingerprint,
      receipts,
    });
    expect(result.status).toBe("rolled_back");
    expect(current).toEqual(entry.before);
    expect(began && completed).toBe(true);
  });

  test("creates a deterministic absent folder and rollback deletes only that exact empty folder", async () => {
    let folder: {
      id: string;
      project_id: string;
      parent_folder_id: string | null;
      name: string;
      deleted_at: null;
    } | null = null;
    const accessRow = {
      id: PROJECT_ID,
      team_id: "team",
      created_by: "owner",
      visibility: "team",
      default_access: "edit",
      kind: "standard",
      status: "active",
    };
    const planningPool = {
      async query(sql: string) {
        if (sql.includes("FROM project_files")) return { rows: [] };
        if (sql.includes("FROM project_folders")) return { rows: [] };
        if (sql.includes("FROM projects WHERE")) return { rows: [accessRow] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const plan = await planWorkspaceProjectRepair(planningPool as never, {
      schemaVersion: 1,
      projectId: PROJECT_ID,
      actions: [
        { action: "create_folder", entityKind: "folder", entityId: FOLDER_ID, name: "nested", parentFolderId: null },
      ],
    });
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
        if (sql.includes("SELECT workspace_model_enabled")) return { rows: [{ workspace_model_enabled: false }] };
        if (sql.includes("FROM project_workspace_rollout_state")) return { rows: [{ state: "rolled_back" }] };
        if (sql.includes("COUNT(*)::text")) return { rows: [{ count: "0" }] };
        if (sql.includes("DELETE FROM project_folders")) {
          folder = null;
          return { rows: [{ id: FOLDER_ID }], rowCount: 1 };
        }
        if (sql.includes("FROM project_files")) return { rows: [] };
        if (sql.includes("FROM project_folders") && sql.includes("ANY")) return { rows: folder ? [folder] : [] };
        if (sql.includes("FROM project_folders") && sql.includes("deleted_at IS NULL"))
          return { rows: folder ? [folder] : [] };
        if (sql.includes("FROM projects WHERE")) return { rows: [accessRow] };
        if (
          sql.includes("FROM project_collaborators") ||
          sql.includes("FROM tasks") ||
          sql.includes("FROM memberships")
        )
          return { rows: [] };
        if (sql.includes("INSERT INTO project_folders")) {
          folder = { id: FOLDER_ID, project_id: PROJECT_ID, parent_folder_id: null, name: "nested", deleted_at: null };
          return { rows: [{ id: FOLDER_ID }], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    let appliedReceipt = false;
    const applyReceipts: WorkspaceProjectRepairReceiptSink = {
      ...emptyReceipts,
      async beginApply() {},
      async completeApply() {
        appliedReceipt = true;
      },
    };
    expect(
      (
        await applyWorkspaceProjectRepair({ connect: async () => client } as never, {
          plan,
          fingerprint: plan.fingerprint,
          storage: {
            kind: "local",
            async head() {
              return null;
            },
          },
          receipts: applyReceipts,
        })
      ).status,
    ).toBe("applied");
    expect(folder as unknown).toEqual({
      id: FOLDER_ID,
      project_id: PROJECT_ID,
      parent_folder_id: null,
      name: "nested",
      deleted_at: null,
    });
    expect(appliedReceipt).toBe(true);
    const rollbackReceipts: WorkspaceProjectRepairReceiptSink = {
      ...emptyReceipts,
      async find() {
        return {
          operationId: plan.operationId,
          projectId: PROJECT_ID,
          fingerprint: plan.fingerprint,
          accessAuthorityBeforeHash: plan.accessAuthorityHash,
          accessAuthorityAfterHash: plan.accessAuthorityHash,
          status: "applied",
          entries: plan.entries,
        };
      },
    };
    expect(
      (
        await rollbackWorkspaceProjectRepair({ connect: async () => client } as never, {
          projectId: PROJECT_ID,
          fingerprint: plan.fingerprint,
          receipts: rollbackReceipts,
        })
      ).status,
    ).toBe("rolled_back");
    expect(folder).toBeNull();
  });
});
