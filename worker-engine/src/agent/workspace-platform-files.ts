import { join } from "node:path";
import { assertExternalChatContextRoot } from "./chat-context-paths.ts";

/** Chat-private artifact metadata; legacy task roots retain a read fallback. */
export const ARTIFACT_MANIFEST_FILE = "somic-artifacts.json";
/** Per-chat seed provenance for the current workspace materialization pass. */
export const WORKSPACE_SEED_MANIFEST_FILE = "workspace-seed.json";
/** Per-chat sync diagnostics when a runtime emits them. */
export const WORKSPACE_SYNC_REPORT_FILE = "somic-workspace-sync-report.json";
/** Per-chat host-to-sandbox digest provenance. */
export const WORKSPACE_PUSH_PROVENANCE_FILE = ".somic/workspace-push-provenance.json";
/** Per-chat capability gate copied into the sandbox for app tools. */
export const WORKSPACE_APPS_FILE = ".somic/workspace-apps.json";
export const WORKSPACE_PROVIDER_SKILL_ROOTS = [".claude/skills", ".codex/skills", ".opencode/skills"] as const;
/**
 * Every tree `installWorkspaceCapabilities` (`subagents/bootstrap.ts`) writes into
 * its capability root: the provider skill roots plus the generated Codex agent roles.
 */
export const WORKSPACE_PROVIDER_CAPABILITY_ROOTS = [...WORKSPACE_PROVIDER_SKILL_ROOTS, ".codex/agents"] as const;

/**
 * A path in (or at) a provider capability tree. In a chat's context these
 * trees are the capability seed's (`sandbox/capabilities-seed.ts`), never the
 * workspace bridge's: the host rewrites them every turn and the seed delivers
 * the active provider's, so the bridge neither pushes nor pulls them.
 */
export function isWorkspaceProviderCapabilityPath(path: string): boolean {
  return WORKSPACE_PROVIDER_CAPABILITY_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}
/**
 * Host-only Drive cache records, one per workspace, kept in this directory of the
 * artifacts root: beside the project and task folders, never inside one.
 */
export const PROJECT_DRIVE_RECORD_STORE_DIRECTORY = ".somic-project-drive";
/**
 * Host-only records, one per project, of the Drive departure whose Files state
 * the host project folder was last re-seeded from. Beside the project folders,
 * never inside one: a record in the tree would travel to Files and the runtime.
 */
export const HOST_RESEED_RECORD_STORE_DIRECTORY = ".somic-host-reseed";
/** Hard cap for provider-writable chat manifest reads before JSON parsing. */
export const WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

export type WorkspacePlatformFile =
  | typeof ARTIFACT_MANIFEST_FILE
  | typeof WORKSPACE_SEED_MANIFEST_FILE
  | typeof WORKSPACE_SYNC_REPORT_FILE
  | typeof WORKSPACE_PUSH_PROVENANCE_FILE
  | typeof WORKSPACE_APPS_FILE;

export const WORKSPACE_PLATFORM_FILES = [
  ARTIFACT_MANIFEST_FILE,
  WORKSPACE_SEED_MANIFEST_FILE,
  WORKSPACE_SYNC_REPORT_FILE,
  WORKSPACE_PUSH_PROVENANCE_FILE,
  WORKSPACE_APPS_FILE,
] as const;

export function isWorkspacePlatformPath(path: string): boolean {
  if (path === ".studio" || path.startsWith(".studio/")) return true;
  if ((WORKSPACE_PLATFORM_FILES as readonly string[]).includes(path)) return true;
  return WORKSPACE_PROVIDER_SKILL_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

/**
 * Platform manifests belong to the active chat when chat context is enabled;
 * legacy task workspaces retain their existing root placement.
 */
export function resolveWorkspacePlatformFilePath(
  cwdPath: string,
  file: WorkspacePlatformFile,
  chatContextRoot?: string | null,
): string {
  if (!chatContextRoot) return join(cwdPath, file);
  assertExternalChatContextRoot(cwdPath, chatContextRoot);
  return join(chatContextRoot, file);
}
