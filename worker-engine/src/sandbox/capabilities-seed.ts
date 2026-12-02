// worker-engine/src/sandbox/capabilities-seed.ts
//
// The provider capability trees (skills / generated agents) in a remote
// sandbox belong to this seed alone. The host rewrites them in every chat
// context each turn (installWorkspaceCapabilities), and the workspace bridge
// never carries them in either direction (`isWorkspacePullPathSafe`), so a
// push does not resend them and a pull never deletes or re-adds them.
//
// Each turn first lists what the sandbox holds under every capability root,
// with a content digest per file. When that is exactly the active provider's
// expected tree (and the actor's saved-skill catalog when included), the seed
// writes nothing. Otherwise it clears the active trees, another provider's
// trees only when the sandbox still holds them (a provider switch), and every
// saved-skill catalog, then writes the active tree again. The digest marker is
// still written for compatibility but never trusted: the provider can change
// both the files and the marker during a turn.
//
// Push-only by design: nothing a sandboxed agent writes into these trees ever
// comes back to the host.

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
 * The seed outcome for a turn that runs no classic capability seed: thin Claude
 * seeds its own expert-skills tree at provider-run time (see
 * `thin-skills-seed.ts`). Thin Codex runs this seed like a classic turn, since
 * the workspace bridge never carries the capability trees.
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
 * Lists everything below the capability roots of a seed destination (`$1`, then
 * the roots): `<sha256>  <path>` for each regular file and `x  <path>` for any
 * other non-folder entry or a root that is not a real folder, NUL-separated.
 * `find -P` follows no link.
 */
/**
 * Lists the capability roots under the destination root: `<sha256>  <path>\0` per
 * regular file, `x  <path>\0` for anything else. Bounded like the host
 * collector: more entries than `MAX_CAPABILITY_SEED_SCANNED_ENTRIES` print one
 * `x` record and stop before any hashing, and a file larger than
 * `MAX_BRIDGE_FILE_BYTES` (which the host never seeds) is `x`, never read. Any
 * `x` is a mismatch, so the seed clears and rewrites.
 */
export const LIST_SANDBOX_CAPABILITY_FILES_SCRIPT = `set -u
[ -d "$1" ] || exit 0
cd -- "$1" || exit 3
max_entries=$2
max_bytes=$3
shift 3
entries=0
for root do
  [ -d "$root" ] && [ ! -L "$root" ] || continue
  n=$(find -P "$root" -print | wc -l) || exit 1
  entries=$((entries + n))
done
if [ "$entries" -gt "$max_entries" ]; then printf 'x  %s\\0' "entry-limit"; exit 0; fi
for root do
  if [ -L "$root" ] || { [ -e "$root" ] && [ ! -d "$root" ]; }; then printf 'x  %s\\0' "$root"; continue; fi
  [ -d "$root" ] || continue
  find -P "$root" -type f ! -size +"$max_bytes"c -exec sha256sum -z -- {} + || exit 1
  find -P "$root" -type f -size +"$max_bytes"c -exec printf 'x  %s\\0' {} + || exit 1
  find -P "$root" ! -type d ! -type f -exec printf 'x  %s\\0' {} + || exit 1
done`;

/** Bounded like a seed write: a sandbox that cannot list its few capability files in time gets a fresh seed. */
const LIST_SANDBOX_CAPABILITY_FILES_TIMEOUT_MS = 20_000;

const NOT_A_REGULAR_FILE = "x";

/** Every capability file the sandbox holds, by path: its sha256, or `x` when it is not a regular file. */
async function listSandboxCapabilityFiles(
  sb: SandboxHandle,
  destinationRoot: string,
): Promise<Map<string, string> | null> {
  try {
    const result = await sb.runCommand(
      "sh",
      [
        "-c",
        LIST_SANDBOX_CAPABILITY_FILES_SCRIPT,
        "studio-capability-list",
        destinationRoot,
        String(MAX_CAPABILITY_SEED_SCANNED_ENTRIES),
        String(MAX_BRIDGE_FILE_BYTES),
        ...allCapabilityRelativeRoots(),
      ],
      {
        cwd: sb.workspaceRoot,
        timeoutMs: LIST_SANDBOX_CAPABILITY_FILES_TIMEOUT_MS,
        trustedControlPlane: "file-bridge",
      },
    );
    if (result.exitCode !== 0) return null;
    const listed = new Map<string, string>();
    for (const record of result.stdout.split("\0")) {
      if (!record) continue;
      const separator = record.indexOf("  ");
      if (separator <= 0) return null;
      const digest = record.slice(0, separator);
      const path = record.slice(separator + 2);
      if (digest !== NOT_A_REGULAR_FILE && !/^[a-f0-9]{64}$/.test(digest)) return null;
      listed.set(path, digest);
    }
    return listed;
  } catch {
    return null;
  }
}

/** The sandbox holds exactly the expected files, byte for byte, and nothing else under any capability root. */
function sandboxCapabilitiesMatch(listed: ReadonlyMap<string, string>, expected: readonly SeedFile[]): boolean {
  if (listed.size !== expected.length) return false;
  return expected.every((file) => listed.get(file.rel) === createHash("sha256").update(file.content).digest("hex"));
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
  const activeCatalogRoots = activeSavedSkillCatalogRelativeRoots(provider);
  const catalogFiles = files.filter((file) => activeCatalogRoots.some((root) => file.rel.startsWith(`${root}/`)));

  // The sandbox's own bytes, never an agent-writable marker, decide the skip: a
  // tree the provider changed, a file it added, or another provider's tree left
  // by a provider switch all fail the comparison and take the full seed.
  const inSandbox = Object.keys(skipped).length === 0 ? await listSandboxCapabilityFiles(sb, destinationRoot) : null;
  if (inSandbox && sandboxCapabilitiesMatch(inSandbox, files)) {
    const savedSkillCatalogDelivered = includeSavedSkillCatalog && catalogFiles.length > 0;
    return {
      seeded: false,
      count: 0,
      bytes: 0,
      skipped,
      staticCapabilitiesComplete: true,
      savedSkillCatalogDelivered,
      savedSkillCatalogFileCount: savedSkillCatalogDelivered ? catalogFiles.length : 0,
    };
  }
  const existingMarker = sb.readFile(markerPath).catch(() => null);
  // Clear every provider copy before writing. Provider switches share a
  // persistent task sandbox, so a current Claude turn must also remove stale
  // Codex/OpenCode catalog bytes from a prior actor.
  await clearSandboxSavedSkillCatalog(sb, destinationRoot);
  // Another provider's tree is removed when the sandbox still holds one (a
  // provider switch), so this turn cannot retain private or stale capability
  // bytes in a tree it does not reseed. An unreadable listing clears them all.
  const inactiveRoots = inactiveCapabilityRelativeRoots(provider).filter(
    (root) => !inSandbox || [...inSandbox.keys()].some((path) => path === root || path.startsWith(`${root}/`)),
  );
  const [inactiveCleared, activeCleared] = await Promise.allSettled([
    clearSandboxCapabilityTrees(sb, destinationRoot, inactiveRoots),
    clearSandboxCapabilityTrees(sb, destinationRoot, PROVIDER_CAPABILITY_TREES[provider]),
  ]);
  if (inactiveCleared.status === "rejected") {
    throw inactiveCleared.reason;
  }
  if (activeCleared.status === "rejected") {
    throw activeCleared.reason;
  }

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
