import { closeSync, openSync } from "node:fs";
import {
  DIRECTORY_OPEN_FLAGS,
  forEachDirectoryNameAt,
  openEnumeratedDirectoryChildFd,
  readFileAtBoundedResult,
  statEnumeratedRegularFileAt,
} from "@/agent/directory-fd.ts";
import { WORKSPACE_SEED_PATHS } from "@/agent/workspace-seed-state.ts";
import { sha256, stablePathCompare } from "./workspace-project-files-projection.ts";
import {
  DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  type WorkspaceProjectRolloutProfile,
} from "./workspace-project-rollout-profile.ts";

export const WORKSPACE_ROLLOUT_SNAPSHOT_MAX_DEPTH = 64;
export const WORKSPACE_ROLLOUT_SNAPSHOT_MAX_ENTRIES = 20_000;
export const WORKSPACE_ROLLOUT_SNAPSHOT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const WORKSPACE_ROLLOUT_SNAPSHOT_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const WORKSPACE_ROLLOUT_SNAPSHOT_MAX_STEPS = 200_000;
export const WORKSPACE_ROLLOUT_SNAPSHOT_MAX_MS = 30_000;

// These predicates deliberately freeze the snapshot-era rollout contract.
// Canonical project sync now admits ordinary dotfiles, while durable legacy
// rollout profiles must reproduce the plan and fingerprint they started with.
const LEGACY_ROLLOUT_IGNORED_NAMES = new Set([".DS_Store", ".session.jsonl", ".session.json", ".claude.lock"]);
const LEGACY_ROLLOUT_IGNORED_DIRECTORIES = new Set(["node_modules", ".git", ".cache"]);
const LEGACY_ROLLOUT_PROVIDER_INTERNAL_FILES = new Set(["workspace-seed.json", "somic-workspace-sync-report.json"]);
const LEGACY_ROLLOUT_PROVIDER_INTERNAL_PREFIXES = ["artifacts/deploys/"] as const;
const LEGACY_ROLLOUT_SECRET_PATH =
  /(^|\/)((.*-)?\.env(\..*)?|.*\.env|\.npmrc|\.pypirc|id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials?\.(json|ya?ml|txt)|secrets?\.(json|ya?ml|txt)|.*\.(pem|key|p12|pfx|crt|cer))$/i;

export interface WorkspaceRolloutSnapshotLimits {
  maxDepth: number;
  maxEntries: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxSteps: number;
  maxMs: number;
}

export const DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS: WorkspaceRolloutSnapshotLimits = {
  maxDepth: WORKSPACE_ROLLOUT_SNAPSHOT_MAX_DEPTH,
  maxEntries: WORKSPACE_ROLLOUT_SNAPSHOT_MAX_ENTRIES,
  maxTotalBytes: WORKSPACE_ROLLOUT_SNAPSHOT_MAX_TOTAL_BYTES,
  maxFileBytes: WORKSPACE_ROLLOUT_SNAPSHOT_MAX_FILE_BYTES,
  maxSteps: WORKSPACE_ROLLOUT_SNAPSHOT_MAX_STEPS,
  maxMs: WORKSPACE_ROLLOUT_SNAPSHOT_MAX_MS,
};

export type WorkspaceRolloutSnapshotEntry =
  | { entryKind: "directory"; relativePath: string; mode: number }
  | { entryKind: "file"; relativePath: string; mode: number; sizeBytes: number; sha256: string };

export interface WorkspaceRolloutDirectorySnapshot {
  exists: boolean;
  entries: WorkspaceRolloutSnapshotEntry[];
  fingerprint: string;
  totalBytes: number;
  scanSteps?: number;
}

