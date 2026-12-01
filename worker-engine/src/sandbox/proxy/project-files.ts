// Host RPC endpoint for in-sandbox project-file sync tools. The sandbox never
// receives DB credentials or storage keys; it sends a scoped broker request and
// receives only authorized project/file metadata or selected file bytes.

import { maxWorkspaceSyncFileBytes } from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  authorizePreparedProjectFileMutation,
  commitProjectFileDeleteForAgent,
  commitProjectFileRestoreForAgent,
  createProjectFolderForAgent,
  deleteProjectFolderForAgent,
  descriptorBoundSandboxBrokerProjectFileCommitter,
  type HostProjectFileWorkspaceMutationExecution,
  listDeletedProjectFilesPageForAgent,
  listProjectTreeForAgent,
  moveProjectFilesForAgent,
  moveProjectFolderForAgent,
  type PreparedProjectFileMutation,
  ProjectFileWorkspaceVerificationUnavailableError,
  prepareProjectFileDeleteForAgent,
  prepareProjectFileRestoreForAgent,
  renameProjectItemForAgent,
  requireDurableOnlyProjectFileMutation,
  restoreProjectFolderForAgent,
} from "@/project-files/agent-project-file-organize.ts";
import {
  listAvailableProjectsForAgent,
  listProjectFilesForAgent,
  loadProjectFileSyncScope,
  type ProjectFileSyncScope,
  prepareProjectFileCopiesForAgent,
  serializePreparedCopiesForBroker,
} from "@/project-files/agent-project-file-sync.ts";
import {
  isProjectFileBrokerAction,
  isProjectFileInternalAction,
  PROJECT_FILE_INTERNAL_ACTION_NAMES,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  PROJECT_FILE_SYNC_TOOL_NAMES,
  PROJECT_FILES_PROXY_PREFIX,
} from "@/project-files/agent-project-file-sync-contract.ts";
import { mutateProjectFileOnDrive } from "@/project-files/drive-file-mutation.ts";
import { openFilesWrite, resolveFolderChildDrivePath } from "@/project-files/drive-write-through.ts";
import { ProjectFileMutationError } from "@/project-files/file-restore-conflict.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
  RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { projectWorkspaceFilesMutationFenceError } from "@/workspace-rollout/workspace-project-rollout-state.ts";
import { recordBroker5xx } from "../metrics.ts";
import type { IdentifyBrokerRequest } from "./broker-request-log.ts";
import { runtimeProxySessionIdFromRequest, type VerifyRuntimeProxyToken } from "./handler.ts";
import { handleProjectFileStream, PROJECT_FILE_STREAM_ACTION } from "./project-file-stream.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import { settleBeforeClientGivesUp, stillCompletingBody } from "./still-completing.ts";
import { isSandboxTokenRevoked, validateSandboxTokenWithScope } from "./tokens.ts";

const log = createLogger("project-files-proxy");
const BEARER_RE = /^Bearer\s+(.+)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProjectFilesProxyDeps {
  pool: PgPool;
  /** Reports the verified caller and its parsed action to `observeBrokerRequest`. */
  identifyRequest?: IdentifyBrokerRequest;
  storage?: StorageDriver;
  rateLimiter?: ProxyRateLimiter;
  verifyRuntimeToken?: VerifyRuntimeProxyToken;
  mutateWorkspace?: ProjectFileWorkspaceMutator;
  /** How long a folder delete or restore may run before the agent is told it is still completing. */
  stillCompletingAfterMs?: number;
  /** Folder delete/restore; tests replace the database-backed pair. */
  folderTree?: { delete: typeof deleteProjectFolderForAgent; restore: typeof restoreProjectFolderForAgent };
}

export type ProjectFileWorkspaceMutator = (input: {
  sandboxName: string;
  runtimeServerId: string | null;
  scope: ProjectFileSyncScope;
  operation: "delete" | "restore";
  target: PreparedProjectFileMutation;
  content: Buffer;
}) => Promise<HostProjectFileWorkspaceMutationExecution>;

