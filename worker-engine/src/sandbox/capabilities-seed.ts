// worker-engine/src/sandbox/capabilities-seed.ts
//
// One-time seed of provider capability trees (skills / generated agents) into
// a remote sandbox. The per-turn workspace push (file-bridge.ts) intentionally
// drops every dot-path, so the trees installWorkspaceCapabilities materializes
// on the HOST (.claude/skills, .codex/skills + .codex/agents,
// .opencode/skills) never reach a Vercel microVM / DO droplet through it —
// without them, skill-driven apps (e.g. Video Studio's remotion-video skill)
// cannot work in remote runtimes.
//
// Static capability files are digest-gated so they do NOT ride the
// non-incremental per-turn push. The actor-authorized saved-skill catalog is
// different: it is exact-replaced every turn so a warm sandbox cannot retain
// a revoked private handbook or trust an agent-writable digest marker.
//
// Push-only by design: the pull path keeps ignoring all dot-paths (the #729
// hardening posture), so nothing a sandboxed agent writes into these trees —
// or into the marker — ever comes back to the host.

import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  isSkillMarkdownPath,
  PROVIDER_SKILL_COMMAND_PREFIX,
  rewriteProviderSkillCommandPaths,
} from "../agent/capabilities/provider-skill-paths.ts";
import { openInitializedChatContextFd } from "../agent/chat-context.ts";
import {
  forEachDirectoryNameAt,
  openEnumeratedDirectoryChildFd,
  openExistingDirectoryPathAt,
  readFileAtBounded,
  statEnumeratedRegularFileAt,
} from "../agent/directory-fd.ts";
import { resolveProviderStatePaths } from "../agent/providers/provider-state-paths.ts";
import { STUDIO_SAVED_SKILL_CATALOG_SLUG } from "../agent/runtime-manual-skill-materialization.ts";
import type { AgentProviderId } from "../shared/types/events.ts";
import type { SandboxHandle } from "./backend.ts";
import { MAX_BRIDGE_FILE_BYTES } from "./bridge-limits.ts";
import { writeSandboxFilesInBatches } from "./bridge-transfer.ts";

export { PROVIDER_SKILL_COMMAND_PREFIX };

/** Marker file inside the sandbox holding the digest of the last seeded set. */
export const SANDBOX_CAPABILITIES_DIGEST_FILE = ".somic/capabilities-digest";
/** Bump whenever exact-seed semantics change so old warm sandboxes are cleared. */
export const SANDBOX_CAPABILITIES_DIGEST_VERSION = "exact-v2";
/** Max files seeded per call (runaway guard; real trees are ~30 files). */
export const MAX_CAPABILITY_SEED_FILES = 2000;
const MAX_CAPABILITY_SEED_DIRECTORY_DEPTH = 64;
const MAX_CAPABILITY_SEED_SCANNED_ENTRIES = MAX_CAPABILITY_SEED_FILES * 4;

/**
 * Workspace-relative capability trees each provider reads at runtime. Mirrors
 * what installWorkspaceCapabilities (agent/subagents/bootstrap.ts) writes on
 * the host: Claude gets agents programmatically via the SDK `agents` option,
 * so only Codex and Cursor need the generated agents tree.
 */
export const PROVIDER_CAPABILITY_TREES: Record<AgentProviderId, readonly string[]> = {
  claude: [".claude/skills"],
  // `.codex/agents/*.toml` are Codex agent roles: in a project chat this tree is
  // `$CODEX_HOME/agents`, which the CLI loads as its `spawn_agent` roster.
  codex: [".codex/skills", ".codex/agents"],
  opencode: [".opencode/skills"],
  // Cursor reuses the canonical Codex trees. Its pinned CLI loads subagents only
  // from the project's own `.cursor/agents` / `.claude/agents`, so the root
  // prompt lists the roster and points at these role files as the briefs.
  cursor: [".codex/skills", ".codex/agents"],
};