/** Descriptor-bound, no-follow, hardlink-rejecting exact metadata snapshot. */
export function snapshotWorkspaceRolloutDirectory(
  root: string,
  limits: WorkspaceRolloutSnapshotLimits = DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS,
  profile: WorkspaceProjectRolloutProfile = DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
): WorkspaceRolloutDirectorySnapshot {
  let rootFd: number;
  try {
    rootFd = openSync(root, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return emptySnapshot();
    throw snapshotError("ROOT_MISSING_OR_UNSAFE", error);
  }

  const startedAt = Date.now();
  let steps = 0;
  let totalBytes = 0;
  const entries: WorkspaceRolloutSnapshotEntry[] = [];
  const tick = () => {
    steps++;
    if (steps > limits.maxSteps) throw snapshotError("STEPS_EXCEEDED");
    if (Date.now() - startedAt > limits.maxMs) throw snapshotError("TIME_EXCEEDED");
  };
  const walk = (directoryFd: number, prefix: string, depth: number) => {
    if (depth > limits.maxDepth) throw snapshotError("DEPTH_EXCEEDED");
    forEachDirectoryNameAt(directoryFd, (name) => {
      tick();
      const path = prefix ? `${prefix}/${name}` : name;
      // Opt-in profiles prune an ignored directory before opening or walking
      // it, and before it consumes the entry/byte budget. Default operations
      // deliberately retain the historical scanner behavior.
      if (profile.canonicalLegacyIgnore && isLegacyRolloutCanonicalIgnoredPath(path)) return;
      if (entries.length >= limits.maxEntries) throw snapshotError("ENTRY_COUNT_EXCEEDED");
      const childFd = openEnumeratedDirectoryChildFd(directoryFd, name);
      if (childFd !== null) {
        try {
          if (!isLegacyMigrationPath(path, "directory", 0, profile)) return;
          const directoryEntryIndex = entries.length;
          entries.push({ entryKind: "directory", relativePath: path, mode: 0o700 });
          walk(childFd, path, depth + 1);
          if (isEmptyPlatformBucket(path) && entries.length === directoryEntryIndex + 1) {
            entries.pop();
          }
        } finally {
          closeSync(childFd);
        }
        return;
      }
      const before = statEnumeratedRegularFileAt(directoryFd, name);
      if (!before) throw snapshotError("UNSUPPORTED_ENTRY");
      if (!isLegacyMigrationPath(path, "file", before.size, profile)) return;
      if (before.size > limits.maxFileBytes) throw snapshotError("FILE_BYTES_EXCEEDED");
      const read = readFileAtBoundedResult(directoryFd, name, limits.maxFileBytes);
      if (read.kind !== "data") {
        throw snapshotError(
          read.kind === "untrusted" && read.reason === "oversized" ? "FILE_BYTES_EXCEEDED" : "SOURCE_DRIFT",
        );
      }
      if (
        read.identity.dev !== before.dev ||
        read.identity.ino !== before.ino ||
        read.data.byteLength !== before.size
      ) {
        throw snapshotError("SOURCE_DRIFT");
      }
      totalBytes += read.data.byteLength;
      if (totalBytes > limits.maxTotalBytes) throw snapshotError("TOTAL_BYTES_EXCEEDED");
      entries.push({
        entryKind: "file",
        relativePath: path,
        mode: read.mode,
        sizeBytes: read.data.byteLength,
        sha256: sha256(read.data),
      });
    });
  };

  try {
    walk(rootFd, "", 1);
  } finally {
    closeSync(rootFd);
  }
  entries.sort((left, right) => stablePathCompare(left.relativePath, right.relativePath));
  return {
    exists: true,
    entries,
    totalBytes,
    fingerprint: sha256(JSON.stringify(entries)),
    scanSteps: steps,
  };
}

function isEmptyPlatformBucket(path: string): boolean {
  return path === "artifacts" || path === "images" || path === "videos";
}

/** Paths intentionally omitted from canonical snapshots even when a rollout receipt owns them. */
export function isWorkspaceRolloutSnapshotExcludedEntry(path: string, kind: "directory" | "file"): boolean {
  return (
    (kind === "directory" && isEmptyPlatformBucket(path)) || (WORKSPACE_SEED_PATHS as readonly string[]).includes(path)
  );
}

function isLegacyMigrationPath(
  path: string,
  kind: "directory" | "file",
  size: number,
  profile: WorkspaceProjectRolloutProfile,
): boolean {
  if (profile.canonicalLegacyIgnore && isLegacyRolloutCanonicalIgnoredPath(path)) return false;
  if ((WORKSPACE_SEED_PATHS as readonly string[]).includes(path)) return false;
  return isLegacyRolloutSnapshotPathAllowed(kind === "directory" ? `${path}/__directory__` : path, size);
}

function isLegacyRolloutCanonicalIgnoredPath(path: string): boolean {
  if (!path || path === ".") return true;
  return path
    .split(/[/\\]+/)
    .some(
      (part) =>
        LEGACY_ROLLOUT_IGNORED_NAMES.has(part) ||
        LEGACY_ROLLOUT_IGNORED_DIRECTORIES.has(part) ||
        (part.startsWith(".") && part !== "." && part !== ".."),
    );
}

function isLegacyRolloutSnapshotPathAllowed(path: string, size: number): boolean {
  if (!path || path.startsWith("/") || path.includes("\0")) return false;
  if (path.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("."))) {
    return false;
  }
  if (
    LEGACY_ROLLOUT_PROVIDER_INTERNAL_FILES.has(path) ||
    path.endsWith("/workspace-seed.json") ||
    LEGACY_ROLLOUT_PROVIDER_INTERNAL_PREFIXES.some((prefix) => path.startsWith(prefix))
  ) {
    return false;
  }
  if (LEGACY_ROLLOUT_SECRET_PATH.test(path)) return false;
  return size >= 0 && size <= DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS.maxFileBytes;
}

function emptySnapshot(): WorkspaceRolloutDirectorySnapshot {
  return { exists: false, entries: [], totalBytes: 0, fingerprint: sha256("[]"), scanSteps: 0 };
}

function snapshotError(code: string, cause?: unknown): Error {
  return new Error(`PROJECT_WORKSPACE_ROLLOUT_SNAPSHOT_${code}`, cause ? { cause } : undefined);
}

function nodeErrorCode(error: unknown): string | null {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
}
