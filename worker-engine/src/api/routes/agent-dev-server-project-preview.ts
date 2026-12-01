/**
 * The project preview on a shared project VM (L3 item 7): one preview per
 * project, recorded on the Drive so a woken VM brings it back by itself.
 *
 * A chat's start first stops a preview the VM relaunched on wake (the
 * dev-server manager does not own that process, and both would want the same
 * port), then the manager starts its own and the record is refreshed. A stop
 * also stops a relaunched one and clears the record. Projects not on a project
 * VM are untouched. The record is best-effort: a failure never fails the start
 * or the stop, it only means the next wake may not bring the preview back.
 */

import type { AgentDevServerStatus } from "@/agent/dev-server.ts";
import {
  buildLocalDevServerUrl,
  DEV_SERVER_CONFIG_FILE,
  DEV_SERVER_DETECTION_FILES,
  type DevServerConfigSource,
  detectAgentDevServerConfig,
  detectsStaticSite,
  loadAgentDevServerConfig,
  patchRuntimeConfigText,
  type ResolvedAgentDevServerConfig,
  type RuntimeConfigFilePatch,
  updateAgentDevServerConfig,
  updateAgentDevServerPreviewPath,
} from "@/agent/dev-server-config.ts";
import { NO_WORKSPACE_IGNORE_RULES } from "@/agent/workspace-ignore-rules.ts";
import {
  openFilesWrite,
  openProjectDriveForPreview,
  prepareHostConfigForOffDriveSave,
} from "@/project-files/drive-write-through.ts";
import { type ProjectDriveLease, VmUnavailableError } from "@/sandbox/project-drive-access.ts";
import {
  clearProjectPreviewState,
  type ProjectPreviewState,
  readRunningRelaunchedPreview,
  recordProjectPreviewStarted,
  stopRelaunchedProjectPreview,
} from "@/sandbox/project-preview-relaunch.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("agent-dev-server-project-preview");