export interface ProjectFilesProxyBody {
  action: string;
  sourceProjectId?: string;
  fileIds?: string[];
  query?: string;
  kind?: string;
  id?: string;
  name?: string;
  parentFolderId?: string | null;
  destinationFolderId?: string | null;
  fileId?: string;
  folderId?: string;
  limit?: number;
  cursor?: string;
  destinationDir?: string;
  sizeBytes?: number | null;
  sha256?: string | null;
  currentVersion?: number | null;
  expectedDeletedAt?: string;
  /** delete_folder's inspected folder fingerprint. */
  fingerprint?: string;
  operationId?: string;
  receipt?: string;
}

export function parseProjectFilesProxyBody(raw: unknown): ProjectFilesProxyBody | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (!isProjectFileBrokerAction(b.action)) {
    return null;
  }
  const sourceProjectId =
    typeof b.source_project_id === "string" && UUID_RE.test(b.source_project_id) ? b.source_project_id : undefined;
  const fileIds = Array.isArray(b.file_ids)
    ? b.file_ids.filter((item): item is string => typeof item === "string" && UUID_RE.test(item)).slice(0, 20)
    : undefined;
  const query = typeof b.query === "string" ? b.query.slice(0, 200) : undefined;
  const kind = typeof b.kind === "string" ? b.kind.slice(0, 40) : undefined;
  const limit = typeof b.limit === "number" && Number.isFinite(b.limit) ? Math.floor(b.limit) : undefined;
  const cursor = typeof b.cursor === "string" && b.cursor.length <= 500 ? b.cursor : undefined;
  const destinationDir = typeof b.destination_dir === "string" ? b.destination_dir.slice(0, 200) : undefined;
  const id = typeof b.id === "string" && UUID_RE.test(b.id) ? b.id : undefined;
  const name = typeof b.name === "string" ? b.name.slice(0, 240) : undefined;
  const parentFolderId =
    typeof b.parent_folder_id === "string" && UUID_RE.test(b.parent_folder_id)
      ? b.parent_folder_id
      : b.parent_folder_id === null
        ? null
        : undefined;
  const destinationFolderId =
    typeof b.destination_folder_id === "string" && UUID_RE.test(b.destination_folder_id)
      ? b.destination_folder_id
      : b.destination_folder_id === null
        ? null
        : undefined;
  const fileId = typeof b.file_id === "string" && UUID_RE.test(b.file_id) ? b.file_id : undefined;
  const folderId = typeof b.folder_id === "string" && UUID_RE.test(b.folder_id) ? b.folder_id : undefined;
  const sizeBytes =
    b.size_bytes === null
      ? null
      : typeof b.size_bytes === "number" && Number.isSafeInteger(b.size_bytes) && b.size_bytes >= 0
        ? b.size_bytes
        : undefined;
  const sha256 =
    b.sha256 === null ? null : typeof b.sha256 === "string" && /^[a-f0-9]{64}$/i.test(b.sha256) ? b.sha256 : undefined;
  const currentVersion =
    b.current_version === null
      ? null
      : typeof b.current_version === "number" && Number.isSafeInteger(b.current_version) && b.current_version > 0
        ? b.current_version
        : undefined;
  const expectedDeletedAt =
    typeof b.expected_deleted_at === "string" && b.expected_deleted_at.length <= 80 ? b.expected_deleted_at : undefined;
  const fingerprint =
    typeof b.fingerprint === "string" && /^[a-f0-9]{64}$/.test(b.fingerprint) ? b.fingerprint : undefined;
  const operationId = typeof b.operation_id === "string" && UUID_RE.test(b.operation_id) ? b.operation_id : undefined;
  const receipt = typeof b.receipt === "string" && /^[A-Za-z0-9_-]{40,80}$/.test(b.receipt) ? b.receipt : undefined;
  return {
    action: b.action,
    sourceProjectId,
    fileIds,
    query,
    kind,
    id,
    name,
    parentFolderId,
    destinationFolderId,
    fileId,
    folderId,
    limit,
    cursor,
    destinationDir,
    sizeBytes,
    sha256,
    currentVersion,
    expectedDeletedAt,
    fingerprint,
    operationId,
    receipt,
  };
}