export interface CapabilitiesSeedResult {
  /** true when files were written this call; false on digest match or empty tree. */
  seeded: boolean;
  count: number;
  bytes: number;
  skipped: Record<string, number>;
  /** Static provider trees are complete for this turn (digest match counts). */
  staticCapabilitiesComplete: boolean;
  /** True only when the exact current catalog files landed after cleanup. */
  savedSkillCatalogDelivered: boolean;
  savedSkillCatalogFileCount: number;
}

interface SeedFile {
  rel: string;
  content: Buffer;
}

/**
 * The seed outcome for a turn that runs no classic capability seed — an
 * engine=thin turn has no admission trees to push: thin Claude seeds its own
 * expert-skills tree at provider-run time (see `thin-skills-seed.ts`), and thin
 * Codex reads the chat context's `.codex/skills` that the context push carries.
 * `staticCapabilitiesComplete: true` because there is nothing to confine here;
 * the thin seed fails closed on its own if the expert tree does not land.
 */
export function emptyCompleteCapabilitiesSeedResult(): CapabilitiesSeedResult {
  return {
    seeded: false,
    count: 0,
    bytes: 0,
    skipped: {},
    staticCapabilitiesComplete: true,
    savedSkillCatalogDelivered: false,
    savedSkillCatalogFileCount: 0,
  };
}

export class SavedSkillCatalogCleanupError extends Error {
  constructor(cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : cause === undefined ? null : String(cause);
    super(detail ? `saved skill catalog cleanup failed: ${detail}` : "saved skill catalog cleanup failed", {
      cause,
    });
    this.name = "SavedSkillCatalogCleanupError";
  }
}

export class SandboxCapabilityTreeCleanupError extends Error {
  constructor(cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : cause === undefined ? null : String(cause);
    super(detail ? `sandbox capability tree cleanup failed: ${detail}` : "sandbox capability tree cleanup failed", {
      cause,
    });
    this.name = "SandboxCapabilityTreeCleanupError";
  }
}

function bump(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

function mergeSkipped(target: Record<string, number>, source: Record<string, number>): void {
  for (const [reason, count] of Object.entries(source)) {
    target[reason] = (target[reason] ?? 0) + count;
  }
}

/** Stable content digest of the seed set: sorted rel paths + bytes. */
function computeSeedDigest(files: SeedFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.rel);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Walk one host capability tree, collecting regular files. Symlinks are never
 * followed (a link out of the tree must not smuggle host files into the seed);
 * oversized files and everything past the count cap are skipped with a reason.
 */
async function collectTree(
  capabilityRoot: string,
  treeRel: string,
  provider: AgentProviderId,
  out: SeedFile[],
  skipped: Record<string, number>,
  includeSavedSkillCatalog: boolean,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(join(capabilityRoot, treeRel));
  } catch {
    return; // tree absent on the host — nothing to seed for it
  }
  for (const name of names.sort()) {
    const rel = `${treeRel}/${name}`;
    if (!includeSavedSkillCatalog && isSavedSkillCatalogPath(rel)) continue;
    const st = await lstat(join(capabilityRoot, rel)).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      bump(skipped, "symlink");
      continue;
    }
    if (st.isDirectory()) {
      await collectTree(capabilityRoot, rel, provider, out, skipped, includeSavedSkillCatalog);
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_BRIDGE_FILE_BYTES) {
      bump(skipped, "oversized");
      continue;
    }
    if (out.length >= MAX_CAPABILITY_SEED_FILES) {
      bump(skipped, "file_count_cap");
      continue;
    }
    try {
      const content = await readFile(join(capabilityRoot, rel));
      out.push({
        rel,
        content: isSkillMarkdownPath(rel)
          ? Buffer.from(rewriteProviderSkillCommandPaths(content.toString("utf-8"), provider))
          : content,
      });
    } catch {
      bump(skipped, "read_failed");
    }
  }
}

