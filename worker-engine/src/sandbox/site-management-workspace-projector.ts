import type { Sandbox } from "@vercel/sandbox";
import { projectWorkspaceFileBytes } from "@/agent/site-management-workspace-projector.ts";
import { detectMime } from "@/agent/workspace.ts";
import { maxWorkspaceFileBytes } from "@/agent/workspace-file-limits.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { runnerSupportsFilesystemPolicyAuthority } from "@/runtime/runner-bootstrap.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import {
  isRunnerRuntimeProvider,
  RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import {
  readRunningVercelProjectWorkspaceFile,
  VERCEL_PROJECT_FILE_READ_MAX_BYTES,
  VercelWorkspaceReadTimeoutError,
} from "@/sandbox/backends/vercel.ts";
import { shareVercelChatProjectFolder } from "@/sandbox/backends/vercel-chat-command.ts";
import {
  RUNNER_PROJECT_FILE_READ_MAX_BYTES,
  RunnerProjectFileReadError,
  RunnerRpcClient,
  RunnerRpcError,
  type RunnerRpcTransport,
} from "@/sandbox/digitalocean/runner-rpc.ts";
import { parseProjectDrivePath } from "@/sandbox/project-drive-access.ts";
import { projectVmDriveRoot } from "@/sandbox/project-vm-drive-access.ts";
import { projectVmName } from "@/sandbox/project-vm-name.ts";
import { getRunningProjectVm } from "@/sandbox/vercel-project-vm.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import {
  type WorkspaceCaptureRefusal,
  WorkspaceCaptureRefusedError,
  type WorkspaceCaptureUnsafeKind,
} from "@/tools/project-files-workspace-attestor.ts";

const SITE_MANAGEMENT_RUNNER_TOKEN_TTL_MS = 60_000;
// Remote site projection buffers base64/SDK responses and is not the bridge +
// workspace-sync output path; both remote transports retain 100 MiB.
export const SITE_MANAGEMENT_REMOTE_PROJECTION_MAX_BYTES = Math.min(
  RUNNER_PROJECT_FILE_READ_MAX_BYTES,
  VERCEL_PROJECT_FILE_READ_MAX_BYTES,
);

export type SiteManagementWorkspaceProjector = (input: {
  pool: PgPool;
  sandboxName: string;
  runtimeServerId: string | null;
  scope: ProjectFileSyncScope & { projectId: string };
  path: string;
}) => Promise<Uint8Array | void>;

interface SiteManagementWorkspaceProjectorDeps {
  runtimeServerStore?: Pick<RuntimeServerStore, "getServer" | "getActiveAttachmentForServer">;
  runtimeTokenStore?: Pick<RuntimeTokenStore, "issue" | "revoke">;
  runtimeRunnerTransport?: RunnerRpcTransport;
  readVercelFile?: typeof readRunningVercelProjectWorkspaceFile;
  projectBytes?: typeof projectWorkspaceFileBytes;
  createRunnerClient?: (input: {
    runnerUrl: string;
    token: string;
    transport: RunnerRpcTransport | undefined;
  }) => Pick<RunnerRpcClient, "readProjectFile">;
}

function projectionUnavailable(message: string): WorkerError {
  return new WorkerError(message, "SITE_MANAGEMENT_WORKSPACE_PROJECTION_UNAVAILABLE", 503);
}

/** A workspace file read whose machine did not answer in time; its message is written for the agent. */
export const WORKSPACE_FILE_READ_TIMED_OUT_CODE = "WORKSPACE_FILE_READ_TIMED_OUT";

/** The read bound of one file, by its type: the Files limit, capped by what a remote read can carry. */
function workspaceFileReadMaxBytes(path: string): number {
  return Math.min(
    maxWorkspaceFileBytes({ path, mimeType: detectMime(path) }),
    SITE_MANAGEMENT_REMOTE_PROJECTION_MAX_BYTES,
  );
}

const MB = 1024 * 1024;
const UNSAFE_FILE_WORDING: Record<WorkspaceCaptureUnsafeKind, string> = {
  symlink: "is a symbolic link",
  hardlink: "is a hard link (it shares its contents with another file name)",
  not_regular: "is not a regular file",
};

/**
 * What the agent reads when the chat's computer will not hand over a file
 * Studio needs (a site page or a file it links, a Trends page). Only the agent
 * can change the file, so it is a 400 naming the file, the cause and the one
 * fix, never the opaque 500 both runtimes used to end in.
 */
