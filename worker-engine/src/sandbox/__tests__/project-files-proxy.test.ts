import { describe, expect, test } from "bun:test";
import { turnAuthorQueryRows } from "@/__tests__/turn-author-fixture.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  type ProjectFileMutationFilesystemProof,
  ProjectFileWorkspaceVerificationUnavailableError,
} from "@/project-files/agent-project-file-organize.ts";
import {
  PROJECT_FILE_INTERNAL_ACTION_NAMES,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  PROJECT_FILE_SYNC_TOOL_NAMES,
  PROJECT_FILES_PROXY_PREFIX,
} from "@/project-files/agent-project-file-sync-contract.ts";
import { RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION, runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import type { BrokerRequestIdentity } from "@/sandbox/proxy/broker-request-log.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  handleProjectFilesProxy,
  type ProjectFileWorkspaceMutator,
  parseProjectFilesProxyBody,
} from "../proxy/project-files.ts";
import { issueSandboxToken, revokeSandboxToken } from "../proxy/tokens.ts";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const TASK_ID = "22222222-3333-4444-8555-666666666666";
/** The user message of the turn; the broker acts as its author (USER_ID). */
const TURN_ID = "33333333-4444-4555-8666-777777777777";
const TEAM_ID = "33333333-4444-4555-8666-777777777777";
const USER_ID = "44444444-5555-4666-8777-888888888888";
const CURRENT_PROJECT_ID = "55555555-6666-4777-8888-999999999999";
const BRAND_PROJECT_ID = "66666666-7777-4888-8999-000000000000";
const FILE_ID = "88888888-9999-4aaa-8bbb-cccccccccccc";
const FILE_BYTES = new TextEncoder().encode("hello");
const FILE_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
// The proxy runs the REAL `prepareProjectFileRestoreForAgent`, so this tombstone
// is measured against the retention window by `isExpiredTombstone`. Stated as an
// offset ("deleted yesterday") it always describes a restorable file; the
// absolute instant this used to hold silently aged out of the window and turned
// three restore assertions into 409s with no code change.
const DELETED_AT = new Date(Date.now() - 86_400_000).toISOString();