function collectTreeAt(
  rootFd: number,
  treeRel: string,
  provider: AgentProviderId,
  out: SeedFile[],
  skipped: Record<string, number>,
  includeSavedSkillCatalog: boolean,
): void {
  const treeFd = openExistingDirectoryPathAt(rootFd, treeRel);
  if (treeFd === null) return;
  try {
    collectDirectoryAt(
      treeFd,
      treeRel,
      provider,
      out,
      skipped,
      { scannedEntries: 0, stopped: false },
      0,
      includeSavedSkillCatalog,
    );
  } finally {
    closeSync(treeFd);
  }
}

interface CapabilityTraversalState {
  scannedEntries: number;
  stopped: boolean;
}

function collectDirectoryAt(
  directoryFd: number,
  directoryRel: string,
  provider: AgentProviderId,
  out: SeedFile[],
  skipped: Record<string, number>,
  state: CapabilityTraversalState,
  depth: number,
  includeSavedSkillCatalog: boolean,
): void {
  forEachDirectoryNameAt(directoryFd, (name) => {
    if (state.stopped) return;
    state.scannedEntries++;
    if (state.scannedEntries > MAX_CAPABILITY_SEED_SCANNED_ENTRIES) {
      state.stopped = true;
      bump(skipped, "entry_count_cap");
      return;
    }
    const rel = `${directoryRel}/${name}`;
    if (!includeSavedSkillCatalog && isSavedSkillCatalogPath(rel)) return;
    const childFd = openEnumeratedDirectoryChildFd(directoryFd, name);
    if (childFd !== null) {
      try {
        if (depth >= MAX_CAPABILITY_SEED_DIRECTORY_DEPTH) {
          state.stopped = true;
          bump(skipped, "directory_depth_cap");
          return;
        }
        collectDirectoryAt(childFd, rel, provider, out, skipped, state, depth + 1, includeSavedSkillCatalog);
      } finally {
        closeSync(childFd);
      }
      return;
    }
    const stat = statEnumeratedRegularFileAt(directoryFd, name);
    if (!stat) {
      bump(skipped, "symlink");
      return;
    }
    if (stat.size > MAX_BRIDGE_FILE_BYTES) {
      bump(skipped, "oversized");
      return;
    }
    if (out.length >= MAX_CAPABILITY_SEED_FILES) {
      bump(skipped, "file_count_cap");
      return;
    }
    const content = readFileAtBounded(directoryFd, name, MAX_BRIDGE_FILE_BYTES);
    if (!content) {
      bump(skipped, "read_failed");
      return;
    }
    out.push({
      rel,
      content: isSkillMarkdownPath(rel)
        ? Buffer.from(rewriteProviderSkillCommandPaths(content.toString("utf-8"), provider))
        : content,
    });
  });
}

function savedSkillCatalogRelativeRoots(): string[] {
  return [
    ...new Set(
      Object.values(PROVIDER_CAPABILITY_TREES)
        .flat()
        .filter((tree) => tree.endsWith("/skills"))
        .map((tree) => `${tree}/${STUDIO_SAVED_SKILL_CATALOG_SLUG}`),
    ),
  ];
}

function activeSavedSkillCatalogRelativeRoots(provider: AgentProviderId): string[] {
  return PROVIDER_CAPABILITY_TREES[provider]
    .filter((tree) => tree.endsWith("/skills"))
    .map((tree) => `${tree}/${STUDIO_SAVED_SKILL_CATALOG_SLUG}`);
}

function allCapabilityRelativeRoots(): string[] {
  return [...new Set(Object.values(PROVIDER_CAPABILITY_TREES).flat())];
}

function inactiveCapabilityRelativeRoots(provider: AgentProviderId): string[] {
  const active = new Set(PROVIDER_CAPABILITY_TREES[provider]);
  return allCapabilityRelativeRoots().filter((root) => !active.has(root));
}

function isSavedSkillCatalogPath(rel: string): boolean {
  return savedSkillCatalogRelativeRoots().some((root) => rel === root || rel.startsWith(`${root}/`));
}