function workspaceFileRefusedError(path: string, refusal: WorkspaceCaptureRefusal): ValidationError {
  if (refusal.reason === "oversized") {
    const limitMb = Math.round(workspaceFileReadMaxBytes(path) / MB);
    const size = refusal.sizeBytes === undefined ? "" : ` (${(refusal.sizeBytes / MB).toFixed(1)} MB)`;
    return new ValidationError(
      `${path}${size} is over the ${limitMb} MB limit for one file Studio reads from this chat's computer, so nothing was published or submitted. Make it smaller, split an archive into parts under ${limitMb} MB, or remove the link to it, then try again.`,
    );
  }
  const cause = refusal.unsafeKind
    ? UNSAFE_FILE_WORDING[refusal.unsafeKind]
    : "is a symbolic link, a hard link, or not a regular file";
  return new ValidationError(
    `${path} ${cause}. Studio reads only regular files from this chat's computer, so nothing was published or submitted. Replace it with a regular copy of the file, then try again.`,
  );
}

/** A file read that ran out of time: the machine, not the file, is the problem, so it stays a retryable 503. */
function workspaceFileReadTimedOutError(path: string, timeout: Error): WorkerError {
  const error = new WorkerError(
    `Studio could not read ${path} from this chat's computer because the computer did not answer in time, so nothing was published or submitted. Nothing is wrong with the file: try again in a minute, and if it fails the same way, tell the user this is unavailable for now.`,
    WORKSPACE_FILE_READ_TIMED_OUT_CODE,
    503,
  );
  // Which step ran out of time stays in the log; the agent reads only the message above.
  error.cause = timeout;
  return error;
}

function workspaceFileReadError(path: string, error: unknown): unknown {
  if (error instanceof WorkspaceCaptureRefusedError) return workspaceFileRefusedError(path, error.refusal);
  // The runner reports a size refusal without the size. Its "unsafe" is left as
  // it was: it also covers a missing folder and a dot-folder path, so it cannot
  // honestly be named a link.
  if (error instanceof RunnerProjectFileReadError && error.reason === "oversized") {
    return workspaceFileRefusedError(path, { reason: "oversized" });
  }
  if (error instanceof VercelWorkspaceReadTimeoutError) return workspaceFileReadTimedOutError(path, error);
  if (error instanceof RunnerRpcError && error.code === "timeout") return workspaceFileReadTimedOutError(path, error);
  return error;
}

async function readRuntimeServerWorkspaceFile(
  deps: SiteManagementWorkspaceProjectorDeps,
  input: Parameters<SiteManagementWorkspaceProjector>[0] & { runtimeServerId: string },
): Promise<Buffer> {
  const { runtimeServerStore, runtimeTokenStore } = deps;
  if (!runtimeServerStore || !runtimeTokenStore || !input.scope.sessionId) {
    throw projectionUnavailable("site source runtime authority is unavailable");
  }
  const server = await runtimeServerStore.getServer(input.runtimeServerId);
  if (
    !server ||
    server.id !== input.runtimeServerId ||
    !isRunnerRuntimeProvider(server.provider) ||
    server.status !== "active" ||
    server.team_id !== input.scope.teamId ||
    server.project_id !== input.scope.projectId ||
    server.name !== runtimeServerName(input.runtimeServerId) ||
    server.name !== input.sandboxName ||
    !server.runner_url ||
    !runnerSupportsFilesystemPolicyAuthority(server.bootstrap_version, server.runner_version)
  ) {
    throw projectionUnavailable("runtime server authority does not match the current project");
  }
  const attachment = await runtimeServerStore.getActiveAttachmentForServer(input.runtimeServerId);
  if (
    !attachment ||
    attachment.status !== "active" ||
    attachment.runtime_server_id !== input.runtimeServerId ||
    attachment.project_id !== input.scope.projectId
  ) {
    throw projectionUnavailable("runtime server attachment does not match the current project");
  }

  const token = await runtimeTokenStore.issue({
    audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND,
    teamId: input.scope.teamId,
    serverId: input.runtimeServerId,
    projectId: input.scope.projectId,
    sessionId: input.scope.sessionId,
    ttlMs: SITE_MANAGEMENT_RUNNER_TOKEN_TTL_MS,
  });
  try {
    const maxBytes = workspaceFileReadMaxBytes(input.path);
    const client = (deps.createRunnerClient ?? ((options) => new RunnerRpcClient(options)))({
      runnerUrl: server.runner_url,
      token: token.token,
      transport: deps.runtimeRunnerTransport,
    });
    const bytes = await client.readProjectFile({
      projectId: input.scope.projectId,
      sessionId: input.scope.sessionId,
      path: input.path,
      maxBytes,
    });
    if (!bytes) throw new NotFoundError("file", input.path);
    if (bytes.byteLength > maxBytes) {
      throw workspaceFileRefusedError(input.path, { reason: "oversized", sizeBytes: bytes.byteLength });
    }
    if (bytes.byteLength < 1) {
      throw new WorkerError(`${input.path} is empty`, "VALIDATION_ERROR", 400);
    }
    return bytes;
  } finally {
    await runtimeTokenStore.revoke(token.id);
  }
}