function json(obj: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export async function handleProjectFilesProxy(req: Request, deps: ProjectFilesProxyDeps): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if ((body as { action?: unknown } | null)?.action === PROJECT_FILE_STREAM_ACTION) {
    return handleProjectFileStream(BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null, deps);
  }
  const parsed = parseProjectFilesProxyBody(body);
  if (!parsed) return json({ error: "invalid request" }, 400);
  const internalAction = isProjectFileInternalAction(parsed.action);

  const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
  if (!token) return json({ error: "missing token" }, 401);

  let sandboxName: string;
  let runtimeServerId: string | null = null;
  let sessionScope: string;
  let turnScope: string;
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    // Avoid a new runtime-token audience and schema migration in this feature
    // slice. DO runtimes can still use existing seeded project files; this
    // brokered cross-project copy is enabled for Vercel sbx_ tokens.
    const expectedSessionId = runtimeProxySessionIdFromRequest(req);
    if (!deps.verifyRuntimeToken || !expectedSessionId) return json({ error: "invalid token" }, 401);
    const verified = await deps.verifyRuntimeToken({
      token,
      audience: internalAction ? RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION : RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG,
      sessionId: expectedSessionId,
    });
    if (!verified.ok) return json({ error: "invalid token" }, 401);
    runtimeServerId = verified.serverId;
    sandboxName = runtimeServerName(verified.serverId);
    sessionScope = verified.sessionId ?? "";
    turnScope = verified.turnId ?? "";
  } else {
    const validated = validateSandboxTokenWithScope(
      token,
      internalAction ? RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION : undefined,
    );
    if (!validated) return json({ error: "invalid token" }, 401);
    if (await isSandboxTokenRevoked(token)) return json({ error: "token revoked" }, 401);
    sandboxName = validated.sandboxName;
    sessionScope = validated.runScope;
    turnScope = validated.turnScope ?? "";
  }
  if (!UUID_RE.test(sessionScope)) return json({ error: "token not scoped to a session" }, 403);
  // The tools act as the person who sent this turn, so a token without a turn has no one to act for.
  if (!UUID_RE.test(turnScope)) return json({ error: "token not scoped to a turn" }, 403);
  deps.identifyRequest?.({ action: parsed.action, sessionId: sessionScope, turnId: turnScope, sandbox: sandboxName });

  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(sandboxName, sessionScope));
  if (!decision.allowed) {
    return json({ error: "rate limit exceeded" }, 429, {
      "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)),
    });
  }

  try {
    const scope = await loadProjectFileSyncScope(deps.pool, { sessionId: sessionScope, messageId: turnScope });
    if (parsed.action === PROJECT_FILE_SYNC_TOOL_NAMES.listProjects) {
      return json({ projects: await listAvailableProjectsForAgent(deps.pool, scope, parsed) }, 200);
    }
    if (parsed.action === PROJECT_FILE_SYNC_TOOL_NAMES.listFiles) {
      if (!parsed.sourceProjectId) return json({ error: "source_project_id required" }, 400);
      return json(
        {
          files: await listProjectFilesForAgent(deps.pool, scope, {
            sourceProjectId: parsed.sourceProjectId,
            query: parsed.query,
            kind: parsed.kind,
            limit: parsed.limit,
          }),
        },
        200,
      );
    }
    if (parsed.action === PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles) {
      if (!parsed.sourceProjectId) return json({ error: "source_project_id required" }, 400);
      if (!parsed.fileIds || parsed.fileIds.length === 0) return json({ error: "file_ids required" }, 400);
      const prepared = await prepareProjectFileCopiesForAgent(deps.pool, scope, {
        sourceProjectId: parsed.sourceProjectId,
        fileIds: parsed.fileIds,
        destinationDir: parsed.destinationDir,
        storage: deps.storage ?? getStorageDriver(),
      });
      return json({ files: serializePreparedCopiesForBroker(prepared.files), skipped: prepared.skipped }, 200);
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree) {
      return json(await listProjectTreeForAgent(deps.pool, scope), 200);
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles) {
      return json(await listDeletedProjectFilesPageForAgent(deps.pool, scope, parsed), 200);
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder) {
      if (!parsed.name) return json({ error: "name required" }, 400);
      await using filesWrite = await openFilesWrite(scope.projectId);
      const drive = filesWrite.drive;
      return json(
        await createProjectFolderForAgent(deps.pool, scope, {
          name: parsed.name,
          parentFolderId: parsed.parentFolderId,
          applyOnDrive: drive
            ? async (folder) => {
                const path = await resolveFolderChildDrivePath(
                  deps.pool,
                  folder.projectId,
                  folder.parentFolderId,
                  folder.name,
                );
                await drive.apply([{ kind: "make_directory", path }]);
              }
            : undefined,
        }),
        200,
      );
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles) {
      if (!parsed.fileIds || parsed.fileIds.length === 0) return json({ error: "file_ids required" }, 400);
      return json(
        await moveProjectFilesForAgent(deps.pool, scope, {
          fileIds: parsed.fileIds,
          destinationFolderId: parsed.destinationFolderId,
        }),
        200,
      );
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder) {
      if (!parsed.folderId) return json({ error: "folder_id required" }, 400);
      return json(
        await moveProjectFolderForAgent(deps.pool, scope, {
          folderId: parsed.folderId,
          destinationFolderId: parsed.destinationFolderId,
        }),
        200,
      );
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem) {
      if ((parsed.kind !== "file" && parsed.kind !== "folder") || !parsed.id || !parsed.name) {
        return json({ error: "kind, id, and name required" }, 400);
      }
      return json(
        await renameProjectItemForAgent(deps.pool, scope, {
          kind: parsed.kind,
          id: parsed.id,
          name: parsed.name,
        }),
        200,
      );
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFile) {
      const fingerprint = parseFingerprint(parsed);
      if (!fingerprint) return json({ error: "complete inspected fingerprint required" }, 400);
      const prepared = await prepareProjectFileDeleteForAgent(deps.pool, scope, fingerprint);
      requireDurableOnlyProjectFileMutation(prepared);
      return json(await commitProjectFileDeleteForAgent(deps.pool, scope, fingerprint), 200);
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFile) {
      if (!parsed.fileId || !parsed.expectedDeletedAt) {
        return json({ error: "file_id and expected_deleted_at required" }, 400);
      }
      const input = {
        fileId: parsed.fileId,
        expectedDeletedAt: parsed.expectedDeletedAt,
      };
      const prepared = await prepareProjectFileRestoreForAgent(deps.pool, scope, input);
      requireDurableOnlyProjectFileMutation(prepared);
      const restored = await commitProjectFileRestoreForAgent(deps.pool, scope, input);
      return json({ ...serializePreparedMutation(restored), restored: true }, 200);
    }
    if (parsed.action === PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile) {
      const fingerprint = parseFingerprint(parsed);
      if (!fingerprint) return json({ error: "complete inspected fingerprint required" }, 400);
      const prepared = await prepareProjectFileDeleteForAgent(deps.pool, scope, fingerprint);
      const authorization = await authorizePreparedProjectFileMutation(deps.pool, scope, "delete", prepared);
      return json({ ...serializePreparedMutation(prepared), authorization }, 200);
    }
    if (parsed.action === PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile) {
      const fingerprint = parseFingerprint(parsed);
      if (!fingerprint) return json({ error: "complete inspected fingerprint required" }, 400);
      const authorization = parseMutationAuthorization(parsed);
      if (!authorization) return json({ error: "one-shot mutation authorization required" }, 400);
      const target = await prepareProjectFileDeleteForAgent(deps.pool, scope, fingerprint);
      if (!target.workspacePath) {
        const committed = await descriptorBoundSandboxBrokerProjectFileCommitter.commitDelete(
          deps.pool,
          scope,
          fingerprint,
          { authorization, filesystemProof: { kind: "durable_only", workspacePath: null } },
        );
        return json(committed, 200);
      }
      await using filesWrite = await openFilesWrite(scope.projectId);
      const drive = filesWrite.drive;
      let execution: HostProjectFileWorkspaceMutationExecution;
      try {
        execution = drive
          ? await mutateProjectFileOnDrive(drive, "delete", target)
          : await mutateHostWorkspace(deps, { sandboxName, runtimeServerId, scope, operation: "delete", target });
      } catch (error) {
        if (error instanceof ProjectFileWorkspaceVerificationUnavailableError) throw error;
        if (drive && error instanceof WorkerError) throw error;
        throw new ProjectFileMutationError("stale_fingerprint", "workspace file changed before host deletion");
      }
      try {
        const committed = await descriptorBoundSandboxBrokerProjectFileCommitter.commitDelete(
          deps.pool,
          scope,
          fingerprint,
          { authorization, filesystemProof: execution.filesystemProof },
        );
        return json(committed, 200);
      } catch (error) {
        try {
          await execution.compensate();
        } catch (compensationError) {
          throw new AggregateError([error, compensationError], "project-file delete commit and compensation failed");
        }
        throw error;
      } finally {
        await execution.finalize().catch((error) => {
          log.warn("project-file mutation cleanup failed", { sandbox: sandboxName, error: String(error) });
        });
      }
    }
    if (parsed.action === PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareRestoreFile) {
      if (!parsed.fileId || !parsed.expectedDeletedAt) {
        return json({ error: "file_id and expected_deleted_at required" }, 400);
      }
      const prepared = await prepareProjectFileRestoreForAgent(deps.pool, scope, {
        fileId: parsed.fileId,
        expectedDeletedAt: parsed.expectedDeletedAt,
      });
      const authorization = await authorizePreparedProjectFileMutation(deps.pool, scope, "restore", prepared);
      if (!prepared.storagePath || prepared.sizeBytes === null) {
        return json({ error: "durable_version_unavailable" }, 409);
      }
      if (!prepared.workspacePath) {
        return json({ ...serializePreparedMutation(prepared), authorization }, 200);
      }
      const maxBytes = maxWorkspaceSyncFileBytes({
        path: prepared.workspacePath,
        mimeType: prepared.mimeType ?? "",
      });
      if (prepared.sizeBytes > maxBytes) {
        return json({ error: "durable_version_unavailable", reason: "workspace_sync_limit" }, 409);
      }
      const content = await readStorageBytes(
        deps.storage ?? getStorageDriver(),
        prepared.storagePath,
        prepared.sizeBytes,
      );
      return json(
        {
          ...serializePreparedMutation(prepared),
          authorization,
          contentBase64: Buffer.from(content).toString("base64"),
        },
        200,
      );
    }
    if (parsed.action === PROJECT_FILE_INTERNAL_ACTION_NAMES.commitRestoreFile) {
      if (!parsed.fileId || !parsed.expectedDeletedAt) {
        return json({ error: "file_id and expected_deleted_at required" }, 400);
      }
      const authorization = parseMutationAuthorization(parsed);
      if (!authorization) return json({ error: "one-shot mutation authorization required" }, 400);
      const target = await prepareProjectFileRestoreForAgent(deps.pool, scope, {
        fileId: parsed.fileId,
        expectedDeletedAt: parsed.expectedDeletedAt,
      });
      if (!target.workspacePath) {
        const restored = await descriptorBoundSandboxBrokerProjectFileCommitter.commitRestore(
          deps.pool,
          scope,
          {
            fileId: parsed.fileId,
            expectedDeletedAt: parsed.expectedDeletedAt,
          },
          { authorization, filesystemProof: { kind: "durable_only", workspacePath: null } },
        );
        return json({ ...serializePreparedMutation(restored), restored: true }, 200);
      }
      await using filesWrite = await openFilesWrite(scope.projectId);
      const drive = filesWrite.drive;
      let execution: HostProjectFileWorkspaceMutationExecution;
      try {
        execution = drive
          ? await mutateProjectFileOnDrive(drive, "restore", target)
          : await mutateHostWorkspace(deps, { sandboxName, runtimeServerId, scope, operation: "restore", target });
      } catch (error) {
        if (error instanceof ProjectFileWorkspaceVerificationUnavailableError) throw error;
        if (drive && error instanceof WorkerError) throw error;
        throw new ProjectFileMutationError("stale_fingerprint", "workspace path changed before host restore");
      }
      try {
        const restored = await descriptorBoundSandboxBrokerProjectFileCommitter.commitRestore(
          deps.pool,
          scope,
          {
            fileId: parsed.fileId,
            expectedDeletedAt: parsed.expectedDeletedAt,
          },
          { authorization, filesystemProof: execution.filesystemProof },
        );
        return json({ ...serializePreparedMutation(restored), restored: true }, 200);
      } catch (error) {
        try {
          await execution.compensate();
        } catch (compensationError) {
          throw new AggregateError([error, compensationError], "project-file restore commit and compensation failed");
        }
        throw error;
      } finally {
        await execution.finalize().catch((error) => {
          log.warn("project-file mutation cleanup failed", { sandbox: sandboxName, error: String(error) });
        });
      }
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder) {
      if (!parsed.folderId || !parsed.fingerprint) return json({ error: "folder_id and fingerprint required" }, 400);
      const { folderId, fingerprint } = parsed;
      return await answerFolderChange(deps, sandboxName, parsed.action, "deleting", "gone", async () => {
        await using filesWrite = await openFilesWrite(scope.projectId);
        return await (deps.folderTree?.delete ?? deleteProjectFolderForAgent)(deps.pool, scope, {
          folderId,
          expectedFingerprint: fingerprint,
          drive: filesWrite.drive,
        });
      });
    }
    if (parsed.action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder) {
      if (!parsed.folderId || !parsed.expectedDeletedAt) {
        return json({ error: "folder_id and expected_deleted_at required" }, 400);
      }
      const { folderId, expectedDeletedAt } = parsed;
      return await answerFolderChange(deps, sandboxName, parsed.action, "restoring", "back", async () => {
        await using filesWrite = await openFilesWrite(scope.projectId);
        return await (deps.folderTree?.restore ?? restoreProjectFolderForAgent)(deps.pool, scope, {
          folderId,
          expectedDeletedAt,
          drive: filesWrite.drive,
        });
      });
    }
    return json({ error: "invalid action" }, 400);
  } catch (err) {
    // A compensation failure is the worst outcome this route can produce — the
    // workspace bytes are gone and the durable row survived — yet `String(err)`
    // renders an AggregateError as just its summary, dropping both the commit
    // error and the compensation error. Unpack them so the one case an operator
    // must reconcile by hand is the one that leaves a usable trail.
    log.warn("project files proxy failed", {
      sandbox: sandboxName,
      error: String(err),
      ...(err instanceof AggregateError
        ? { aggregate_errors: err.errors.map((cause) => String(cause)), file_id: parsed.fileId ?? null }
        : {}),
    });
    const fenced = projectWorkspaceFilesMutationFenceError(err);
    if (fenced) return json(fenced.toJSON(), fenced.statusCode);
    if (err instanceof WorkerError) return json(err.toJSON(), err.statusCode);
    recordBroker5xx({ route: PROJECT_FILES_PROXY_PREFIX, sandbox: sandboxName, status: 500 });
    return json({ error: err instanceof Error ? err.message : "project_files_failed" }, 500);
  }
}