async function clearSandboxSavedSkillCatalog(sb: SandboxHandle, destinationRoot: string): Promise<void> {
  const roots = savedSkillCatalogRelativeRoots();
  const cleanupScript = 'rm -rf -- "$@" || exit 1; for path do [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1; done';
  let result: Awaited<ReturnType<SandboxHandle["runCommand"]>>;
  try {
    result = await sb.runCommand(
      "sh",
      ["-c", cleanupScript, "studio-saved-skill-cleanup", ...roots.map((root) => posix.resolve(destinationRoot, root))],
      {
        // The session-scoped destination may not exist until the concurrent
        // workspace push creates it. Start from the invariant sandbox root and
        // address only server-derived absolute catalog paths instead.
        cwd: sb.workspaceRoot,
        trustedControlPlane: "file-bridge",
      },
    );
  } catch (cause) {
    throw new SavedSkillCatalogCleanupError(cause);
  }
  if (result.exitCode !== 0) {
    throw new SavedSkillCatalogCleanupError(
      new Error(
        result.stderr
          ? `catalog cleanup command failed (${result.exitCode}): ${result.stderr.slice(0, 500)}`
          : `catalog cleanup command failed (${result.exitCode})`,
      ),
    );
  }
}

export async function clearSandboxCapabilityTrees(
  sb: Pick<SandboxHandle, "runCommand" | "workspaceRoot">,
  destinationRoot: string,
  roots: readonly string[],
): Promise<void> {
  if (roots.length === 0) return;
  const cleanupScript = 'rm -rf -- "$@" || exit 1; for path do [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1; done';
  let result: Awaited<ReturnType<SandboxHandle["runCommand"]>>;
  try {
    result = await sb.runCommand(
      "sh",
      [
        "-c",
        cleanupScript,
        "studio-capability-tree-cleanup",
        ...roots.map((root) => posix.resolve(destinationRoot, root)),
      ],
      {
        cwd: sb.workspaceRoot,
        trustedControlPlane: "file-bridge",
      },
    );
  } catch (cause) {
    throw new SandboxCapabilityTreeCleanupError(cause);
  }
  if (result.exitCode !== 0) {
    throw new SandboxCapabilityTreeCleanupError(
      new Error(
        result.stderr ? `capability tree cleanup command failed: ${result.stderr}` : "capability tree cleanup failed",
      ),
    );
  }
}

/**
 * Mirror the session provider's capability tree(s) from the host workspace
 * into the sandbox at the same absolute paths as an exact per-turn projection.
 *
 * Non-fatal by contract: a failed write is counted and skipped, and the digest
 * marker is only written when EVERY file landed — so a partial seed retries on
 * the next turn instead of being masked by a stale marker.
 */