export type RunningWorkspaceFileReader = (
  input: Omit<Parameters<SiteManagementWorkspaceProjector>[0], "pool"> & { pool: PgPool },
) => Promise<Buffer>;

/**
 * Read one file from the turn's running sandbox or runtime server, under the
 * same server-derived authority as the projection, without writing anything.
 * A file the agent wrote this turn is only on that machine until the turn ends.
 */
export function createHostRunningWorkspaceFileReader(
  deps: SiteManagementWorkspaceProjectorDeps = {},
): RunningWorkspaceFileReader {
  return async (input) => {
    if (input.runtimeServerId) {
      const runtimeServerId = input.runtimeServerId;
      return readRuntimeServerWorkspaceFile(deps, { ...input, runtimeServerId }).catch((error: unknown) => {
        throw workspaceFileReadError(input.path, error);
      });
    }
    const claimedCwdPath = input.scope.claimedCwdPath;
    if (!claimedCwdPath) throw projectionUnavailable("site source workspace is unavailable");
    const readVercelFile = deps.readVercelFile ?? readRunningVercelProjectWorkspaceFile;
    const captured = await readVercelFile({
      taskId: input.scope.taskId,
      projectId: input.scope.projectId,
      claimedCwdPath,
      sandboxName: input.sandboxName,
      workspacePath: input.path,
      maxBytes: workspaceFileReadMaxBytes(input.path),
    }).catch((error: unknown) => {
      throw workspaceFileReadError(input.path, error);
    });
    if (!captured) throw new NotFoundError("file", input.path);
    return captured;
  };
}

/** Bounded early projection for the exact site source requested by the agent. */
export function createHostSiteManagementWorkspaceProjector(
  deps: SiteManagementWorkspaceProjectorDeps = {},
): SiteManagementWorkspaceProjector {
  const readFile = createHostRunningWorkspaceFileReader(deps);
  return async (input) => {
    const bytes = await readFile(input);
    await (deps.projectBytes ?? projectWorkspaceFileBytes)(input.pool, input.scope, input.path, bytes);
    return bytes;
  };
}

export type SiteManagementFolderSharer = (input: {
  sandboxName: string;
  runtimeServerId: string | null;
  scope: ProjectFileSyncScope & { projectId: string };
  folder: string;
}) => Promise<void>;

interface SiteManagementFolderSharerDeps {
  /** The project's running VM, never woken; null when it is not running. */
  attach?: (projectId: string) => Promise<Pick<Sandbox, "runCommand"> | null>;
  share?: typeof shareVercelChatProjectFolder;
}

/**
 * Before a folder publish copies a folder from the project Drive (as the app
 * user), share the publishing chat's own files in it with the project group,
 * as its turn end will: what the chat moved, `cp -p`'d or unzipped there this
 * turn is private to it until then. Only the project's shared VM holds a
 * Drive, and a sleeping one is never woken: there is nothing new to share.
 */
export function createHostSiteManagementFolderSharer(
  deps: SiteManagementFolderSharerDeps = {},
): SiteManagementFolderSharer {
  const attach = deps.attach ?? (async (projectId: string) => (await getRunningProjectVm(projectId))?.sb ?? null);
  return async (input) => {
    const { projectId, sessionId } = input.scope;
    if (input.runtimeServerId || !sessionId || input.sandboxName !== projectVmName(projectId)) return;
    const folder = parseProjectDrivePath(input.folder);
    const sandbox = await attach(projectId);
    if (!sandbox) return;
    await (deps.share ?? shareVercelChatProjectFolder)(sandbox, {
      sessionId,
      projectRoot: projectVmDriveRoot(projectId),
      folder,
    });
  };
}