/**
 * A folder delete or restore holds the project's file lock and changes the
 * project computer, which can outlast the agent client's 60 s wait. Past the
 * still-completing window the agent is told the change is still running and
 * how to see when it lands; the Files write is released only when it settles.
 */
async function answerFolderChange(
  deps: ProjectFilesProxyDeps,
  sandboxName: string,
  action: string,
  verb: "deleting" | "restoring",
  settledState: "gone" | "back",
  change: () => Promise<unknown>,
): Promise<Response> {
  const outcome = await settleBeforeClientGivesUp(
    change(),
    (error) => {
      if (error)
        log.warn("project files proxy failed", { sandbox: sandboxName, action, late: true, error: String(error) });
      else
        log.info("project folder change finished after the agent was told it was still completing", {
          sandbox: sandboxName,
          action,
        });
    },
    deps.stillCompletingAfterMs,
  );
  if (outcome.done) return json(outcome.value, 200);
  return json(
    stillCompletingBody(
      action,
      outcome.startedAt,
      `Studio is still ${verb} this folder; it was not refused, so do not call ${action} again. Call ${PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree} in about a minute: the folder is ${settledState} once the change finished.`,
    ),
    202,
  );
}

/** The host-tree mutation for a project that is not on its project VM (unchanged behavior). */
async function mutateHostWorkspace(
  deps: ProjectFilesProxyDeps,
  input: Omit<Parameters<ProjectFileWorkspaceMutator>[0], "content">,
): Promise<HostProjectFileWorkspaceMutationExecution> {
  const { target } = input;
  if (!target.storagePath || target.sizeBytes === null || !target.sha256 || !deps.mutateWorkspace) {
    throw new ProjectFileWorkspaceVerificationUnavailableError();
  }
  const content = Buffer.from(
    await readStorageBytes(deps.storage ?? getStorageDriver(), target.storagePath, target.sizeBytes),
  );
  return deps.mutateWorkspace({ ...input, content });
}