export async function seedSandboxCapabilities(
  sb: SandboxHandle,
  workspaceDir: string,
  provider: AgentProviderId,
  chatContextRoot?: string | null,
  sandboxCapabilityRoot?: string,
  includeSavedSkillCatalog = true,
): Promise<CapabilitiesSeedResult> {
  resolveProviderStatePaths(workspaceDir, chatContextRoot);
  const capabilityRoot = chatContextRoot ?? workspaceDir;
  const destinationRoot = sandboxCapabilityRoot ?? capabilityRoot;
  const markerPath = join(destinationRoot, SANDBOX_CAPABILITIES_DIGEST_FILE);
  const existingMarker = sb.readFile(markerPath).catch(() => null);
  // Clear every provider copy before touching host state. Provider switches
  // share a persistent task sandbox, so a current Claude turn must also remove
  // stale Codex/OpenCode catalog bytes from a prior actor.
  await clearSandboxSavedSkillCatalog(sb, destinationRoot);
  // Provider trees share one persistent task sandbox. Remove every inactive
  // provider root on every turn so switching providers cannot retain private
  // or stale capability bytes in a tree the current turn does not reseed.
  const [inactiveCleared, activeCleared] = await Promise.allSettled([
    clearSandboxCapabilityTrees(sb, destinationRoot, inactiveCapabilityRelativeRoots(provider)),
    clearSandboxCapabilityTrees(sb, destinationRoot, PROVIDER_CAPABILITY_TREES[provider]),
  ]);
  if (inactiveCleared.status === "rejected") {
    throw inactiveCleared.reason;
  }
  if (activeCleared.status === "rejected") {
    throw activeCleared.reason;
  }
  const skipped: Record<string, number> = {};
  const files: SeedFile[] = [];
  const contextFd = chatContextRoot ? await openInitializedChatContextFd(workspaceDir, chatContextRoot) : null;
  try {
    for (const tree of PROVIDER_CAPABILITY_TREES[provider]) {
      if (contextFd === null) {
        await collectTree(capabilityRoot, tree, provider, files, skipped, includeSavedSkillCatalog);
      } else {
        collectTreeAt(contextFd, tree, provider, files, skipped, includeSavedSkillCatalog);
      }
    }
  } finally {
    if (contextFd !== null) closeSync(contextFd);
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  if (Object.keys(skipped).length > 0) {
    return {
      seeded: false,
      count: 0,
      bytes: 0,
      skipped,
      staticCapabilitiesComplete: false,
      savedSkillCatalogDelivered: false,
      savedSkillCatalogFileCount: 0,
    };
  }

  const activeCatalogRoots = activeSavedSkillCatalogRelativeRoots(provider);
  const catalogFiles = files.filter((file) => activeCatalogRoots.some((root) => file.rel.startsWith(`${root}/`)));
  const staticFiles = files.filter((file) => !isSavedSkillCatalogPath(file.rel));
  const digest = computeSeedDigest(staticFiles);
  const versionedDigest = `${SANDBOX_CAPABILITIES_DIGEST_VERSION}:${provider}:${digest}`;
  const existing = await existingMarker;
  const staticDigestMatches = existing?.toString("utf-8").trim() === versionedDigest;
  // The provider can mutate both capability files and the digest marker during
  // a turn. Never trust a matching marker as proof of current sandbox bytes:
  // the active roots were already exact-cleared above and are restored here.
  const staticSkipped: Record<string, number> = {};
  const catalogSkipped: Record<string, number> = {};
  const [staticWrite, catalogWrite] = await Promise.all([
    writeSandboxFilesInBatches(
      sb,
      staticFiles.map((file) => ({ path: join(destinationRoot, file.rel), content: file.content })),
      staticSkipped,
    ),
    writeSandboxFilesInBatches(
      sb,
      catalogFiles.map((file) => ({ path: join(destinationRoot, file.rel), content: file.content })),
      catalogSkipped,
    ),
  ]);
  mergeSkipped(skipped, staticSkipped);
  mergeSkipped(skipped, catalogSkipped);
  const staticCapabilitiesComplete =
    Object.keys(staticSkipped).length === 0 && staticWrite.count === staticFiles.length;
  const savedSkillCatalogDelivered =
    includeSavedSkillCatalog &&
    catalogFiles.length > 0 &&
    Object.keys(catalogSkipped).length === 0 &&
    catalogWrite.count === catalogFiles.length;

  if (!staticDigestMatches && staticCapabilitiesComplete && Object.keys(skipped).length === 0) {
    try {
      await sb.writeFile(markerPath, Buffer.from(`${versionedDigest}\n`));
    } catch {
      bump(skipped, "marker_failed");
    }
  }
  const count = staticWrite.count + catalogWrite.count;
  const bytes = staticWrite.bytes + catalogWrite.bytes;
  return {
    seeded: count > 0,
    count,
    bytes,
    skipped,
    staticCapabilitiesComplete,
    savedSkillCatalogDelivered,
    savedSkillCatalogFileCount: savedSkillCatalogDelivered ? catalogWrite.count : 0,
  };
}