async function withPreviewLease(
  projectId: string | null,
  action: string,
  fn: (lease: ProjectDriveLease) => Promise<unknown>,
  options: { ifAwake?: boolean } = {},
): Promise<void> {
  if (!projectId) return;
  try {
    const lease = await openProjectDriveForPreview(projectId, options);
    if (!lease) return;
    try {
      await fn(lease);
    } finally {
      await lease.release();
    }
  } catch (error) {
    log.warn("project preview record step failed", {
      project_id: projectId,
      action,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The preview the project VM relaunched on wake, while it runs. Status reports
 * it and a start returns it, so a relaunch never reads as "stopped" and Start
 * never kills the preview everyone is looking at. Null off a project VM, and
 * null for a sleeping project: a status probe never wakes the project VM.
 */
export async function findRelaunchedProjectPreview(projectId: string | null): Promise<ProjectPreviewState | null> {
  let found: ProjectPreviewState | null = null;
  await withPreviewLease(
    projectId,
    "inspect",
    async (lease) => {
      found = await readRunningRelaunchedPreview(lease);
    },
    { ifAwake: true },
  );
  return found;
}

/** The dev-server status of a relaunched preview: running on its recorded port, no manager command. */
export function relaunchedProjectPreviewStatus(
  base: AgentDevServerStatus,
  preview: ProjectPreviewState,
): AgentDevServerStatus {
  const url = buildLocalDevServerUrl({ host: preview.host, port: preview.port, path: base.config.previewPath });
  return {
    ...base,
    state: "running",
    command: preview.command,
    config: { ...base.config, host: preview.host, port: preview.port, url },
    url,
    devServerProcessId: null,
    exitedAt: null,
    exitCode: null,
    signalCode: null,
  };
}

/** Before a chat starts the preview: free the port a relaunched one holds. */
export function releaseRelaunchedProjectPreview(projectId: string | null): Promise<void> {
  return withPreviewLease(projectId, "release_relaunched", (lease) => stopRelaunchedProjectPreview(lease));
}

/** After a chat started the preview: the next wake relaunches this command. */
export function recordProjectPreview(projectId: string | null, config: ResolvedAgentDevServerConfig): Promise<void> {
  return withPreviewLease(projectId, "record", (lease) =>
    recordProjectPreviewStarted(lease, { command: config.devCommand, host: config.host, port: config.port }),
  );
}

/** After a stop: nothing relaunched keeps running, and the next wake does not bring it back. */
export function forgetProjectPreview(projectId: string | null): Promise<void> {
  return withPreviewLease(projectId, "forget", async (lease) => {
    await stopRelaunchedProjectPreview(lease);
    await clearProjectPreviewState(lease);
  });
}

/**
 * Over this a detection file reads as absent. It covers the Files size limit,
 * so a root index.html Files holds is always seen.
 */
const DETECTION_FILE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * The preview's config, detected from the files the preview will serve. A
 * project on its project VM keeps them only on the Drive (the host folder gets
 * no copy), so they are read there in one no-follow VM command. Any other
 * project reads its host folder. `ifAwake` (status) never wakes a sleeping VM:
 * it falls back to the host folder, and the next start reads the Drive.
 */
export async function loadProjectDevServerConfig(
  projectId: string | null,
  cwdPath: string,
  sessionId: string,
  options: { ifAwake?: boolean } = {},
): Promise<ResolvedAgentDevServerConfig> {
  let lease: ProjectDriveLease | null = null;
  try {
    lease = projectId ? await openProjectDriveForPreview(projectId, options) : null;
  } catch (error) {
    if (!(options.ifAwake && error instanceof VmUnavailableError)) throw error;
  }
  if (!lease) return loadAgentDevServerConfig(cwdPath, sessionId);
  try {
    const files = await lease.readFiles(
      DEV_SERVER_DETECTION_TEXT_FILES.map((path) => ({ path, maxBytes: DETECTION_FILE_MAX_BYTES })),
    );
    return await detectAgentDevServerConfig(detectionSource(lease, files), sessionId);
  } finally {
    await lease.release();
  }
}

/** The detection files read as text; the rest (`index.html`) only need to exist, so they are never read. */
const DEV_SERVER_DETECTION_TEXT_FILES = DEV_SERVER_DETECTION_FILES.filter((path) => path !== "index.html");

/** Detection over the text files read from the Drive in one batch; any other file is checked for existence. */
function detectionSource(
  lease: ProjectDriveLease,
  files: ReadonlyMap<string, Uint8Array | null>,
): DevServerConfigSource {
  const decoder = new TextDecoder();
  return {
    readText: async (name) => {
      const bytes = files.get(name);
      return bytes ? decoder.decode(bytes) : null;
    },
    hasFile: async (name) => (files.has(name) ? Boolean(files.get(name)) : driveHasFile(lease, name)),
  };
}

/** One regular file's existence on the Drive, without reading its bytes (a site's index.html may be 20 MB). */
async function driveHasFile(lease: ProjectDriveLease, path: string): Promise<boolean> {
  const scan = await lease.scan({
    paths: [path],
    ignore: NO_WORKSPACE_IGNORE_RULES,
    maxEntries: 1,
    maxDirectories: 1,
    hashMaxBytes: 0,
  });
  return scan.entries.some((entry) => entry.path === path && entry.kind === "file");
}

/** A `somic.runtime.json` the editor rewrites; over this the Drive read refuses. */
const RUNTIME_CONFIG_EDIT_MAX_BYTES = 1024 * 1024;

/**
 * Save an App-tab edit (dev/install command, preview path) to the project's
 * `somic.runtime.json`. A project on its Drive gets it through the Files write
 * path, so the Drive and Files both hold it and the next start reads it; any
 * other project keeps writing its host folder (Files writes are read-only off
 * the Drive), patched over the Files copy while that folder still owes a
 * re-seed after leaving its Drive.
 */
export async function updateProjectDevServerConfigFile(
  projectId: string | null,
  cwdPath: string,
  sessionId: string,
  patch: RuntimeConfigFilePatch,
): Promise<void> {
  await using filesWrite = await openFilesWrite(projectId);
  const drive = filesWrite.drive;
  if (!drive) {
    // The host copy may still be the pre-Drive one: patch the Files copy, never a stale base.
    if (projectId) await prepareHostConfigForOffDriveSave(projectId, cwdPath);
    const { previewPath, ...commands } = patch;
    if (commands.devCommand !== undefined || commands.installCommand !== undefined) {
      await updateAgentDevServerConfig(cwdPath, commands, { sessionId });
    }
    if (previewPath !== undefined) await updateAgentDevServerPreviewPath(cwdPath, previewPath, { sessionId });
    return;
  }
  // `readFile` refuses a config over the cap; a batch read would return it as absent and the edit would drop it.
  const current = await drive.lease.readFile(DEV_SERVER_CONFIG_FILE, { maxBytes: RUNTIME_CONFIG_EDIT_MAX_BYTES });
  const currentText = current ? new TextDecoder().decode(current) : null;
  const files = await drive.lease.readFiles([{ path: "package.json", maxBytes: DETECTION_FILE_MAX_BYTES }]);
  const source = detectionSource(drive.lease, files);
  const staticSite = await detectsStaticSite({
    ...source,
    readText: async (name) => (name === DEV_SERVER_CONFIG_FILE ? currentText : source.readText(name)),
  });
  const { text } = patchRuntimeConfigText(currentText, patch, { staticSite });
  await drive.apply([{ kind: "write", path: DEV_SERVER_CONFIG_FILE, bytes: new TextEncoder().encode(text) }]);
}