function parseMutationAuthorization(parsed: ProjectFilesProxyBody) {
  if (!parsed.operationId || !parsed.receipt) return null;
  return { operationId: parsed.operationId, receipt: parsed.receipt };
}

function parseFingerprint(parsed: ProjectFilesProxyBody) {
  if (
    !parsed.fileId ||
    !parsed.name ||
    parsed.sizeBytes === undefined ||
    parsed.sha256 === undefined ||
    parsed.currentVersion === undefined
  ) {
    return null;
  }
  return {
    fileId: parsed.fileId,
    name: parsed.name,
    sizeBytes: parsed.sizeBytes,
    sha256: parsed.sha256,
    currentVersion: parsed.currentVersion,
  };
}

function serializePreparedMutation(prepared: {
  fileId: string;
  parentFolderId: string | null;
  name: string;
  sizeBytes: number | null;
  sha256: string | null;
  currentVersion: number | null;
  workspacePath: string | null;
  deletedAt: string | null;
}) {
  return {
    fileId: prepared.fileId,
    parentFolderId: prepared.parentFolderId,
    name: prepared.name,
    sizeBytes: prepared.sizeBytes,
    sha256: prepared.sha256,
    currentVersion: prepared.currentVersion,
    workspacePath: prepared.workspacePath,
    deletedAt: prepared.deletedAt,
  };
}

async function readStorageBytes(storage: StorageDriver, path: string, expectedSize: number): Promise<Uint8Array> {
  const stream = await storage.getStream(path);
  const reader = stream.getReader();
  const result = new Uint8Array(expectedSize);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > expectedSize) throw new Error("durable version length mismatch");
      result.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== expectedSize) throw new Error("durable version length mismatch");
  return result;
}