function reqWith(token: string | null, body: unknown): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...runtimeProxySessionHeaders(RUN_ID),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://worker.example.com${PROJECT_FILES_PROXY_PREFIX}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function fakePool(assertSession?: (sessionId: unknown) => void): PgPool {
  return {
    async query(sql: string, params: unknown[] = []) {
      const turnRows = turnAuthorQueryRows(sql, {
        taskId: TASK_ID,
        sessionId: RUN_ID,
        messageId: TURN_ID,
        authorId: USER_ID,
      });
      if (turnRows) return turnRows;
      if (sql.includes("FROM tasks t")) {
        assertSession?.(params[0]);
        return {
          rows: [
            {
              session_id: RUN_ID,
              task_id: TASK_ID,
              team_id: TEAM_ID,
              project_id: CURRENT_PROJECT_ID,
              created_by: USER_ID,
              user_role: "user",
              team_role: "member",
              cwd_path: `/app/worker-engine/artifacts/projects/${CURRENT_PROJECT_ID}`,
            },
          ],
        };
      }
      if (sql.includes("SELECT p.id::text") && sql.includes("FROM projects p")) {
        return {
          rows: [
            {
              id: BRAND_PROJECT_ID,
              name: "Brand Book",
              slug: "brand-book",
              kind: "brand",
              file_count: "2",
              updated_at: "2026-01-02T03:04:05.000Z",
            },
            {
              id: CURRENT_PROJECT_ID,
              name: "Video Project",
              slug: "video-project",
              kind: "video",
              file_count: "1",
              updated_at: "2026-01-01T03:04:05.000Z",
            },
          ],
        };
      }
      if (sql.includes("FROM projects") && sql.includes("WHERE id = $1 AND status = 'active'")) {
        return {
          rows: [
            {
              team_id: TEAM_ID,
              status: "active",
              visibility: "team",
              default_access: "edit",
              created_by: null,
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators")) return { rows: [] };
      if (sql.includes("FROM project_folders") && sql.includes("ORDER BY sort_order")) {
        return {
          rows: [{ id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb", parent_folder_id: null, name: "Logos" }],
        };
      }
      if (sql.includes("FROM project_files") && sql.includes("ORDER BY pf.name")) {
        return {
          rows: [
            {
              id: "88888888-9999-4aaa-8bbb-cccccccccccc",
              parent_folder_id: null,
              name: "logo.png",
              kind: "image",
              upload_status: "active",
            },
          ],
        };
      }
      // The actor's team group rule: in no group.
      if (sql.includes("AS viewer_scope")) return { rows: [{ viewer_scope: "team" }] };
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
}

interface WorkspaceMutationState {
  deletedAt: string | null;
  activity: string[];
  operation?: {
    id: string;
    operation: "delete" | "restore";
    descriptor: unknown;
    expectedDeletedAt: string | null;
    receiptHash: string;
    consumed: boolean;
  };
}

function workspaceMutationPool(
  state: WorkspaceMutationState,
  workspacePath: string | null = "docs/approved.txt",
): PgPool {
  const query = async (sql: string, params: unknown[] = []) => {
    const turnRows = turnAuthorQueryRows(sql, {
      taskId: TASK_ID,
      sessionId: RUN_ID,
      messageId: TURN_ID,
      authorId: USER_ID,
    });
    if (turnRows) return turnRows;
    if (sql.includes("FROM tasks t")) {
      expect(params[0]).toBe(RUN_ID);
      return {
        rows: [
          {
            session_id: RUN_ID,
            task_id: TASK_ID,
            team_id: TEAM_ID,
            project_id: CURRENT_PROJECT_ID,
            created_by: USER_ID,
            user_role: "user",
            team_role: "member",
            cwd_path: `/app/worker-engine/artifacts/projects/${CURRENT_PROJECT_ID}`,
          },
        ],
      };
    }
    if (sql.includes("FROM projects") && sql.includes("WHERE id = $1 AND status = 'active'")) {
      return {
        rows: [
          {
            team_id: TEAM_ID,
            status: "active",
            visibility: "team",
            default_access: "edit",
            created_by: null,
          },
        ],
      };
    }
    if (sql.includes("FROM project_collaborators")) return { rows: [] };
    if (sql.includes("LEFT JOIN project_file_versions")) {
      const wantsDeleted = sql.includes("pf.deleted_at IS NOT NULL");
      if (wantsDeleted !== (state.deletedAt !== null)) return { rows: [] };
      return {
        rows: [
          {
            id: FILE_ID,
            parent_folder_id: null,
            name: "approved.txt",
            size_bytes: FILE_BYTES.byteLength,
            checksum_sha256: FILE_SHA256,
            version_number: 2,
            deleted_at: state.deletedAt,
            storage_path: "projects/current/approved-v2",
            mime_type: "text/plain",
            purge_started_at: null,
            metadata: workspacePath
              ? {
                  source_kind: "agent_write",
                  task_id: TASK_ID,
                  session_id: RUN_ID,
                  source_path: workspacePath,
                }
              : {},
          },
        ],
      };
    }
    if (sql.includes("UPDATE project_files") && sql.includes("SET deleted_at = NOW()")) {
      if (state.deletedAt !== null) return { rows: [] };
      state.deletedAt = DELETED_AT;
      return { rows: [{ deleted_at: DELETED_AT }] };
    }
    if (sql.includes("UPDATE project_files") && sql.includes("SET deleted_at = NULL")) {
      if (state.deletedAt !== params[2]) return { rows: [] };
      state.deletedAt = null;
      return { rows: [{ id: FILE_ID }] };
    }
    if (sql.includes("INSERT INTO project_file_mutation_operations")) {
      state.operation = {
        id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        operation: params[3] as "delete" | "restore",
        descriptor: JSON.parse(String(params[5])),
        expectedDeletedAt: (params[6] as string | null) ?? null,
        receiptHash: String(params[7]),
        consumed: false,
      };
      return { rows: [{ id: state.operation.id }] };
    }
    if (sql.includes("FROM project_file_mutation_operations") && sql.includes("FOR UPDATE")) {
      const operation = state.operation;
      return {
        rows:
          operation && operation.id === params[0]
            ? [
                {
                  id: operation.id,
                  session_id: RUN_ID,
                  project_id: CURRENT_PROJECT_ID,
                  file_id: FILE_ID,
                  operation: operation.operation,
                  workspace_path: workspacePath,
                  descriptor: operation.descriptor,
                  expected_deleted_at: operation.expectedDeletedAt,
                  receipt_hash: operation.receiptHash,
                  expires_at: new Date(Date.now() + 60_000).toISOString(),
                  consumed_at: operation.consumed ? new Date().toISOString() : null,
                },
              ]
            : [],
      };
    }
    if (sql.includes("UPDATE project_file_mutation_operations") && sql.includes("SET consumed_at")) {
      if (!state.operation || state.operation.consumed) return { rows: [] };
      state.operation.consumed = true;
      return { rows: [{ id: state.operation.id }] };
    }
    if (sql.includes("lower(name) = lower($4)")) return { rows: [] };
    if (sql.includes("INSERT INTO project_activity_events")) {
      state.activity.push(String(params[4]));
      return { rows: [] };
    }
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    // The verified broker takes the transaction-local projection marker before
    // its tombstone write, so migration 196's fence admits it on an enabled
    // migrated project. It is a no-op against this fake, which has no fence.
    if (sql.includes("set_config")) return { rows: [] };
    if (sql.includes("AS viewer_scope")) return { rows: [{ viewer_scope: "team" }] };
    throw new Error(`unexpected query: ${sql}`);
  };
  return {
    query,
    async connect() {
      return { query, release() {} };
    },
  } as unknown as PgPool;
}

const workspaceStorage = {
  kind: "local",
  async getStream() {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(FILE_BYTES);
        controller.close();
      },
    });
  },
} as unknown as StorageDriver;

const allowRequests = { check: () => ({ allowed: true, retryAfterMs: 0 }) };

const successfulHostMutation: ProjectFileWorkspaceMutator = async ({ operation, target, content }) => {
  expect(content).toEqual(Buffer.from(FILE_BYTES));
  return {
    filesystemProof: {
      kind: operation === "delete" ? "workspace_deleted" : "workspace_restored",
      workspacePath: target.workspacePath,
      sizeBytes: target.sizeBytes ?? undefined,
      sha256: target.sha256 ?? undefined,
      attestedBy: "host",
      ...(operation === "delete"
        ? { beforeIdentity: { dev: "1", ino: "2" }, afterState: "absent" as const }
        : { afterIdentity: { dev: "1", ino: "3" } }),
    },
    async compensate() {},
    async finalize() {},
  };
};

function fileFingerprint(action: string): Record<string, unknown> {
  return {
    action,
    file_id: FILE_ID,
    name: "approved.txt",
    size_bytes: FILE_BYTES.byteLength,
    sha256: FILE_SHA256,
    current_version: 2,
  };
}

function authorizedCommit(prepared: Record<string, unknown>, operation: "delete" | "restore"): Record<string, unknown> {
  const authorization = prepared.authorization as { operationId: string; receipt: string };
  return {
    operation_id: authorization.operationId,
    receipt: authorization.receipt,
    filesystem_proof: {
      kind: operation === "delete" ? "workspace_deleted" : "workspace_restored",
      workspace_path: "docs/approved.txt",
      size_bytes: FILE_BYTES.byteLength,
      sha256: FILE_SHA256,
      ...(operation === "delete"
        ? { before_identity: { dev: "1", ino: "2" }, after_state: "absent" }
        : { after_identity: { dev: "1", ino: "3" } }),
    },
  };
}

describe("parseProjectFilesProxyBody", () => {
  test("accepts known actions and ignores caller-supplied task/session scope", () => {
    const parsed = parseProjectFilesProxyBody({
      action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects,
      session_id: "99999999-9999-4999-8999-999999999999",
      task_id: "99999999-9999-4999-8999-999999999998",
      query: "brand",
      limit: 999,
    }) as unknown as Record<string, unknown>;

    expect(parsed.action).toBe(PROJECT_FILE_SYNC_TOOL_NAMES.listProjects);
    expect(parsed.query).toBe("brand");
    expect(parsed).not.toHaveProperty("sessionId");
    expect(parsed).not.toHaveProperty("taskId");
  });

  test("accepts organize actions without caller-supplied task/session scope", () => {
    const parsed = parseProjectFilesProxyBody({
      action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles,
      session_id: "99999999-9999-4999-8999-999999999999",
      file_ids: ["88888888-9999-4aaa-8bbb-cccccccccccc"],
      destination_folder_id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
    }) as unknown as Record<string, unknown>;

    expect(parsed.action).toBe(PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles);
    expect(parsed.fileIds).toEqual(["88888888-9999-4aaa-8bbb-cccccccccccc"]);
    expect(parsed.destinationFolderId).toBe("77777777-8888-4999-8aaa-bbbbbbbbbbbb");
    expect(parsed).not.toHaveProperty("sessionId");
    expect(parsed).not.toHaveProperty("taskId");
  });

  test("accepts the move_folder action with folder and destination ids", () => {
    const parsed = parseProjectFilesProxyBody({
      action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder,
      folder_id: "88888888-9999-4aaa-8bbb-cccccccccccc",
      destination_folder_id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
    }) as unknown as Record<string, unknown>;

    expect(parsed.action).toBe(PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder);
    expect(parsed.folderId).toBe("88888888-9999-4aaa-8bbb-cccccccccccc");
    expect(parsed.destinationFolderId).toBe("77777777-8888-4999-8aaa-bbbbbbbbbbbb");
  });

  test("rejects unknown actions and malformed bodies", () => {
    expect(parseProjectFilesProxyBody({ action: "delete_everything" })).toBeNull();
    expect(parseProjectFilesProxyBody("not an object")).toBeNull();
  });

  test("accepts an internal fingerprint action but discards caller-selected filesystem authority", () => {
    const parsed = parseProjectFilesProxyBody({
      action: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile,
      file_id: "88888888-9999-4aaa-8bbb-cccccccccccc",
      name: "logo.png",
      size_bytes: 12,
      sha256: "a".repeat(64),
      current_version: 2,
      workspace_path: "../other-project/secret.txt",
      project_id: "99999999-9999-4999-8999-999999999999",
      descriptor_bound: true,
      workspace_authority: "trusted",
      filesystem_proof: {
        kind: "workspace_deleted",
        workspace_path: "docs/logo.png",
        after_state: "absent",
      },
    }) as unknown as Record<string, unknown>;

    expect(parsed).toMatchObject({
      action: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile,
      fileId: "88888888-9999-4aaa-8bbb-cccccccccccc",
      sizeBytes: 12,
      currentVersion: 2,
    });
    expect(parsed).not.toHaveProperty("workspacePath");
    expect(parsed).not.toHaveProperty("projectId");
    expect(parsed).not.toHaveProperty("descriptorBound");
    expect(parsed).not.toHaveProperty("workspaceAuthority");
    expect(parsed).not.toHaveProperty("filesystemProof");
  });
});

describe("handleProjectFilesProxy", () => {
  test("rejects missing and unscoped sandbox tokens before DB access", async () => {
    // Neither refusal reaches the request log: only a verified, scoped caller is identified.
    const identified: BrokerRequestIdentity[] = [];
    const identifyRequest = (identity: BrokerRequestIdentity) => identified.push(identity);
    const noToken = await handleProjectFilesProxy(
      reqWith(null, { action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects }),
      { pool: fakePool(), identifyRequest },
    );
    expect(noToken.status).toBe(401);

    const token = issueSandboxToken("project-files-unscoped");
    try {
      const unscoped = await handleProjectFilesProxy(
        reqWith(token, { action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects }),
        { pool: fakePool(), identifyRequest },
      );
      expect(unscoped.status).toBe(403);
      expect(identified).toEqual([]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("lists only through the token session scope, ignoring spoofed body scope", async () => {
    const identified: BrokerRequestIdentity[] = [];
    const token = issueSandboxToken("project-files-scoped", RUN_ID, undefined, TURN_ID);
    try {
      const res = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects,
          session_id: "99999999-9999-4999-8999-999999999999",
          query: "Brand",
        }),
        {
          pool: fakePool((sessionId) => expect(sessionId).toBe(RUN_ID)),
          rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
          identifyRequest: (identity) => identified.push(identity),
        },
      );

      expect(res.status).toBe(200);
      expect(identified).toEqual([
        {
          action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects,
          sessionId: RUN_ID,
          turnId: TURN_ID,
          sandbox: "project-files-scoped",
        },
      ]);
      const body = (await res.json()) as { projects: Array<{ id: string; name: string; currentProject: boolean }> };
      expect(body.projects.map((project) => project.name)).toEqual(["Brand Book", "Video Project"]);
      expect(body.projects.find((project) => project.id === CURRENT_PROJECT_ID)?.currentProject).toBe(true);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("brokers current-project organize tools through the token session scope", async () => {
    const token = issueSandboxToken("project-files-organize-scoped", RUN_ID, undefined, TURN_ID);
    try {
      const res = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree,
          session_id: "99999999-9999-4999-8999-999999999999",
        }),
        {
          pool: fakePool((sessionId) => expect(sessionId).toBe(RUN_ID)),
          rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        },
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        projectId: string;
        folders: Array<{ id: string; parentFolderId: string | null; name: string; fingerprint: string }>;
        files: Array<{
          id: string;
          parentFolderId: string | null;
          name: string;
          kind: string;
          sizeBytes: number | null;
        }>;
      };
      expect(body.projectId).toBe(CURRENT_PROJECT_ID);
      expect(body.folders).toEqual([
        {
          id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
          parentFolderId: null,
          name: "Logos",
          fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ]);
      expect(body.files).toEqual([
        {
          id: "88888888-9999-4aaa-8bbb-cccccccccccc",
          parentFolderId: null,
          name: "logo.png",
          kind: "image",
          sizeBytes: null,
        },
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("commits workspace-origin delete and restore only through the scoped internal broker protocol", async () => {
    const token = issueSandboxToken(
      "project-files-workspace-mutation",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: successfulHostMutation,
    };
    try {
      const preparedDelete = await handleProjectFilesProxy(
        reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        deps,
      );
      expect(preparedDelete.status).toBe(200);
      const preparedDeleteBody = (await preparedDelete.json()) as Record<string, unknown>;
      expect(preparedDeleteBody).toMatchObject({
        fileId: FILE_ID,
        workspacePath: "docs/approved.txt",
        deletedAt: null,
      });

      const committedDelete = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...authorizedCommit(preparedDeleteBody, "delete"),
        }),
        deps,
      );
      expect(committedDelete.status).toBe(200);
      expect(await committedDelete.json()).toMatchObject({ fileId: FILE_ID, deletedAt: DELETED_AT });
      expect(state.deletedAt).toBe(DELETED_AT);

      const preparedRestore = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareRestoreFile,
          file_id: FILE_ID,
          expected_deleted_at: DELETED_AT,
        }),
        deps,
      );
      expect(preparedRestore.status).toBe(200);
      const preparedRestoreBody = (await preparedRestore.json()) as Record<string, unknown>;
      expect(preparedRestoreBody).toMatchObject({
        fileId: FILE_ID,
        workspacePath: "docs/approved.txt",
        contentBase64: Buffer.from(FILE_BYTES).toString("base64"),
      });

      const committedRestore = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_INTERNAL_ACTION_NAMES.commitRestoreFile,
          file_id: FILE_ID,
          expected_deleted_at: DELETED_AT,
          ...authorizedCommit(preparedRestoreBody, "restore"),
        }),
        deps,
      );
      expect(committedRestore.status).toBe(200);
      expect(await committedRestore.json()).toMatchObject({ fileId: FILE_ID, deletedAt: null, restored: true });
      expect(state.deletedAt).toBeNull();
      expect(state.activity).toEqual(["deleted", "updated"]);
      expect(state.operation?.consumed).toBe(true);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("commits durable-only delete and restore without a host workspace mutation", async () => {
    const token = issueSandboxToken(
      "project-files-durable-only-mutation",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    let workspaceMutations = 0;
    const deps = {
      pool: workspaceMutationPool(state, null),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: (async () => {
        workspaceMutations += 1;
        throw new Error("durable-only files must not mutate a workspace path");
      }) satisfies ProjectFileWorkspaceMutator,
    };
    try {
      const preparedDelete = await handleProjectFilesProxy(
        reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        deps,
      );
      expect(preparedDelete.status).toBe(200);
      const preparedDeleteBody = (await preparedDelete.json()) as Record<string, unknown>;
      expect(preparedDeleteBody).toMatchObject({ fileId: FILE_ID, workspacePath: null, deletedAt: null });

      const committedDelete = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...authorizedCommit(preparedDeleteBody, "delete"),
        }),
        deps,
      );
      expect(committedDelete.status).toBe(200);
      expect(await committedDelete.json()).toMatchObject({ fileId: FILE_ID, deletedAt: DELETED_AT });
      expect(state.operation?.consumed).toBe(true);

      const preparedRestore = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareRestoreFile,
          file_id: FILE_ID,
          expected_deleted_at: DELETED_AT,
        }),
        deps,
      );
      expect(preparedRestore.status).toBe(200);
      const preparedRestoreBody = (await preparedRestore.json()) as Record<string, unknown>;
      expect(preparedRestoreBody).toMatchObject({
        fileId: FILE_ID,
        workspacePath: null,
        deletedAt: DELETED_AT,
      });
      expect(preparedRestoreBody).not.toHaveProperty("contentBase64");

      const committedRestore = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_INTERNAL_ACTION_NAMES.commitRestoreFile,
          file_id: FILE_ID,
          expected_deleted_at: DELETED_AT,
          ...authorizedCommit(preparedRestoreBody, "restore"),
        }),
        deps,
      );
      expect(committedRestore.status).toBe(200);
      expect(await committedRestore.json()).toMatchObject({ fileId: FILE_ID, deletedAt: null, restored: true });
      expect(state.operation?.consumed).toBe(true);
      expect(state.deletedAt).toBeNull();
      expect(state.activity).toEqual(["deleted", "updated"]);
      expect(workspaceMutations).toBe(0);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("raw generic session bearer cannot reach internal mutation actions", async () => {
    const genericToken = issueSandboxToken("project-files-generic-denied", RUN_ID, undefined, TURN_ID);
    try {
      const response = await handleProjectFilesProxy(
        reqWith(genericToken, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        { pool: workspaceMutationPool({ deletedAt: null, activity: [] }), rateLimiter: allowRequests },
      );
      expect(response.status).toBe(401);
    } finally {
      revokeSandboxToken(genericToken);
    }
  });

  test("rejects a tampered one-shot receipt and ignores request-supplied filesystem proof", async () => {
    const token = issueSandboxToken(
      "project-files-bound-mutation",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: successfulHostMutation,
    };
    try {
      const prepare = async () => {
        const response = await handleProjectFilesProxy(
          reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
          deps,
        );
        expect(response.status).toBe(200);
        return (await response.json()) as Record<string, unknown>;
      };

      const preparedReceipt = await prepare();
      const wrongReceipt = authorizedCommit(preparedReceipt, "delete");
      wrongReceipt.receipt = "z".repeat(43);
      expect(
        (
          await handleProjectFilesProxy(
            reqWith(token, {
              ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
              ...wrongReceipt,
            }),
            deps,
          )
        ).status,
      ).toBe(403);

      const preparedPath = await prepare();
      const wrongPath = authorizedCommit(preparedPath, "delete");
      (wrongPath.filesystem_proof as Record<string, unknown>).workspace_path = "docs/other.txt";
      const committed = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...wrongPath,
        }),
        deps,
      );
      expect(committed.status).toBe(200);
      expect(state.deletedAt).toBe(DELETED_AT);
      expect(state.activity).toEqual(["deleted"]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("forged matching proof cannot commit when the host did not mutate the workspace", async () => {
    const token = issueSandboxToken(
      "project-files-forged-proof",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: async () => {
        throw new Error("workspace bytes are still present");
      },
    };
    try {
      const preparedResponse = await handleProjectFilesProxy(
        reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        deps,
      );
      const prepared = (await preparedResponse.json()) as Record<string, unknown>;
      const response = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...authorizedCommit(prepared, "delete"),
        }),
        deps,
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "PROJECT_FILE_MUTATION_CONFLICT" });
      expect(state.deletedAt).toBeNull();
      expect(state.operation?.consumed).toBe(false);
      expect(state.activity).toEqual([]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("compensates and finalizes a host mutation when the durable commit rejects authorization", async () => {
    const token = issueSandboxToken(
      "project-files-compensation",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    let compensated = 0;
    let finalized = 0;
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: (async ({ operation, target }) => ({
        filesystemProof: {
          kind: operation === "delete" ? "workspace_deleted" : "workspace_restored",
          workspacePath: target.workspacePath,
          sizeBytes: target.sizeBytes ?? undefined,
          sha256: target.sha256 ?? undefined,
          attestedBy: "host",
          beforeIdentity: { dev: "1", ino: "2" },
          afterState: "absent" as const,
        },
        async compensate() {
          compensated += 1;
        },
        async finalize() {
          finalized += 1;
        },
      })) satisfies ProjectFileWorkspaceMutator,
    };
    try {
      const preparedResponse = await handleProjectFilesProxy(
        reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        deps,
      );
      const prepared = (await preparedResponse.json()) as Record<string, unknown>;
      const commit = authorizedCommit(prepared, "delete");
      commit.receipt = "z".repeat(43);

      const response = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...commit,
        }),
        deps,
      );

      expect(response.status).toBe(403);
      expect(compensated).toBe(1);
      expect(finalized).toBe(1);
      expect(state.deletedAt).toBeNull();
      expect(state.operation?.consumed).toBe(false);
    } finally {
      revokeSandboxToken(token);
    }
  });

  // The receipt in every row below is genuine, so the commit gets past the
  // receipt-hash check and only the host's filesystem proof decides. One field
  // of that proof is wrong per row; a proof that does not describe the approved
  // file and outcome must never tombstone or revive it.
  type ProofTamper = (proof: ProjectFileMutationFilesystemProof) => ProjectFileMutationFilesystemProof;
  const proofCases: { operation: "delete" | "restore"; field: string; tamper: ProofTamper | null }[] = [
    { operation: "delete", field: "nothing (control)", tamper: null },
    { operation: "delete", field: "workspacePath", tamper: (p) => ({ ...p, workspacePath: "docs/other.txt" }) },
    { operation: "delete", field: "sizeBytes", tamper: (p) => ({ ...p, sizeBytes: FILE_BYTES.byteLength + 1 }) },
    { operation: "delete", field: "sha256", tamper: (p) => ({ ...p, sha256: "0".repeat(64) }) },
    { operation: "delete", field: "kind", tamper: (p) => ({ ...p, kind: "workspace_restored" }) },
    { operation: "delete", field: "afterState", tamper: (p) => ({ ...p, afterState: undefined }) },
    { operation: "delete", field: "attestedBy", tamper: (p) => ({ ...p, attestedBy: undefined }) },
    { operation: "restore", field: "nothing (control)", tamper: null },
    { operation: "restore", field: "sizeBytes", tamper: (p) => ({ ...p, sizeBytes: FILE_BYTES.byteLength + 1 }) },
    { operation: "restore", field: "sha256", tamper: (p) => ({ ...p, sha256: "0".repeat(64) }) },
    { operation: "restore", field: "kind", tamper: (p) => ({ ...p, kind: "workspace_deleted" }) },
    { operation: "restore", field: "afterIdentity", tamper: (p) => ({ ...p, afterIdentity: { dev: "1", ino: "x" } }) },
    { operation: "restore", field: "attestedBy", tamper: (p) => ({ ...p, attestedBy: undefined }) },
  ];
  for (const { operation, field, tamper } of proofCases) {
    const outcome = tamper ? "is refused" : "commits";
    test(`${operation} with a genuine receipt ${outcome} when the host proof changes ${field}`, async () => {
      const token = issueSandboxToken(
        `project-files-proof-${operation}-${field}`,
        RUN_ID,
        RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
        TURN_ID,
      );
      const initialDeletedAt = operation === "delete" ? null : DELETED_AT;
      const state: WorkspaceMutationState = { deletedAt: initialDeletedAt, activity: [] };
      let compensated = 0;
      const deps = {
        pool: workspaceMutationPool(state),
        storage: workspaceStorage,
        rateLimiter: allowRequests,
        mutateWorkspace: (async (input) => {
          const execution = await successfulHostMutation(input);
          return {
            ...execution,
            filesystemProof: tamper ? tamper(execution.filesystemProof) : execution.filesystemProof,
            async compensate() {
              compensated += 1;
            },
          };
        }) satisfies ProjectFileWorkspaceMutator,
      };
      const body =
        operation === "delete"
          ? (action: string) => fileFingerprint(action)
          : (action: string) => ({ action, file_id: FILE_ID, expected_deleted_at: DELETED_AT });
      const actions =
        operation === "delete"
          ? {
              prepare: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile,
              commit: PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile,
            }
          : {
              prepare: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareRestoreFile,
              commit: PROJECT_FILE_INTERNAL_ACTION_NAMES.commitRestoreFile,
            };
      try {
        const preparedResponse = await handleProjectFilesProxy(reqWith(token, body(actions.prepare)), deps);
        expect(preparedResponse.status).toBe(200);
        const prepared = (await preparedResponse.json()) as Record<string, unknown>;

        const response = await handleProjectFilesProxy(
          reqWith(token, { ...body(actions.commit), ...authorizedCommit(prepared, operation) }),
          deps,
        );

        if (!tamper) {
          expect(response.status).toBe(200);
          expect(state.deletedAt).toBe(operation === "delete" ? DELETED_AT : null);
          expect(state.operation?.consumed).toBe(true);
          expect(compensated).toBe(0);
          return;
        }
        expect(response.status).toBe(403);
        expect(state.deletedAt).toBe(initialDeletedAt);
        expect(state.operation?.consumed).toBe(false);
        expect(state.activity).toEqual([]);
        expect(compensated).toBe(1);
      } finally {
        revokeSandboxToken(token);
      }
    });
  }

  test("returns a hard failure when both durable commit and host compensation fail", async () => {
    const token = issueSandboxToken(
      "project-files-compensation-failure",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    let finalized = 0;
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: (async ({ operation, target }) => ({
        filesystemProof: {
          kind: operation === "delete" ? "workspace_deleted" : "workspace_restored",
          workspacePath: target.workspacePath,
          sizeBytes: target.sizeBytes ?? undefined,
          sha256: target.sha256 ?? undefined,
          attestedBy: "host",
          beforeIdentity: { dev: "1", ino: "2" },
          afterState: "absent" as const,
        },
        async compensate() {
          throw new Error("workspace rollback failed");
        },
        async finalize() {
          finalized += 1;
        },
      })) satisfies ProjectFileWorkspaceMutator,
    };
    try {
      const preparedResponse = await handleProjectFilesProxy(
        reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        deps,
      );
      const prepared = (await preparedResponse.json()) as Record<string, unknown>;
      const commit = authorizedCommit(prepared, "delete");
      commit.receipt = "z".repeat(43);

      const response = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...commit,
        }),
        deps,
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "project-file delete commit and compensation failed" });
      expect(finalized).toBe(1);
      expect(state.deletedAt).toBeNull();
      expect(state.operation?.consumed).toBe(false);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("does not turn a committed mutation into a retryable failure when temp cleanup fails", async () => {
    const token = issueSandboxToken(
      "project-files-cleanup-failure",
      RUN_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      mutateWorkspace: (async ({ operation, target }) => ({
        filesystemProof: {
          kind: operation === "delete" ? "workspace_deleted" : "workspace_restored",
          workspacePath: target.workspacePath,
          sizeBytes: target.sizeBytes ?? undefined,
          sha256: target.sha256 ?? undefined,
          attestedBy: "host",
          beforeIdentity: { dev: "1", ino: "2" },
          afterState: "absent" as const,
        },
        async compensate() {},
        async finalize() {
          throw new Error("temp cleanup failed");
        },
      })) satisfies ProjectFileWorkspaceMutator,
    };
    try {
      const preparedResponse = await handleProjectFilesProxy(
        reqWith(token, fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
        deps,
      );
      const prepared = (await preparedResponse.json()) as Record<string, unknown>;
      const response = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
          ...authorizedCommit(prepared, "delete"),
        }),
        deps,
      );

      expect(response.status).toBe(200);
      expect(state.deletedAt).toBe(DELETED_AT);
      expect(state.operation?.consumed).toBe(true);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects spoofed workspace authority on public delete and restore actions", async () => {
    const token = issueSandboxToken("project-files-workspace-denial", RUN_ID, undefined, TURN_ID);
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    const deps = { pool: workspaceMutationPool(state), storage: workspaceStorage, rateLimiter: allowRequests };
    try {
      const deniedDelete = await handleProjectFilesProxy(
        reqWith(token, {
          ...fileFingerprint(PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFile),
          descriptor_bound: true,
          workspace_authority: "trusted",
        }),
        deps,
      );
      expect(deniedDelete.status).toBe(409);
      expect(await deniedDelete.json()).toMatchObject({ code: "PROJECT_FILE_WORKSPACE_CLIENT_REQUIRED" });
      expect(state).toEqual({ deletedAt: null, activity: [] });

      state.deletedAt = DELETED_AT;
      const deniedRestore = await handleProjectFilesProxy(
        reqWith(token, {
          action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFile,
          file_id: FILE_ID,
          expected_deleted_at: DELETED_AT,
          descriptor_bound: true,
          workspace_authority: "trusted",
        }),
        deps,
      );
      expect(deniedRestore.status).toBe(409);
      expect(await deniedRestore.json()).toMatchObject({ code: "PROJECT_FILE_WORKSPACE_CLIENT_REQUIRED" });
      expect(state).toEqual({ deletedAt: DELETED_AT, activity: [] });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("persistent runtime token verifies the independently supplied session scope", async () => {
    let seenAudience = "";
    let seenSessionId = "";
    const res = await handleProjectFilesProxy(
      reqWith("rt_project_files", { action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects }),
      {
        pool: fakePool((sessionId) => expect(sessionId).toBe(RUN_ID)),
        rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        verifyRuntimeToken: async (input) => {
          seenAudience = input.audience;
          seenSessionId = input.sessionId;
          return {
            ok: true,
            tokenId: "99999999-aaaa-4bbb-8ccc-dddddddddddd",
            serverId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            teamId: TEAM_ID,
            projectId: CURRENT_PROJECT_ID,
            sessionId: RUN_ID,
            turnId: TURN_ID,
          };
        },
      },
    );
    expect(res.status).toBe(200);
    // Project Files intentionally shares the existing templates.rag capability
    // token; adding a new audience is a separate wire/API contract change.
    expect(seenAudience).toBe("templates.rag");
    expect(seenSessionId).toBe(RUN_ID);
  });

  test("persistent runtime workspace mutation fails closed without a typed host mutator", async () => {
    const state: WorkspaceMutationState = { deletedAt: null, activity: [] };
    const deps = {
      pool: workspaceMutationPool(state),
      storage: workspaceStorage,
      rateLimiter: allowRequests,
      verifyRuntimeToken: async () => ({
        ok: true as const,
        tokenId: "99999999-aaaa-4bbb-8ccc-dddddddddddd",
        serverId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        teamId: TEAM_ID,
        projectId: CURRENT_PROJECT_ID,
        sessionId: RUN_ID,
        turnId: TURN_ID,
      }),
      mutateWorkspace: (async ({ runtimeServerId }) => {
        expect(runtimeServerId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
        throw new ProjectFileWorkspaceVerificationUnavailableError();
      }) satisfies ProjectFileWorkspaceMutator,
    };

    const preparedResponse = await handleProjectFilesProxy(
      reqWith("rt_project_files_mutation", fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile)),
      deps,
    );
    expect(preparedResponse.status).toBe(200);
    const prepared = (await preparedResponse.json()) as Record<string, unknown>;
    const response = await handleProjectFilesProxy(
      reqWith("rt_project_files_mutation", {
        ...fileFingerprint(PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile),
        ...authorizedCommit(prepared, "delete"),
      }),
      deps,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PROJECT_FILE_WORKSPACE_VERIFICATION_UNAVAILABLE" });
    expect(state.deletedAt).toBeNull();
    expect(state.operation?.consumed).toBe(false);
  });

  test("persistent runtime token without an independent session header is rejected before verification", async () => {
    let verifierCalled = false;
    const res = await handleProjectFilesProxy(
      new Request(`https://worker.example.com${PROJECT_FILES_PROXY_PREFIX}`, {
        method: "POST",
        headers: { Authorization: "Bearer rt_project_files", "Content-Type": "application/json" },
        body: JSON.stringify({ action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects }),
      }),
      {
        pool: fakePool(),
        verifyRuntimeToken: async () => {
          verifierCalled = true;
          return { ok: false, reason: "scope_mismatch" };
        },
      },
    );
    expect(res.status).toBe(401);
    expect(verifierCalled).toBe(false);
  });
});
