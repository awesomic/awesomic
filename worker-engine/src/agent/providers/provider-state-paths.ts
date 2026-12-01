import { closeSync, openSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
  agentFilesystemPolicyWorkingRoot,
  parseAgentFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import { PROVIDER_STATE_DIRECTORY } from "@/runtime/runner-filesystem-policy.ts";
import { assertExternalChatContextRoot } from "../chat-context-paths.ts";
import { DIRECTORY_OPEN_FLAGS, ensureDirectoryPathAt } from "../directory-fd.ts";

export interface ProviderStatePaths {
  stateRoot: string;
  temporaryRoot: string | null;
  claudeConfigDir: string | null;
  codexHome: string;
  openCodeConfigDir: string | null;
  openCodeXdgConfigHome: string | null;
  openCodeXdgDataHome: string | null;
  openCodeXdgCacheHome: string | null;
  openCodeXdgStateHome: string | null;
  cursorConfigDir: string | null;
  /**
   * Studio's thin Claude seed (expert skills + settings), loaded by the CLI
   * through `--add-dir` and `--settings`. Private to the chat like every other
   * provider's state, so a thin turn never writes the project's own `.claude/`.
   */
  thinClaudeSeedDir: string;
}

export const LEGACY_PROVIDER_STATE_ROOT = ".somic-provider-state";
/** Codex's threads below its home; a personal turn's Codex home links it (`codex/personal-sessions.ts`). */
export const CODEX_SESSIONS_DIR = "sessions";
/** Codex's agent roles below its home; a personal turn's Codex home links it too. */
export const CODEX_AGENTS_DIR = "agents";

export function isLegacyProviderStatePath(path: string): boolean {
  return path === LEGACY_PROVIDER_STATE_ROOT || path.startsWith(`${LEGACY_PROVIDER_STATE_ROOT}/`);
}

/**
 * Provider-owned scratch below the chat context root, relative to that root.
 *
 * A provider rebuilds these itself at startup — Codex clones its plugin
 * marketplace, git directory and all, into `.codex/.tmp` on every turn — so
 * carry no continuity across turns. They are the one part of the context root
 * that must NOT cross the workspace bridge: a rebuildable tree of several
 * thousand files otherwise consumes the shared per-turn file budget that real
 * provider state and project deliverables are measured against, and exhausting
 * it fails a turn whose work already succeeded.
 *
 * Push and pull consult the same list, so neither direction can seed or return
 * a path the other refuses.
 */
export const PROVIDER_STATE_SCRATCH_ROOTS: readonly string[] = [".codex/.tmp"];

/** True when `path` (chat-context-root-relative) is provider scratch. */
export function isProviderStateScratchPath(path: string): boolean {
  return PROVIDER_STATE_SCRATCH_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

export function resolveProviderStatePaths(
  cwdPath: string,
  chatContextRoot?: string | null,
  filesystemPolicy?: AgentFilesystemPolicy,
): ProviderStatePaths {
  const cwd = resolve(cwdPath);
  if (!chatContextRoot) {
    if (filesystemPolicy) {
      const policy = parseAgentFilesystemPolicy(filesystemPolicy);
      if (policy.kind !== AGENT_TASK_FILESYSTEM_POLICY || resolve(policy.taskRoot) !== cwd) {
        throw new Error("filesystem authority requires a chat context root");
      }
    }
    const legacyStateRoot = join(cwd, LEGACY_PROVIDER_STATE_ROOT);
    const openCodeRoot = join(legacyStateRoot, "opencode");
    const openCodeXdgRoot = join(openCodeRoot, "xdg");
    return {
      stateRoot: cwd,
      temporaryRoot: filesystemPolicy ? resolve(filesystemPolicy.temporaryRoot) : null,
      claudeConfigDir: join(legacyStateRoot, "claude"),
      codexHome: join(legacyStateRoot, "codex"),
      openCodeConfigDir: openCodeRoot,
      openCodeXdgConfigHome: join(openCodeXdgRoot, "config"),
      openCodeXdgDataHome: join(openCodeXdgRoot, "data"),
      openCodeXdgCacheHome: filesystemPolicy
        ? join(resolve(filesystemPolicy.temporaryRoot), PROVIDER_STATE_DIRECTORY, "opencode", "xdg", "cache")
        : join(openCodeXdgRoot, "cache"),
      openCodeXdgStateHome: join(openCodeXdgRoot, "state"),
      cursorConfigDir: join(legacyStateRoot, "cursor"),
      thinClaudeSeedDir: join(legacyStateRoot, "thin-claude"),
    };
  }

  const contextRoot = resolve(chatContextRoot);
  if (filesystemPolicy) {
    const policy = parseAgentFilesystemPolicy(filesystemPolicy);
    if (
      policy.kind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY ||
      resolve(policy.projectRoot) !== cwd ||
      resolve(policy.contextRoot) !== contextRoot
    ) {
      throw new Error("provider state root does not match filesystem authority");
    }
  } else {
    assertExternalChatContextRoot(cwd, contextRoot);
  }
  const openCodeRoot = join(contextRoot, ".opencode");
  const openCodeXdgRoot = join(openCodeRoot, "xdg");
  return {
    stateRoot: contextRoot,
    temporaryRoot: filesystemPolicy ? resolve(filesystemPolicy.temporaryRoot) : null,
    claudeConfigDir: join(contextRoot, ".claude"),
    codexHome: join(contextRoot, ".codex"),
    openCodeConfigDir: openCodeRoot,
    openCodeXdgConfigHome: join(openCodeXdgRoot, "config"),
    openCodeXdgDataHome: join(openCodeXdgRoot, "data"),
    openCodeXdgCacheHome: filesystemPolicy
      ? join(resolve(filesystemPolicy.temporaryRoot), PROVIDER_STATE_DIRECTORY, "opencode", "xdg", "cache")
      : join(openCodeXdgRoot, "cache"),
    openCodeXdgStateHome: join(openCodeXdgRoot, "state"),
    cursorConfigDir: join(contextRoot, ".cursor"),
    thinClaudeSeedDir: join(contextRoot, ".somic-thin-claude"),
  };
}

/** The chat's provider state, derived from nothing but the turn's filesystem authority. */
export function providerStatePathsForPolicy(filesystemPolicy: AgentFilesystemPolicy): ProviderStatePaths {
  return resolveProviderStatePaths(
    agentFilesystemPolicyWorkingRoot(filesystemPolicy),
    filesystemPolicy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY ? filesystemPolicy.contextRoot : null,
    filesystemPolicy,
  );
}

export type ProviderStateOwner = "claude" | "codex" | "opencode" | "cursor";

/**
 * Creates provider-owned state below the retained task or external context inode.
 * Provider state is agent-mutable, so recursive pathname mkdir must not follow
 * a symlink planted by an earlier turn before Landlock starts.
 */
export function ensureProviderStateDirectories(statePaths: ProviderStatePaths, owner: ProviderStateOwner): void {
  const directoriesByOwner: Record<ProviderStateOwner, readonly (string | null)[]> = {
    claude: [statePaths.claudeConfigDir],
    codex: [statePaths.codexHome, join(statePaths.codexHome, CODEX_SESSIONS_DIR)],
    opencode: [
      statePaths.openCodeConfigDir,
      statePaths.openCodeXdgConfigHome,
      statePaths.openCodeXdgDataHome,
      statePaths.openCodeXdgStateHome,
    ],
    cursor: [statePaths.cursorConfigDir],
  };
  const stateFd = openSync(statePaths.stateRoot, DIRECTORY_OPEN_FLAGS);
  try {
    for (const directory of directoriesByOwner[owner]) {
      if (!directory) throw new Error(`${owner} provider state path is missing`);
      const relativeDirectory = relative(statePaths.stateRoot, directory);
      if (!relativeDirectory || isAbsolute(relativeDirectory) || relativeDirectory.startsWith(`..${sep}`)) {
        throw new Error(`${owner} provider state path escapes its root`);
      }
      ensureDirectoryPathAt(stateFd, relativeDirectory);
    }
  } finally {
    closeSync(stateFd);
  }
  if (owner === "opencode" && statePaths.temporaryRoot && statePaths.openCodeXdgCacheHome) {
    const temporaryFd = openSync(statePaths.temporaryRoot, DIRECTORY_OPEN_FLAGS);
    try {
      const relativeCache = relative(statePaths.temporaryRoot, statePaths.openCodeXdgCacheHome);
      if (!relativeCache || isAbsolute(relativeCache) || relativeCache.startsWith(`..${sep}`)) {
        throw new Error("opencode cache path escapes its temporary root");
      }
      ensureDirectoryPathAt(temporaryFd, relativeCache);
    } finally {
      closeSync(temporaryFd);
    }
  } else if (owner === "opencode" && statePaths.openCodeXdgCacheHome) {
    const relativeCache = relative(statePaths.stateRoot, statePaths.openCodeXdgCacheHome);
    if (!relativeCache || isAbsolute(relativeCache) || relativeCache.startsWith(`..${sep}`)) {
      throw new Error("opencode cache path escapes its provider state root");
    }
    const fallbackFd = openSync(statePaths.stateRoot, DIRECTORY_OPEN_FLAGS);
    try {
      ensureDirectoryPathAt(fallbackFd, relativeCache);
    } finally {
      closeSync(fallbackFd);
    }
  }
}
