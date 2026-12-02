// Descriptor-bound bridge between the durable host workspace and ephemeral
// sandbox at the same claimed `cwd_path`. Push seeds a turn; pull returns its
// generated files to host persistence. Project paths follow workspace ignores,
// while the exact external chat-context root is bridged separately. Both flows
// are path-safe and bounded, and no sibling chat context is exposed.

import { createHash } from "node:crypto";
import { closeSync, fstatSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { openInitializedChatContextFd } from "../agent/chat-context.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  type DirectoryIdentity,
  ensureDirectoryPathAt,
  forEachDirectoryNameAt,
  openDirectoryPathAt,
  openEnumeratedDirectoryChildFd,
  openExistingDirectoryPathAt,
  readFileAtBoundedResult,
  removeEmptyDirectoryEntryIfPresent,
  replaceFileInDirectoryIfBound,
  replaceFileInDirectoryIfBoundWithIdentity,
  writeFileExclusiveInDirectoryAt,
} from "../agent/directory-fd.ts";
import {
  REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT,
  removeHostProviderCredentialStores,
} from "../agent/providers/provider-credential-stores.ts";
import { isProviderStateScratchPath } from "../agent/providers/provider-state-paths.ts";
import { isIgnoredWorkspacePath, WORKSPACE_PROMISED_DIRECTORIES } from "../agent/workspace.ts";
import {
  hostWorkspaceIgnoreFileReader,
  loadProjectIgnoreRules,
  loadPullProjectIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
  workspaceIgnoreScannerArgs,
} from "../agent/workspace-ignore-rules.ts";
import { isWorkspaceProviderCapabilityPath } from "../agent/workspace-platform-files.ts";
import { createLogger } from "../shared/logger.ts";
import type { SandboxHandle } from "./backend.ts";
import {
  bridgeLimits,
  countContextFailures,
  hostContextApplyFailure,
  hostContextEnumerationFailure,
  sandboxContextArchiveFailure,
  sandboxContextWriteFailure,
  WorkspaceBridgeContextIncompleteError,
} from "./bridge-diagnosis.ts";
import {
  BRIDGE_PATH_TOO_LONG_SKIP_REASON,
  fitsBridgePathLimits,
  MAX_BRIDGE_DIRECTORIES,
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_FILES,
  MAX_BRIDGE_ROOT_PATH_BYTES,
  MAX_BRIDGE_SCANNED_ENTRIES,
  MAX_BRIDGE_TOTAL_BYTES,
} from "./bridge-limits.ts";
import {
  bump,
  createSandboxDirectories,
  type WorkspaceSandboxWriteFile,
  writeSandboxFilesInBatches,
} from "./bridge-transfer.ts";
import {
  PROJECT_DRIVE_SKIP_REASON,
  prefillProjectWorkspaceFromDrive,
  refreshProjectDriveCache,
} from "./project-drive.ts";
import { projectIdFromProjectVmName } from "./project-vm-name.ts";
import {
  type WorkspaceBaselineLostHistoryLoader,
  WorkspaceBaselineLostRecovery,
  type WorkspaceBaselineLostReport,
} from "./workspace-baseline-lost-recovery.ts";
import {
  computeHostDeletions,
  isWorkspaceProjectBridgePath,
  isWorkspacePullDirectoryAllowed,
  isWorkspacePullDirectorySafe,
  isWorkspacePullPathAllowed,
  isWorkspacePullPathSafe,
  parseWorkspacePullManifestEntries,
} from "./workspace-bridge-path-policy.ts";
import {
  applyDescriptorBoundPagedChatContextPull,
  pushImmutablePagedChatContext,
} from "./workspace-chat-context-pages.ts";
import { MAX_BRIDGE_ARCHIVE_BYTES } from "./workspace-pull-archive-script.ts";
import {
  collectChatContextPullBaseline,
  collectProjectPullBaseline,
  type WorkspacePullBaselineScan,
} from "./workspace-pull-baseline.ts";
import { runWorkspacePullConvergence } from "./workspace-pull-convergence.ts";
import {
  buildWorkspacePullProvenanceEntriesFromBaseline,
  buildWorkspacePullTruncation,
  serializeWorkspacePullBaseline as serializeWorkspacePullBaselineProtocol,
  type WorkspacePullArchiveMetadata,
  type WorkspacePullBaselineEntry,
  workspacePullTransferFailedCount,
} from "./workspace-pull-delta.ts";
import {
  cleanupWorkspacePullPagination,
  createWorkspacePullPaginationState,
  pullSandboxRootPage,
  type WorkspacePullArchiveParseResult,
  type WorkspacePullPaginationState,
  workspacePullOperationalPlan,
} from "./workspace-pull-pagination.ts";
import {
  createProvenanceAwareWriteQueue,
  detectChatContextBothSidesChanged,
  invalidateWorkspacePushProvenance,
  readWorkspacePushProvenance,
  reconcileHostDeletedProvenanceFiles,
  WORKSPACE_PUSH_DIGEST_ALGORITHM,
  type WorkspaceBridgeRootKind,
  writeWorkspacePushProvenance,
} from "./workspace-push-provenance.ts";
import { pushProjectRootInStages } from "./workspace-push-stages.ts";
import { createWorkspacePullWriter, WorkspaceStaleBaseGuard } from "./workspace-stale-base-guard.ts";

export {
  computeHostDeletions,
  isWorkspacePullPathAllowed,
  normalizeFindPath,
  parseWorkspacePullManifest,
  parseWorkspacePullManifestEntries,
} from "./workspace-bridge-path-policy.ts";
export {
  MAX_BRIDGE_ARCHIVE_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
  WORKSPACE_PULL_BASELINE_MAX_BYTES,
} from "./workspace-pull-archive-script.ts";
export type { WorkspacePullManifestEntry } from "./workspace-pull-delta.ts";
export type { ParsedWorkspacePushProvenance, WorkspaceBridgeRootKind } from "./workspace-push-provenance.ts";
export {
  parseWorkspacePushProvenance,
  WORKSPACE_BRIDGE_ROOT_KINDS,
  WORKSPACE_PUSH_DIGEST_ALGORITHM,
  WORKSPACE_PUSH_PROVENANCE_MAX_BYTES,
  WORKSPACE_PUSH_PROVENANCE_VERSION,
} from "./workspace-push-provenance.ts";
/** A changing source gets only this many final reconciliation retries. */
export const MAX_PERSISTENT_RESTORE_RECONCILIATION_RETRIES = 4;
export { WORKSPACE_PUSH_PROVENANCE_FILE } from "../agent/workspace-platform-files.ts";

type WorkspacePullRootKind = WorkspaceBridgeRootKind | "task_project";
const TAR_BLOCK_BYTES = 512;
const TAR_END_BLOCK_BYTES = TAR_BLOCK_BYTES * 2;
const TAR_MAX_PATH_METADATA_BYTES = 64 * 1024;
const TAR_TYPE_REGULAR = 0x30;
const TAR_TYPE_PAX_EXTENDED = 0x78;
const TAR_TYPE_GNU_LONG_PATH = 0x4c;
const TAR_TYPE_DIRECTORY = 0x35;

export { MAX_BRIDGE_SCANNED_ENTRIES };

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const DEFAULT_WORKSPACE_PULL_SCRATCH_ROOT = "/tmp";
const log = createLogger("file-bridge");
export interface WorkspacePullArchiveFile {
  path: string;
  content: Buffer;
}
function readTarString(field: Buffer): string | null {
  const nulIndex = field.indexOf(0);
  const end = nulIndex === -1 ? field.byteLength : nulIndex;
  if (nulIndex !== -1 && field.subarray(nulIndex).some((byte) => byte !== 0)) return null;
  try {
    return UTF8_DECODER.decode(field.subarray(0, end));
  } catch {
    return null;
  }
}
function readTarOctal(field: Buffer): number | null {
  // Base-256 GNU numbers are unnecessary here and rejected rather than interpreted differently across tar tools.
  if ((field[0] ?? 0) >= 0x80) return null;
  let start = 0;
  let end = field.byteLength;
  while (start < end && (field[start] === 0 || field[start] === 0x20)) start++;
  while (end > start && (field[end - 1] === 0 || field[end - 1] === 0x20)) end--;
  if (start === end) return 0;
  let value = 0;
  for (let index = start; index < end; index++) {
    const byte = field[index] ?? 0;
    if (byte < 0x30 || byte > 0x37) return null;
    value = value * 8 + (byte - 0x30);
    if (!Number.isSafeInteger(value)) return null;
  }
  return value;
}
function hasValidTarChecksum(header: Buffer): boolean {
  const stored = readTarOctal(header.subarray(148, 156));
  if (stored === null) return false;
  let computed = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index++) {
    computed += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  }
  return computed === stored;
}
function isZeroTarBlock(block: Buffer): boolean {
  return block.every((byte) => byte === 0);
}

function parsePaxPath(payload: Buffer): { valid: boolean; path?: string } {
  let offset = 0;
  let path: string | undefined;
  while (offset < payload.byteLength) {
    const space = payload.indexOf(0x20, offset);
    if (space <= offset) return { valid: false };
    let recordLength = 0;
    for (let index = offset; index < space; index++) {
      const byte = payload[index] ?? 0;
      if (byte < 0x30 || byte > 0x39) return { valid: false };
      recordLength = recordLength * 10 + (byte - 0x30);
      if (!Number.isSafeInteger(recordLength)) return { valid: false };
    }
    const recordEnd = offset + recordLength;
    if (recordLength <= space - offset + 2 || recordEnd > payload.byteLength || payload[recordEnd - 1] !== 0x0a) {
      return { valid: false };
    }
    const equals = payload.indexOf(0x3d, space + 1);
    if (equals === -1 || equals >= recordEnd - 1) return { valid: false };
    const keyBytes = payload.subarray(space + 1, equals);
    if (keyBytes.some((byte) => byte < 0x21 || byte > 0x7e)) return { valid: false };
    const key = keyBytes.toString("ascii");
    if (key === "path") {
      if (path !== undefined) return { valid: false };
      try {
        path = UTF8_DECODER.decode(payload.subarray(equals + 1, recordEnd - 1));
      } catch {
        return { valid: false };
      }
    } else if (key === "size" || key === "linkpath") {
      // These fields alter structural interpretation or link semantics. The
      // producer never needs them for bounded regular files.
      return { valid: false };
    }
    offset = recordEnd;
  }
  return { valid: true, path };
}

function parseGnuLongPath(payload: Buffer): string | null {
  const nulIndex = payload.indexOf(0);
  const end = nulIndex === -1 ? payload.byteLength : nulIndex;
  if (nulIndex !== -1 && payload.subarray(nulIndex).some((byte) => byte !== 0)) return null;
  try {
    return UTF8_DECODER.decode(payload.subarray(0, end));
  } catch {
    return null;
  }
}

/**
 * Parse the bounded tar subset emitted by the workspace pull command.
 *
 * This intentionally does not use Bun.Archive: Bun 1.3.9 silently omits PAX
 * Unicode entries and can crash natively on some USTAR Unicode archives.
 * Headers, checksums, padding, end markers, extended paths, entry types, and
 * aggregate caps are all validated before any bytes reach the host workspace.
 */
export function parseWorkspacePullTar(
  archiveBytes: Buffer,
  rootKind: WorkspacePullRootKind = "project",
): WorkspacePullArchiveFile[] | null {
  const parsed = parseWorkspacePullTarEntries(archiveBytes, rootKind, false, NO_WORKSPACE_IGNORE_RULES);
  return parsed?.files ?? null;
}

interface ParsedWorkspacePullTarEntries {
  files: WorkspacePullArchiveFile[];
  directories: string[];
  /** Structurally valid entries before project-ignore filtering. */
  protocolFiles?: WorkspacePullArchiveFile[];
  protocolDirectories?: string[];
}

function parseWorkspacePullTarEntries(
  archiveBytes: Buffer,
  rootKind: WorkspacePullRootKind,
  allowDirectories: boolean,
  projectIgnore: WorkspaceIgnoreRules,
): ParsedWorkspacePullTarEntries | null {
  if (
    archiveBytes.byteLength === 0 ||
    archiveBytes.byteLength > MAX_BRIDGE_ARCHIVE_BYTES ||
    archiveBytes.byteLength % TAR_BLOCK_BYTES !== 0
  ) {
    return null;
  }

  const files: WorkspacePullArchiveFile[] = [];
  const directories: string[] = [];
  const protocolFiles: WorkspacePullArchiveFile[] = [];
  const protocolDirectories: string[] = [];
  const paths = new Set<string>();
  let totalBytes = 0;
  let offset = 0;
  let pendingExtendedPath: string | null | undefined;

  while (offset + TAR_BLOCK_BYTES <= archiveBytes.byteLength) {
    const header = archiveBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroTarBlock(header)) {
      if (
        pendingExtendedPath !== undefined ||
        offset + TAR_END_BLOCK_BYTES > archiveBytes.byteLength ||
        !isZeroTarBlock(archiveBytes.subarray(offset + TAR_BLOCK_BYTES, offset + TAR_END_BLOCK_BYTES)) ||
        !archiveBytes.subarray(offset + TAR_END_BLOCK_BYTES).every((byte) => byte === 0)
      ) {
        return null;
      }
      return protocolFiles.length === files.length && protocolDirectories.length === directories.length
        ? { files, directories }
        : { files, directories, protocolFiles, protocolDirectories };
    }
    if (!hasValidTarChecksum(header)) return null;

    const magic = readTarString(header.subarray(257, 263));
    if (magic !== "ustar" && magic !== "ustar ") return null;
    const size = readTarOctal(header.subarray(124, 136));
    if (size === null) return null;
    // A pending GNU/PAX long path replaces the header name, which GNU tar cuts
    // at byte 100, often inside a multi-byte character: it is never decoded.
    const longPathPending = typeof pendingExtendedPath === "string";
    const name = longPathPending ? "" : readTarString(header.subarray(0, 100));
    const prefix = longPathPending ? "" : readTarString(header.subarray(345, 500));
    if (name === null || prefix === null) return null;
    const headerPath = prefix ? `${prefix}/${name}` : name;
    const dataOffset = offset + TAR_BLOCK_BYTES;
    const paddedSize = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    const nextOffset = dataOffset + paddedSize;
    if (!Number.isSafeInteger(nextOffset) || nextOffset > archiveBytes.byteLength) return null;
    const payload = archiveBytes.subarray(dataOffset, dataOffset + size);
    if (!archiveBytes.subarray(dataOffset + size, nextOffset).every((byte) => byte === 0)) return null;
    const type = header[156] ?? 0;
    offset = nextOffset;

    if (type === TAR_TYPE_PAX_EXTENDED || type === TAR_TYPE_GNU_LONG_PATH) {
      if (pendingExtendedPath !== undefined || size > TAR_MAX_PATH_METADATA_BYTES) return null;
      if (type === TAR_TYPE_PAX_EXTENDED) {
        const pax = parsePaxPath(payload);
        if (!pax.valid) return null;
        pendingExtendedPath = pax.path ?? null;
      } else {
        const longPath = parseGnuLongPath(payload);
        if (!longPath) return null;
        pendingExtendedPath = longPath;
      }
      continue;
    }

    const rawPath = pendingExtendedPath ?? headerPath;
    pendingExtendedPath = undefined;
    if (type === TAR_TYPE_DIRECTORY && allowDirectories) {
      const path = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
      if (
        size !== 0 ||
        !isWorkspacePullDirectorySafe(path, rootKind) ||
        paths.has(path) ||
        protocolDirectories.length >= MAX_BRIDGE_DIRECTORIES
      ) {
        return null;
      }
      paths.add(path);
      protocolDirectories.push(path);
      if (isWorkspacePullDirectoryAllowed(path, rootKind, projectIgnore)) directories.push(path);
      continue;
    }
    if (type !== 0 && type !== TAR_TYPE_REGULAR) return null;
    const path = rawPath;
    if (!isWorkspacePullPathSafe(path, rootKind) || paths.has(path) || size > MAX_BRIDGE_FILE_BYTES) {
      return null;
    }
    totalBytes += size;
    if (totalBytes > MAX_BRIDGE_TOTAL_BYTES || protocolFiles.length >= MAX_BRIDGE_FILES) return null;
    paths.add(path);
    const file = { path, content: Buffer.from(payload) };
    protocolFiles.push(file);
    if (isWorkspacePullPathAllowed(path, rootKind, projectIgnore)) files.push(file);
  }
  return null;
}

function parseWorkspacePullArchive(
  archiveBytes: Buffer,
  metadata: WorkspacePullArchiveMetadata,
  rootKind: WorkspacePullRootKind,
  projectIgnore: WorkspaceIgnoreRules,
): WorkspacePullArchiveParseResult {
  if (archiveBytes.byteLength !== metadata.archiveBytes) return { ok: false, reason: "archive_size_mismatch" };
  if (archiveBytes.byteLength > MAX_BRIDGE_ARCHIVE_BYTES) return { ok: false, reason: "archive_invalid" };
  const parsed = parseWorkspacePullTarEntries(archiveBytes, rootKind, rootKind !== "chat_context", projectIgnore);
  const protocolFiles = parsed?.protocolFiles ?? parsed?.files;
  const protocolDirectories = parsed?.protocolDirectories ?? parsed?.directories;
  if (
    !parsed ||
    protocolFiles?.length !== metadata.selectedCount ||
    protocolDirectories?.length !== metadata.directoryCount
  ) {
    return { ok: false, reason: "archive_invalid" };
  }
  const totalBytes = protocolFiles.reduce((total, file) => total + file.content.byteLength, 0);
  if (totalBytes !== metadata.selectedBytes) return { ok: false, reason: "archive_size_mismatch" };
  return parsed.protocolFiles || parsed.protocolDirectories
    ? {
        ok: true,
        archive: { files: parsed.files, directories: parsed.directories },
        protocolArchive: { files: protocolFiles, directories: protocolDirectories },
      }
    : { ok: true, archive: parsed };
}

function sha256(content: Buffer): string {
  return createHash(WORKSPACE_PUSH_DIGEST_ALGORITHM).update(content).digest("hex");
}

export function serializeWorkspacePullBaseline(input: {
  rootKind: WorkspacePullRootKind;
  identity: string;
  files: readonly { path: string; content: Buffer }[];
}): Buffer | null {
  return serializeWorkspacePullBaselineProtocol({ ...input, pathIsAllowed: isWorkspacePullPathAllowed });
}

export function classifyWorkspacePushFile(input: {
  path: string;
  content: Buffer;
  trustedProvenance: ReadonlyMap<string, string> | null;
  acceptedCount: number;
  acceptedBytes: number;
}): "oversized" | "digest_match" | "total_cap" | "file_count_cap" | null {
  if (input.content.byteLength > MAX_BRIDGE_FILE_BYTES) return "oversized";
  if (input.trustedProvenance?.get(input.path) === sha256(input.content)) return "digest_match";
  if (input.acceptedBytes + input.content.byteLength > MAX_BRIDGE_TOTAL_BYTES) return "total_cap";
  if (input.acceptedCount >= MAX_BRIDGE_FILES) return "file_count_cap";
  return null;
}

export interface WorkspacePushRegularBudget {
  count: number;
  bytes: number;
}

interface WorkspaceBridgeTransferLimits {
  maxFiles: number;
  maxBytes: number;
  maxDirectories?: number;
}

interface ResolvedWorkspaceBridgeTransferLimits {
  maxFiles: number;
  maxBytes: number;
  maxDirectories: number;
}

const DEFAULT_WORKSPACE_BRIDGE_TRANSFER_LIMITS: ResolvedWorkspaceBridgeTransferLimits = {
  maxFiles: MAX_BRIDGE_FILES,
  maxBytes: MAX_BRIDGE_TOTAL_BYTES,
  maxDirectories: MAX_BRIDGE_DIRECTORIES,
};

function narrowedWorkspaceBridgeTransferLimitsForTest(
  limits: WorkspaceBridgeTransferLimits | undefined,
): ResolvedWorkspaceBridgeTransferLimits {
  if (!limits) return DEFAULT_WORKSPACE_BRIDGE_TRANSFER_LIMITS;
  const maxDirectories = limits.maxDirectories ?? Math.min(limits.maxFiles, MAX_BRIDGE_DIRECTORIES);
  if (
    !Number.isSafeInteger(limits.maxFiles) ||
    limits.maxFiles < 1 ||
    limits.maxFiles > MAX_BRIDGE_FILES ||
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes < 1 ||
    limits.maxBytes > MAX_BRIDGE_TOTAL_BYTES ||
    !Number.isSafeInteger(maxDirectories) ||
    maxDirectories < 1 ||
    maxDirectories > MAX_BRIDGE_DIRECTORIES
  ) {
    throw new Error("test workspace bridge limits must narrow the production limits");
  }
  return { ...limits, maxDirectories };
}

export interface DescriptorBoundBridgeFile {
  path: string;
  content: Buffer;
  identity: DirectoryIdentity;
}

interface DescriptorBoundBridgeDirectory {
  path: string;
  identity: DirectoryIdentity;
}

class BridgeEntryLimitError extends Error {}

function splitPushFailedPaths(paths: readonly WorkspaceBridgeFailedPath[]): {
  project: string[];
  chatContext: string[];
} {
  const project: string[] = [];
  const chatContext: string[] = [];
  for (const failedPath of paths) {
    if (failedPath.root === "chat_context") {
      chatContext.push(failedPath.path);
    } else {
      project.push(failedPath.path);
    }
  }
  return { project, chatContext };
}

function collectBridgeRootFilesAt(
  rootFd: number,
  rootKind: WorkspaceBridgeRootKind,
  skipped: Record<string, number>,
  limits: ResolvedWorkspaceBridgeTransferLimits = {
    maxFiles: MAX_BRIDGE_FILES,
    maxBytes: MAX_BRIDGE_TOTAL_BYTES,
    maxDirectories: MAX_BRIDGE_DIRECTORIES,
  },
  shouldSelect: (file: DescriptorBoundBridgeFile) => boolean = () => true,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
): {
  files: DescriptorBoundBridgeFile[];
  directories: DescriptorBoundBridgeDirectory[];
  selectionComplete: boolean;
  /**
   * Paths this scan could not collect, each carrying the reason its histogram
   * entry counts. A bare path list forced every caller to guess one reason for
   * all of them, which relabelled an oversized rejection as `read_failed` and
   * dropped it from the receipt's join.
   */
  failedPaths: Array<{ path: string; reason: WorkspaceBridgeFailedPathReason }>;
  /** Bounded sample of per-file-cap rejections, for caller-side diagnosis. */
  oversizedFiles: { path: string; size?: number }[];
} {
  const files: DescriptorBoundBridgeFile[] = [];
  const directories: DescriptorBoundBridgeDirectory[] = [];
  const failedPaths: Array<{ path: string; reason: WorkspaceBridgeFailedPathReason }> = [];
  const oversizedFiles: { path: string; size?: number }[] = [];
  // Depth-first by descriptor: each level opens one name under its parent, so
  // a folder chain of any depth walks without a full-path syscall.
  const stack: Array<{ fd: number; path: string; owned: boolean }> = [{ fd: rootFd, path: "", owned: false }];
  let scannedEntries = 0;
  let selectedBytes = 0;
  let selectionComplete = true;
  try {
    while (stack.length > 0) {
      const frame = stack.pop();
      if (!frame) break;
      try {
        const names: string[] = [];
        forEachDirectoryNameAt(frame.fd, (name) => {
          scannedEntries++;
          if (scannedEntries > MAX_BRIDGE_SCANNED_ENTRIES) {
            throw new BridgeEntryLimitError();
          }
          names.push(name);
        });
        names.sort();
        for (const name of names) {
          const path = frame.path ? `${frame.path}/${name}` : name;
          if (rootKind === "project" && isIgnoredWorkspacePath(path, projectIgnore)) continue;
          if (
            rootKind === "chat_context" &&
            (isProviderStateScratchPath(path) || isWorkspaceProviderCapabilityPath(path))
          ) {
            continue;
          }
          const childFd = openEnumeratedDirectoryChildFd(frame.fd, name);
          if (childFd !== null) {
            if (rootKind === "project" && isIgnoredWorkspacePath(path, projectIgnore, true)) {
              closeSync(childFd);
              continue;
            }
            // A folder whose path cannot exist under a sandbox root takes its
            // whole subtree with it. Like an ignored folder it is excluded, not
            // lost: it never enters the baseline, so no pull can delete it, and
            // the restore still completes. The count is the visible record.
            if (!fitsBridgePathLimits(path)) {
              closeSync(childFd);
              bump(skipped, BRIDGE_PATH_TOO_LONG_SKIP_REASON);
              continue;
            }
            if (rootKind === "project") {
              if (directories.length >= limits.maxDirectories) {
                bump(skipped, "directory_count_cap");
                selectionComplete = false;
              } else {
                const identity = fstatSync(childFd);
                directories.push({ path, identity: { dev: identity.dev, ino: identity.ino } });
              }
            }
            stack.push({ fd: childFd, path, owned: true });
            continue;
          }
          if (!fitsBridgePathLimits(path)) {
            bump(skipped, BRIDGE_PATH_TOO_LONG_SKIP_REASON);
            continue;
          }
          if (!isWorkspacePullPathAllowed(path, rootKind, projectIgnore)) continue;
          const read = readFileAtBoundedResult(frame.fd, name, MAX_BRIDGE_FILE_BYTES);
          if (read.kind === "untrusted" && read.reason === "oversized") {
            bump(skipped, "oversized");
            if (oversizedFiles.length < MAX_BRIDGE_OVERSIZED_SAMPLES) {
              oversizedFiles.push(typeof read.size === "number" ? { path, size: read.size } : { path });
            }
            // The sample is bounded and diagnostic; the failed path is the
            // durable record. Without it a restore could report `completed`
            // while an oversized file was never written, and the next pull
            // would authorize deleting it as absent.
            failedPaths.push({ path, reason: "oversized" });
            selectionComplete = false;
            continue;
          }
          if (read.kind !== "data") {
            bump(skipped, "read_failed");
            selectionComplete = false;
            failedPaths.push({ path, reason: "read_failed" });
            continue;
          }
          const file = { path, content: read.data, identity: read.identity };
          if (!shouldSelect(file)) continue;
          if (files.length >= limits.maxFiles) {
            bump(skipped, "file_count_cap");
            selectionComplete = false;
            continue;
          }
          if (selectedBytes + file.content.byteLength > limits.maxBytes) {
            bump(skipped, "total_cap");
            selectionComplete = false;
            continue;
          }
          files.push(file);
          selectedBytes += file.content.byteLength;
        }
      } finally {
        if (frame.owned) closeSync(frame.fd);
      }
    }
  } catch (error) {
    for (const frame of stack) {
      if (frame.owned) closeSync(frame.fd);
    }
    if (error instanceof BridgeEntryLimitError) {
      bump(skipped, "entry_count_cap");
      selectionComplete = false;
    } else {
      throw error;
    }
  }
  return {
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    directories: directories.sort((left, right) => left.path.localeCompare(right.path)),
    selectionComplete,
    failedPaths,
    oversizedFiles,
  };
}

export interface WorkspaceBridgeResult extends WorkspaceBaselineLostReport {
  /** Whether project-path deletion observations are authoritative for durable sync. */
  completion: "completed" | "incomplete";
  count: number;
  bytes: number;
  /** Host files removed because the agent deleted them in the sandbox (pull only). */
  deleted: number;
  /** Host-relative regular files whose bytes were created or changed by this pull. */
  changedPaths: string[];
  /** Host-relative project files removed from the host on pull or from the sandbox on push. */
  deletedPaths: string[];
  /** Host-relative empty directories removed because the agent issued a bare rmdir. */
  deletedDirectoryPaths?: string[];
  /** Host-relative directories created because the agent made them in the sandbox. */
  changedDirectoryPaths?: string[];
  /**
   * Regular project files the sandbox held, from its complete manifest (pull
   * only). Absent when that manifest was not read or not complete: an unread
   * tree is not an empty one.
   */
  sandboxProjectFiles?: number;
  skipped: Record<string, number>;
  /** Project-root pull truncation surfaced to the successful-turn notice seam. */
  truncation?: WorkspacePullTruncation;
  /**
   * Host-relative files this pull refused to write because another writer
   * created them inside the pull's snapshot-to-write window. That version is retained.
   */
  staleBaseConflictPaths?: string[];
  /** Host-relative files this pull deleted although they changed elsewhere since push; restorable for 30 days. */
  overwrittenDeletedPaths?: string[];
  /**
   * Bounded sample of files the per-file cap rejected. Present only where a
   * caller needs to explain the rejection; absent is not "none skipped" —
   * `skipped.oversized` remains the count of record.
   */
  oversizedFiles?: WorkspaceBridgeOversizedFile[];
  /**
   * Persistent restore only: which root's selection aborted the restore. At most
   * one root can record it, because every abort site stops the restore there.
   *
   * `skipped` is a single histogram shared by both roots, so a crossed cap alone
   * cannot say WHICH tree crossed it. The diagnosis needs that: a cap crossed in
   * the designer's project files is something they can fix, while the same cap
   * crossed in this chat's Studio-managed context is not, and the two must not
   * be explained with the same prose.
   */
  incompleteRoot?: WorkspaceBridgeRootKind;
  /**
   * Rel paths whose transfer failed. On push the caller MUST feed these into
   * the next pull's `pushFailedRelPaths`: a file that never reached the sandbox
   * is absent for reasons other than agent deletion, and the deletion pass
   * would otherwise destroy it on the host.
   */
  failedPaths: WorkspaceBridgeFailedPath[];
  /**
   * Exact push-time files that may later be interpreted as agent deletions.
   * Pull callers must pass this back unchanged; current host files are not a
   * safe deletion baseline because another chat may create or edit them while
   * this sandbox turn is running.
   */
  deletionBaseline?: WorkspaceBridgeDeletionBaseline;
}

export interface WorkspacePullTruncation {
  kind: "transient" | "structural";
  /** Whether the push baseline and pull manifest together authorize deletion checks. */
  manifestComplete: boolean;
  /** Effective result after manifests, push failures, pull failures, and empty-enumeration checks. */
  deletionAuthorized: boolean;
  fileCountCap: number;
  totalCap: number;
  oversized: number;
  manifestEntryCap: number;
  manifestBytesCap: number;
  directoryCap: number;
  scanEntryCap?: number;
  readFailed?: number;
  transferFailed?: number;
  /** Number of bounded content-selection rounds attempted in this pull. */
  roundsAttempted?: number;
}

export interface WorkspaceBridgeFailedPath {
  root: WorkspaceBridgeRootKind;
  path: string;
  /**
   * Why this exact path was not transferred, named with the same literal the
   * skip histogram counts it under. The settlement receipt joins paths to
   * counts by this reason: a path labelled with a reason no bridge bumps is
   * dropped from the join, and the turn reports `loss.certainty: "unknown"`
   * instead of naming the files the user lost.
   */
  reason: WorkspaceBridgeFailedPathReason;
}

/** Reasons a bridge records against an exact collected path. */
export const WORKSPACE_BRIDGE_FAILED_PATH_REASONS = [
  "read_failed",
  "transfer_failed",
  "directory_create_failed",
  "directory_transfer_failed",
  "removal_failed",
  // Push has no `oversizedFiles` channel -- only the collectors that build a
  // bridge-root result do. Without this reason an oversized push loss has
  // nowhere to be recorded and disappears from both `completion` and the next
  // pull's deletion authorization.
  "oversized",
] as const;
export type WorkspaceBridgeFailedPathReason = (typeof WORKSPACE_BRIDGE_FAILED_PATH_REASONS)[number];

/**
 * One file the per-file cap rejected. The `skipped.oversized` histogram alone
 * cannot tell a designer WHICH file to shrink, so the path (and its size, when
 * the leaf's own stat exceeded the cap) is retained for diagnosis.
 */
export interface WorkspaceBridgeOversizedFile {
  root: WorkspaceBridgeRootKind;
  path: string;
  size?: number;
}

/** Diagnostic sample only — never a complete inventory of oversized files. */
const MAX_BRIDGE_OVERSIZED_SAMPLES = 8;

export interface WorkspaceBridgeDeletionBaselineFile {
  path: string;
  size: number;
  digest: string;
}

export interface WorkspaceBridgeDeletionBaselineRoot {
  files: WorkspaceBridgeDeletionBaselineFile[];
  directories?: WorkspaceBridgeDeletionBaselineDirectory[];
  selectionComplete: boolean;
  /** Push-side causes retained so a later pull can explain withheld deletion honestly. */
  incompleteness?: WorkspaceBridgePushIncompleteness;
}

export interface WorkspaceBridgePushIncompleteness {
  fileCountCap: number;
  totalCap: number;
  oversized: number;
  scanEntryCap: number;
  directoryCountCap: number;
  readFailed: number;
  transferFailed: number;
}

export interface WorkspaceBridgeDeletionBaselineDirectory {
  path: string;
  dev: DirectoryIdentity["dev"];
  ino: DirectoryIdentity["ino"];
}

export interface WorkspaceBridgeDeletionBaseline {
  project: WorkspaceBridgeDeletionBaselineRoot;
  chatContext: WorkspaceBridgeDeletionBaselineRoot;
  /**
   * The project `ignore` rules this push enumerated under. A complete project
   * selection is complete only for the paths these rules admitted: a path they
   * excluded was never looked at, so its absence from `project.files` does not
   * mean it was absent from the host.
   */
  projectIgnore: WorkspaceIgnoreRules;
}

function workspaceBridgePushIncompleteness(
  skipped: Readonly<Record<string, number>>,
): WorkspaceBridgePushIncompleteness | undefined {
  const incompleteness: WorkspaceBridgePushIncompleteness = {
    fileCountCap: skipped.file_count_cap ?? 0,
    totalCap: skipped.total_cap ?? 0,
    oversized: skipped.oversized ?? 0,
    scanEntryCap: skipped.entry_count_cap ?? 0,
    directoryCountCap: skipped.directory_count_cap ?? 0,
    readFailed: skipped.read_failed ?? 0,
    transferFailed: (skipped.transfer_failed ?? 0) + (skipped.directory_transfer_failed ?? 0),
  };
  return Object.values(incompleteness).some((count) => count > 0) ? incompleteness : undefined;
}

function resolveSandboxBridgeRoots(
  workspaceDir: string,
  opts: {
    chatContextRoot?: string | null;
    sandboxProjectRoot?: string;
    sandboxChatContextRoot?: string;
  },
): { projectRoot: string; chatContextRoot: string | null } {
  const mapped = opts.sandboxProjectRoot !== undefined || opts.sandboxChatContextRoot !== undefined;
  if (
    (opts.chatContextRoot && mapped && (!opts.sandboxProjectRoot || !opts.sandboxChatContextRoot)) ||
    (!opts.chatContextRoot && opts.sandboxChatContextRoot !== undefined)
  )
    throw new Error("workspace bridge sandbox roots are incomplete");
  const projectRoot = opts.sandboxProjectRoot ?? resolve(workspaceDir);
  const chatContextRoot = opts.chatContextRoot ? (opts.sandboxChatContextRoot ?? resolve(opts.chatContextRoot)) : null;
  // A bridged path is checked against PATH_MAX relative to its root, which
  // holds only while the root stays inside the bytes reserved for it.
  const fitsRootReserve = (root: string) => Buffer.byteLength(root) <= MAX_BRIDGE_ROOT_PATH_BYTES;
  if (
    !isAbsolute(projectRoot) ||
    projectRoot === "/" ||
    resolve(projectRoot) !== projectRoot ||
    !fitsRootReserve(projectRoot) ||
    (chatContextRoot !== null &&
      (!isAbsolute(chatContextRoot) ||
        chatContextRoot === "/" ||
        resolve(chatContextRoot) !== chatContextRoot ||
        !fitsRootReserve(chatContextRoot)))
  )
    throw new Error("workspace bridge sandbox roots are invalid");
  return { projectRoot, chatContextRoot };
}

/**
 * Removes the provider login stores a turn may have left in the sandbox copy of
 * a chat's context (`provider-credential-stores.ts`), before the provider
 * starts, so no later turn of the chat, whoever sends it, finds one there.
 * False when the command failed or left one; each caller fails its own way.
 */
async function sandboxProviderCredentialStoresRemoved(
  sb: Pick<SandboxHandle, "runCommand" | "workspaceRoot">,
  sandboxChatContextRoot: string,
): Promise<boolean> {
  const result = await sb
    .runCommand(
      "sh",
      [
        "-c",
        REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT,
        "provider-credential-store-cleanup",
        sandboxChatContextRoot,
      ],
      { cwd: sb.workspaceRoot, trustedControlPlane: "file-bridge" },
    )
    .catch((error: unknown) => {
      log.warn("sandbox provider credential store cleanup failed", { error_name: errorName(error) });
      return null;
    });
  if (result && result.exitCode !== 0) {
    log.warn("sandbox provider credential store cleanup failed", { exit_code: result.exitCode });
  }
  return result?.exitCode === 0;
}

/** Host copies go before the push selects the chat context; a failure is a host context failure. */
function removeHostProviderCredentialStoresBeforePush(contextFd: number): void {
  try {
    removeHostProviderCredentialStores(contextFd);
  } catch (error) {
    log.warn("host provider credential store cleanup failed", { error_name: errorName(error) });
    throw hostContextEnumerationFailure(
      "push",
      { files: [], selectionComplete: true, failedPaths: ["provider credential store"] },
      bridgeLimits("push"),
    );
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Mirror the host task workspace INTO the sandbox (host → sandbox), before a turn. */
export async function pushWorkspaceToSandbox(
  sb: SandboxHandle,
  workspaceDir: string,
  opts: {
    incremental?: boolean;
    chatContextRoot?: string | null;
    /** Server-derived physical destination matching the active filesystem policy. */
    sandboxProjectRoot?: string;
    /** Server-derived physical context destination matching the active filesystem policy. */
    sandboxChatContextRoot?: string;
    /** Held-lock assertion checked before every runner-side mutation batch. */
    assertSandboxWriteAllowed?: () => void;
    /** Focused-test seam. Production callers cannot raise the shared defaults. */
    limitsForTestOnly?: WorkspaceBridgeTransferLimits;
  } = {},
): Promise<WorkspaceBridgeResult> {
  opts.assertSandboxWriteAllowed?.();
  const sandboxRoots = resolveSandboxBridgeRoots(workspaceDir, opts);
  const transferLimits = narrowedWorkspaceBridgeTransferLimitsForTest(opts.limitsForTestOnly);
  // On a project VM the project root IS the project Drive; the host cache never writes onto it.
  // Push therefore never walks the host project copy, and pull returns before reading its baseline;
  // hashing that cache would only freeze the worker event loop on large projects.
  // The empty project baseline is marked incomplete, so it can authorize no deletion.
  const projectOnDrive = projectIdFromProjectVmName(sb.name) !== null;
  const skipped: Record<string, number> = {};
  const deletionBaseline: WorkspaceBridgeDeletionBaseline = {
    project: { files: [], directories: [], selectionComplete: !projectOnDrive },
    chatContext: { files: [], directories: [], selectionComplete: true },
    projectIgnore: NO_WORKSPACE_IGNORE_RULES,
  };
  const priorProvenance =
    opts.incremental === true ? await readWorkspacePushProvenance(workspaceDir, opts.chatContextRoot) : null;
  const invalidated = await invalidateWorkspacePushProvenance(workspaceDir, opts.chatContextRoot);
  opts.assertSandboxWriteAllowed?.();
  const trustedProvenance =
    invalidated &&
    priorProvenance?.name === sb.name &&
    typeof sb.runtimeSessionId === "string" &&
    priorProvenance.runtimeSessionId === sb.runtimeSessionId
      ? priorProvenance
      : null;
  const regularBudget: WorkspacePushRegularBudget = { count: 0, bytes: 0 };
  const failedPaths: WorkspaceBridgeFailedPath[] = [];
  let count = 0;
  let bytes = 0;
  let deleted = 0;
  const deletedPaths: string[] = [];
  // Retain the canonical project descriptor through ignore loading, deletion
  // reconciliation, dot-gate, and enumeration so every decision sees one root.
  const projectRootHandle = projectOnDrive ? null : await open(resolve(workspaceDir), DIRECTORY_OPEN_FLAGS);
  try {
    const currentProjectIgnore = projectRootHandle
      ? await loadProjectIgnoreRules(hostWorkspaceIgnoreFileReader(projectRootHandle.fd), {
          direction: "push",
          workspace: workspaceDir,
        })
      : NO_WORKSPACE_IGNORE_RULES;
    deletionBaseline.projectIgnore = currentProjectIgnore;
    opts.assertSandboxWriteAllowed?.();
    const reconciled = await reconcileHostDeletedProvenanceFiles({
      sb,
      provenance: trustedProvenance,
      sandboxProjectRoot: sandboxRoots.projectRoot,
      projectRootFd: projectRootHandle?.fd ?? null,
      ignoreRules: currentProjectIgnore,
      chatContextRoot: opts.chatContextRoot,
      sandboxChatContextRoot: sandboxRoots.chatContextRoot,
      assertRemoveAllowed: opts.assertSandboxWriteAllowed,
      onFailure: ({ root, path, reason }) => {
        if (reason === "probe_failed") {
          bump(skipped, "deletion_probe_withheld");
          log.warn("workspace deletion probe withheld", { root, path });
          return;
        }
        bump(skipped, "removal_failed");
        failedPaths.push({ root, path, reason: "removal_failed" });
      },
    });
    deleted += reconciled.length;
    deletedPaths.push(...reconciled.filter(({ root }) => root === "project").map(({ path }) => path));
    // Empty buckets have no file to carry them; batch promised directories before first token.
    // Each remote call has fixed latency, while failures still drain and report per path.
    const createdPromisedDirectories = await createSandboxDirectories(
      sb,
      WORKSPACE_PROMISED_DIRECTORIES.map((directory) => ({
        path: directory,
        absolutePath: join(sandboxRoots.projectRoot, directory),
      })),
      { assertWriteAllowed: opts.assertSandboxWriteAllowed },
    );
    for (const path of createdPromisedDirectories.failedPaths) {
      bump(skipped, "directory_create_failed");
      failedPaths.push({ root: "project", path, reason: "directory_create_failed" });
    }
    const writes = createProvenanceAwareWriteQueue({
      sb,
      provenance: trustedProvenance,
      skipped,
      onTransfer: (transferred) => {
        count += transferred.count;
        bytes += transferred.bytes;
        failedPaths.push(...transferred.failedPaths);
      },
      assertWriteAllowed: opts.assertSandboxWriteAllowed,
    });
    if (opts.chatContextRoot) {
      opts.assertSandboxWriteAllowed?.();
      // A store left in the sandbox is a context push failure: admission stops
      // the turn and quarantines the sandbox, as for a context file that did not land.
      if (!(await sandboxProviderCredentialStoresRemoved(sb, sandboxRoots.chatContextRoot as string))) {
        throw sandboxContextWriteFailure("push", null, 1, bridgeLimits("push"));
      }
      const contextFd = await openInitializedChatContextFd(workspaceDir, opts.chatContextRoot);
      try {
        removeHostProviderCredentialStoresBeforePush(contextFd);
        const contextPush = await pushImmutablePagedChatContext({
          contextRootFd: contextFd,
          sandboxDestination: sandboxRoots.chatContextRoot as string,
          transferLimits,
          trustedDigests: trustedProvenance?.chatContext,
          skipped,
          policy: {
            pathIsAllowed: isWorkspacePullPathAllowed,
          },
          writePage: async (page) => {
            opts.assertSandboxWriteAllowed?.();
            await detectChatContextBothSidesChanged(sb, trustedProvenance, page);
            const transferred = await writeSandboxFilesInBatches(
              sb,
              page.map((file) => ({
                path: file.destinationPath,
                content: file.content,
                sourcePath: { root: "chat_context" as const, path: file.path },
                failedPath: { root: "chat_context" as const, path: file.path, reason: "transfer_failed" as const },
              })),
              skipped,
              opts.assertSandboxWriteAllowed,
            );
            return {
              count: transferred.count,
              bytes: transferred.bytes,
              failedPaths: transferred.failedPaths.map((file) => file.path),
            };
          },
        });
        deletionBaseline.chatContext.files = contextPush.baseline.files;
        deletionBaseline.chatContext.selectionComplete = contextPush.selectionComplete;
        count += contextPush.count;
        bytes += contextPush.bytes;
        failedPaths.push(
          ...contextPush.failedPaths.map((path) => ({
            root: "chat_context" as const,
            path,
            reason: "transfer_failed" as const,
          })),
        );
        if (!contextPush.selectionComplete) {
          throw hostContextEnumerationFailure(
            "push",
            {
              files: contextPush.baseline.files,
              selectionComplete: false,
              failedPaths: contextPush.failedPaths,
            },
            bridgeLimits("push"),
          );
        }
      } finally {
        closeSync(contextFd);
      }
      if (failedPaths.some((failedPath) => failedPath.root === "chat_context")) {
        throw sandboxContextWriteFailure(
          "push",
          { count, bytes },
          countContextFailures(failedPaths),
          bridgeLimits("push"),
        );
      }
    }
    if (projectRootHandle) {
      const projectIgnore = currentProjectIgnore;
      // Budget-sized stages, so a project over one stage's budget arrives whole.
      const { finalStage: collectedProject, baseline: projectBaseline } = await pushProjectRootInStages({
        sb,
        sandboxProjectRoot: sandboxRoots.projectRoot,
        firstStageLimits: {
          maxFiles: Math.max(0, transferLimits.maxFiles - regularBudget.count),
          maxBytes: Math.max(0, transferLimits.maxBytes - regularBudget.bytes),
          maxDirectories: transferLimits.maxDirectories,
        },
        stageLimits: transferLimits,
        trustedDigests: trustedProvenance?.project,
        digest: sha256,
        skipped,
        failedPaths,
        assertWriteAllowed: opts.assertSandboxWriteAllowed,
        collect: (stageSkipped, limits, shouldSelect) =>
          collectBridgeRootFilesAt(projectRootHandle.fd, "project", stageSkipped, limits, shouldSelect, projectIgnore),
        queueWrite: writes.queue,
      });
      deletionBaseline.project.files.push(...projectBaseline);
      deletionBaseline.project.selectionComplete = collectedProject.selectionComplete;
      deletionBaseline.project.directories = collectedProject.directories.map((directory) => ({
        path: directory.path,
        dev: directory.identity.dev,
        ino: directory.identity.ino,
      }));
      failedPaths.push(
        ...collectedProject.failedPaths.map((entry) => ({
          root: "project" as const,
          path: entry.path,
          reason: entry.reason,
        })),
      );
    }
    await writes.flush();
    if (opts.chatContextRoot && failedPaths.some((failedPath) => failedPath.root === "chat_context")) {
      throw sandboxContextWriteFailure("push", regularBudget, countContextFailures(failedPaths), bridgeLimits("push"));
    }
    deletionBaseline.project.incompleteness = workspaceBridgePushIncompleteness(skipped);
    return {
      completion:
        projectOnDrive ||
        (deletionBaseline.project.selectionComplete && !failedPaths.some((failedPath) => failedPath.root === "project"))
          ? "completed"
          : "incomplete",
      count,
      bytes,
      deleted,
      changedPaths: [],
      deletedPaths,
      deletedDirectoryPaths: [],
      skipped,
      failedPaths,
      deletionBaseline,
    };
  } finally {
    await projectRootHandle?.close();
  }
}
/**
 * Restore an authoritative host workspace into a freshly acquired persistent
 * sandbox. Unlike the ordinary per-turn push this selector carries completed
 * paths forward between stages, rather than repeating the first capped set.
 *
 * Each stage retains the normal bridge ceilings. A result is completed only
 * after a final traversal finds no eligible path left to transfer. Callers
 * must keep the persistent-runtime restore marker unset for an incomplete
 * result and retire that sandbox before provider execution.
 *
 * Failure is reported by RETURNING an incomplete result — never by throwing —
 * for both roots, so one caller (`completeRequiredWorkspaceRestore`) can read
 * one diagnosis. `incompleteRoot` says which root gave up.
 */
export async function restorePersistentWorkspaceToSandbox(
  sb: SandboxHandle,
  workspaceDir: string,
  opts: {
    chatContextRoot?: string | null;
    sandboxProjectRoot?: string;
    sandboxChatContextRoot?: string;
    drivePrefillEligible?: boolean;
    /** Focused-test seam. Production callers cannot raise the shared defaults. */
    limitsForTestOnly?: WorkspaceBridgeTransferLimits;
  } = {},
): Promise<WorkspaceBridgeResult> {
  const sandboxRoots = resolveSandboxBridgeRoots(workspaceDir, opts);
  // A newly created or newly woken VM has a fresh local project disk, so a
  // verified cache prefill still uses restore semantics and its deletion baseline.
  const drivePrefill = await prefillProjectWorkspaceFromDrive({
    sandbox: sb,
    workspaceDir,
    projectRoot: sandboxRoots.projectRoot,
    freshSession: opts.drivePrefillEligible === true,
  });
  const transferLimits = narrowedWorkspaceBridgeTransferLimitsForTest(opts.limitsForTestOnly);
  const skipped: Record<string, number> = {};
  const failedPaths: WorkspaceBridgeFailedPath[] = [];
  // Restore is the one bridge direction whose failure locks a project out of
  // Studio, so it retains WHICH files the per-file cap rejected — the count
  // alone cannot tell a designer what to shrink.
  const oversizedFiles: WorkspaceBridgeOversizedFile[] = [];
  const recordOversized = (
    root: WorkspaceBridgeRootKind,
    entries: readonly { path: string; size?: number }[],
  ): void => {
    for (const entry of entries) {
      if (oversizedFiles.length >= MAX_BRIDGE_OVERSIZED_SAMPLES) return;
      oversizedFiles.push({ root, ...entry });
    }
  };
  const deletionBaseline: WorkspaceBridgeDeletionBaseline = {
    project: { files: [], directories: [], selectionComplete: true },
    chatContext: { files: [], directories: [], selectionComplete: true },
    projectIgnore: NO_WORKSPACE_IGNORE_RULES,
  };
  const baselineFiles = {
    project: new Map<string, WorkspaceBridgeDeletionBaselineFile>(),
    chat_context: new Map<string, WorkspaceBridgeDeletionBaselineFile>(),
  };
  const baselineProjectDirectories = new Map<string, WorkspaceBridgeDeletionBaselineDirectory>();
  let count = 0;
  let bytes = 0;
  // Set by whichever root's selection aborts the restore; see
  // `WorkspaceBridgeResult.incompleteRoot`. `??=` is defensive only — every
  // assignment below is followed by a return or a break out of the restore.
  let incompleteRoot: WorkspaceBridgeRootKind | undefined;
  const isTerminalSelectionFailure = (before: Record<string, number>): boolean =>
    ["oversized", "read_failed", "directory_count_cap", "entry_count_cap"].some(
      (reason) => (skipped[reason] ?? 0) > (before[reason] ?? 0),
    );

  const copyRootInStages = async (
    rootFd: number,
    root: WorkspaceBridgeRootKind,
    sandboxRoot: string,
    pathPrefix = "",
    projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
  ): Promise<boolean> => {
    // The completed-path map is the deterministic stage selector. It prevents
    // the next traversal from re-sending an earlier capped set; a changed file
    // is deliberately removed and selected again so restore converges only on
    // a stable scan.
    const transferred = new Map<string, string>();
    // Directories this call already created in the sandbox, so stages 2..N skip
    // the remote round trip instead of repeating the entire fan-out.
    const createdDirectories = new Set<string>();
    const baseline = baselineFiles[root];
    let awaitingReconciliation = false;
    let reconciliationRetries = 0;
    // Every stage re-walks the same tree, so a path too long for the sandbox is
    // counted once per restore, not once per stage.
    const tooLongBefore = skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON] ?? 0;
    // A stable workspace may need any number of independently capped transfer
    // stages. Only a source that changes during the final reconciliation is
    // bounded, so a large but stable project never fails merely by size.
    while (true) {
      const before = { ...skipped };
      const seenPaths = new Set<string>();
      const selectUntransferred = (file: DescriptorBoundBridgeFile): boolean => {
        const path = pathPrefix ? `${pathPrefix}/${file.path}` : file.path;
        seenPaths.add(path);
        const digest = sha256(file.content);
        baseline.set(path, { path, size: file.content.byteLength, digest });
        if (transferred.get(path) === digest) return false;
        if (root === "project" && drivePrefill.get(path) === digest) {
          bump(skipped, PROJECT_DRIVE_SKIP_REASON);
          transferred.set(path, digest);
          return false;
        }
        transferred.delete(path);
        return true;
      };
      const collected = collectBridgeRootFilesAt(
        rootFd,
        root,
        skipped,
        transferLimits,
        selectUntransferred,
        projectIgnore,
      );
      const tooLongThisWalk =
        (skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON] ?? 0) - (before[BRIDGE_PATH_TOO_LONG_SKIP_REASON] ?? 0);
      if (tooLongThisWalk > 0) skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON] = tooLongBefore + tooLongThisWalk;
      recordOversized(
        root,
        collected.oversizedFiles.map((entry) => ({
          ...entry,
          path: pathPrefix ? `${pathPrefix}/${entry.path}` : entry.path,
        })),
      );
      if (root === "project" && transferred.size === 0) {
        for (const directory of collected.directories) {
          const path = pathPrefix ? `${pathPrefix}/${directory.path}` : directory.path;
          baselineProjectDirectories.set(path, { path, dev: directory.identity.dev, ino: directory.identity.ino });
        }
      }
      if (isTerminalSelectionFailure(before) || collected.failedPaths.length > 0) {
        failedPaths.push(
          ...collected.failedPaths.map((entry) => ({
            root,
            path: pathPrefix ? `${pathPrefix}/${entry.path}` : entry.path,
            reason: entry.reason,
          })),
        );
        return false;
      }
      // A file can disappear between stages. Remove its earlier staged copy
      // before accepting completion, otherwise a restore could claim a host
      // snapshot while retaining bytes that no longer belong to it.
      for (const path of [...transferred.keys()]) {
        if (seenPaths.has(path)) continue;
        try {
          await sb.removeFile(join(sandboxRoot, path));
        } catch {
          bump(skipped, "removal_failed");
          failedPaths.push({ root, path, reason: "removal_failed" });
          return false;
        }
        transferred.delete(path);
        baseline.delete(path);
      }
      // The loop above only reaches paths an earlier stage transferred. A path
      // an earlier stage's budget cut was digested into the baseline without
      // ever reaching the sandbox, so when this walk no longer sees it on the
      // host nothing removes it. The pull reads a baseline path missing from the
      // sandbox as a file the agent deleted, so it would delete the host's copy
      // of a file it never gave the agent. The baseline is what the sandbox
      // holds, so drop every path this walk did not see.
      for (const path of [...baseline.keys()]) {
        if (!seenPaths.has(path)) baseline.delete(path);
      }
      // A capped restore re-observes the same tree on every stage. Directories
      // this restore already created are ours alone and nothing removes them
      // mid-restore, so a large workspace pays the fan-out once instead of once
      // per staged chunk. The fan-out still completes before this stage's writes.
      const pendingDirectories = collected.directories.flatMap((directory) => {
        const path = pathPrefix ? `${pathPrefix}/${directory.path}` : directory.path;
        if (createdDirectories.has(path)) return [];
        return [{ path, absolutePath: join(sandboxRoot, path) }];
      });
      // Restore aborts the stage on the first failed directory, so there is no
      // value in attempting the rest — and real cost, since each mkdir is a
      // retried remote call.
      const createdStageDirectories = await createSandboxDirectories(sb, pendingDirectories, {
        stopOnFirstFailure: true,
      });
      const failedDirectories = new Set(createdStageDirectories.failedPaths);
      for (const directory of pendingDirectories) {
        if (!failedDirectories.has(directory.path)) createdDirectories.add(directory.path);
      }
      const firstFailedDirectory = createdStageDirectories.failedPaths[0];
      if (firstFailedDirectory !== undefined) {
        bump(skipped, "directory_transfer_failed");
        failedPaths.push({ root, path: firstFailedDirectory, reason: "directory_transfer_failed" });
        return false;
      }
      const writes = collected.files.map((file) => {
        const path = pathPrefix ? `${pathPrefix}/${file.path}` : file.path;
        return {
          path: join(sandboxRoot, path),
          content: file.content,
          failedPath: { root, path, reason: "transfer_failed" },
        } satisfies WorkspaceSandboxWriteFile;
      });
      const transferredStage = await writeSandboxFilesInBatches(sb, writes, skipped);
      count += transferredStage.count;
      bytes += transferredStage.bytes;
      failedPaths.push(...transferredStage.failedPaths);
      if (transferredStage.failedPaths.length > 0) return false;
      for (const file of collected.files) {
        const path = pathPrefix ? `${pathPrefix}/${file.path}` : file.path;
        transferred.set(path, sha256(file.content));
      }
      // A stage that wrote bytes is not itself a stable completion point: the
      // host can change after its descriptor read and before the sandbox write.
      // Require one subsequent no-write traversal as the deterministic
      // reconciliation point; a non-converging source exhausts the stage cap.
      if (collected.selectionComplete && collected.files.length === 0) return true;
      if (collected.selectionComplete && awaitingReconciliation) {
        reconciliationRetries++;
        if (reconciliationRetries > MAX_PERSISTENT_RESTORE_RECONCILIATION_RETRIES) {
          bump(skipped, "persistent_restore_reconciliation_cap");
          return false;
        }
      }
      awaitingReconciliation = collected.selectionComplete;
      // A capped traversal with no selected path means a terminal condition
      // (for example an oversized entry) was encountered. Never spin.
      if (collected.files.length === 0) return false;
    }
  };

  // Batched for the same reason as the push fan-out above. Restore treats any
  // failure as terminal, so it stops at the first one instead of draining.
  const createdRestoreDirectories = await createSandboxDirectories(
    sb,
    WORKSPACE_PROMISED_DIRECTORIES.map((directory) => ({
      path: directory,
      absolutePath: join(sandboxRoots.projectRoot, directory),
    })),
    { stopOnFirstFailure: true },
  );
  for (const path of createdRestoreDirectories.failedPaths) {
    bump(skipped, "directory_create_failed");
    failedPaths.push({ root: "project", path, reason: "directory_create_failed" });
  }
  if (failedPaths.length > 0) {
    incompleteRoot ??= "project";
    return incompletePersistentRestoreResult();
  }

  if (opts.chatContextRoot) {
    const contextFd = await openInitializedChatContextFd(workspaceDir, opts.chatContextRoot);
    let contextComplete: boolean;
    try {
      // A restore is not proof of a fresh disk (a quarantined sandbox may come
      // back), so both sides lose their stores before any context lands.
      contextComplete = await sandboxProviderCredentialStoresRemoved(sb, sandboxRoots.chatContextRoot as string);
      removeHostProviderCredentialStores(contextFd);
      if (contextComplete) {
        contextComplete = await copyRootInStages(contextFd, "chat_context", sandboxRoots.chatContextRoot as string);
      }
    } catch (error) {
      log.warn("restore chat context failed", { error_name: errorName(error) });
      contextComplete = false;
    } finally {
      closeSync(contextFd);
    }
    // Required context remains fail-closed, but returns the selector's evidence;
    // a bare error would lose counters and misdiagnose a stable cap as "missing".
    if (!contextComplete) {
      deletionBaseline.chatContext.selectionComplete = false;
      incompleteRoot ??= "chat_context";
      return incompletePersistentRestoreResult();
    }
  }

  const projectRootHandle = await open(resolve(workspaceDir), DIRECTORY_OPEN_FLAGS);
  try {
    if (failedPaths.length === 0 && deletionBaseline.project.selectionComplete) {
      deletionBaseline.projectIgnore = await loadProjectIgnoreRules(
        hostWorkspaceIgnoreFileReader(projectRootHandle.fd),
        {
          direction: "restore",
          workspace: workspaceDir,
        },
      );
      deletionBaseline.project.selectionComplete = await copyRootInStages(
        projectRootHandle.fd,
        "project",
        sandboxRoots.projectRoot,
        "",
        deletionBaseline.projectIgnore,
      );
      if (!deletionBaseline.project.selectionComplete) incompleteRoot ??= "project";
    }
  } finally {
    await projectRootHandle.close();
  }

  deletionBaseline.project.files = [...baselineFiles.project.values()].sort((a, b) => a.path.localeCompare(b.path));
  deletionBaseline.chatContext.files = [...baselineFiles.chat_context.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  deletionBaseline.project.directories = [...baselineProjectDirectories.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const complete =
    deletionBaseline.project.selectionComplete &&
    deletionBaseline.chatContext.selectionComplete &&
    failedPaths.length === 0;
  return {
    completion: complete ? "completed" : "incomplete",
    count,
    bytes,
    deleted: 0,
    changedPaths: [],
    deletedPaths: [],
    deletedDirectoryPaths: [],
    skipped,
    oversizedFiles,
    ...(incompleteRoot ? { incompleteRoot } : {}),
    failedPaths,
    deletionBaseline,
  };

  function incompletePersistentRestoreResult(): WorkspaceBridgeResult {
    return {
      completion: "incomplete",
      count,
      bytes,
      deleted: 0,
      changedPaths: [],
      deletedPaths: [],
      deletedDirectoryPaths: [],
      skipped,
      oversizedFiles,
      ...(incompleteRoot ? { incompleteRoot } : {}),
      failedPaths,
      deletionBaseline,
    };
  }
}

export function isWorkspaceBridgeDeletionSelectionComplete(input: {
  projectManifestComplete: boolean;
  chatContextManifestComplete: boolean;
}): boolean {
  return input.projectManifestComplete && input.chatContextManifestComplete;
}

function relativeParentPath(path: string): string | null {
  const parent = dirname(path);
  return parent === "." ? null : parent;
}

function writeSnapshotBoundFileAt(
  rootFd: number,
  file: WorkspacePullArchiveFile,
  prior: DescriptorBoundBridgeFile | undefined,
): { identity: DirectoryIdentity; wrote: boolean } {
  if (prior?.content.equals(file.content)) {
    const current = readFileAtBoundedResult(rootFd, file.path, MAX_BRIDGE_FILE_BYTES);
    if (
      current.kind !== "data" ||
      current.identity.dev !== prior.identity.dev ||
      current.identity.ino !== prior.identity.ino ||
      !current.data.equals(prior.content)
    ) {
      throw new Error("workspace pull snapshot changed before unchanged-file validation");
    }
    return { identity: prior.identity, wrote: false };
  }
  const parentFd = openDirectoryPathAt(rootFd, relativeParentPath(file.path));
  try {
    const fileName = basename(file.path);
    const identity = prior
      ? replaceFileInDirectoryIfBoundWithIdentity(parentFd, fileName, prior.identity, prior.content, file.content)
      : writeFileExclusiveInDirectoryAt(parentFd, fileName, file.content);
    return { identity, wrote: true };
  } finally {
    closeSync(parentFd);
  }
}

function replaceDescriptorBoundFileAt(
  rootFd: number,
  file: DescriptorBoundBridgeFile,
  replacement: Buffer | null,
): boolean {
  const parentFd = openDirectoryPathAt(rootFd, relativeParentPath(file.path));
  try {
    return replaceFileInDirectoryIfBound(parentFd, basename(file.path), file.identity, file.content, replacement);
  } finally {
    closeSync(parentFd);
  }
}

async function retainedDirectoryPathIsBound(path: string, handle: Awaited<ReturnType<typeof open>>): Promise<boolean> {
  try {
    const [pathStat, retainedStat] = await Promise.all([lstat(path), handle.stat()]);
    return (
      pathStat.isDirectory() &&
      !pathStat.isSymbolicLink() &&
      pathStat.dev === retainedStat.dev &&
      pathStat.ino === retainedStat.ino
    );
  } catch {
    return false;
  }
}

async function pullSandboxRootArchive(
  sb: SandboxHandle,
  root: string,
  rootKind: WorkspacePullRootKind,
  limits: { maxFiles: number; maxBytes: number },
  skipped: Record<string, number>,
  baselineFiles: readonly WorkspacePullBaselineEntry[],
  baselineComplete: boolean,
  pagination?: WorkspacePullPaginationState,
  timeoutMs?: number,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
) {
  return pullSandboxRootPage({
    sandbox: sb,
    root,
    scratchRoot: sb.pullScratchRoot ?? DEFAULT_WORKSPACE_PULL_SCRATCH_ROOT,
    rootKind,
    limits,
    skipped,
    baselineFiles,
    baselineComplete,
    pagination,
    timeoutMs,
    scannerIgnoreArgs: workspaceIgnoreScannerArgs(projectIgnore),
    pathIsAllowed: (path, kind) => isWorkspacePullPathAllowed(path, kind, projectIgnore),
    parseManifest: (raw, kind) => parseWorkspacePullManifestEntries(raw, kind, projectIgnore),
    parseArchive: (raw, metadata, kind) => parseWorkspacePullArchive(raw, metadata, kind, projectIgnore),
  });
}

/** Mirror the agent's sandbox output BACK to the host task workspace (sandbox → host), after a turn. */
export async function pullWorkspaceFromSandbox(
  sb: SandboxHandle,
  workspaceDir: string,
  opts: {
    /**
     * false → the deletion pass is skipped entirely. Callers set this when the
     * preceding push never ran or crashed wholesale, so "absent from the
     * sandbox" carries no signal about agent intent.
     */
    allowHostDeletions?: boolean;
    /** Root-tagged paths whose push failed this turn (`pushWorkspaceToSandbox().failedPaths`). */
    pushFailedPaths?: readonly WorkspaceBridgeFailedPath[];
    /** Exact push-time deletion candidates from `pushWorkspaceToSandbox().deletionBaseline`. */
    pushDeletionBaseline?: WorkspaceBridgeDeletionBaseline;
    /**
     * Recovery of a shared tree without its push baseline: loads the Files
     * history of the manifest paths the host already has, before any write;
     * `WorkspaceBaselineLostRecovery` decides each one.
     */
    baselineLostHistory?: WorkspaceBaselineLostHistoryLoader;
    /** Current chat's host-only provenance location. */
    chatContextRoot?: string | null;
    /** Server-derived physical source matching the active filesystem policy. */
    sandboxProjectRoot?: string;
    /** Server-derived physical context source matching the active filesystem policy. */
    sandboxChatContextRoot?: string;
    /** Focused-test seam. Production callers cannot raise the shared defaults. */
    limitsForTestOnly?: WorkspaceBridgeTransferLimits;
    /** Held-lock assertion for callers that must stop host mutations after their fence is lost. */
    assertHostWriteAllowed?: () => void;
  } = {},
): Promise<WorkspaceBridgeResult> {
  const root = resolve(workspaceDir);
  const sandboxRoots = resolveSandboxBridgeRoots(root, opts);
  const transferLimits = narrowedWorkspaceBridgeTransferLimitsForTest(opts.limitsForTestOnly);
  opts.assertHostWriteAllowed?.();
  await invalidateWorkspacePushProvenance(root, opts.chatContextRoot);
  const skipped: Record<string, number> = {};
  const failedPaths: WorkspaceBridgeFailedPath[] = [];
  const changedPaths: string[] = [];
  let count = 0;
  let bytes = 0;
  let deletedContextCount = 0;
  let contextDeletionAuthorized = !opts.chatContextRoot;
  let contextDeletionWithheld = false;
  let contextPullComplete = !opts.chatContextRoot;
  const workspaceRootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
  let contextFd: number | null = null;
  const scratchRoot = sb.pullScratchRoot ?? DEFAULT_WORKSPACE_PULL_SCRATCH_ROOT;
  const contextPagination = createWorkspacePullPaginationState(scratchRoot);
  const projectPagination = createWorkspacePullPaginationState(scratchRoot);
  // On a project VM the project root is the project Drive and Files mirrors it
  // directly; the host copy is never refreshed from it. Only the chat's private
  // context comes back to the host.
  const projectOnDrive = projectIdFromProjectVmName(sb.name) !== null;
  try {
    contextFd = opts.chatContextRoot ? await openInitializedChatContextFd(root, opts.chatContextRoot) : null;
    const contextHostBaseline =
      contextFd === null
        ? { files: [], selectionComplete: true }
        : collectChatContextPullBaseline(contextFd, skipped, {
            pathIsAllowed: isWorkspacePullPathAllowed,
          });
    if (opts.chatContextRoot && !contextHostBaseline.selectionComplete) {
      throw hostContextEnumerationFailure(
        "pull",
        { files: contextHostBaseline.files, selectionComplete: false, failedPaths: [] },
        bridgeLimits("pull"),
      );
    }

    const contextPullStartedAtMs = performance.now();
    const pullContextRound = (operationalBudget?: { maxBytes: number; timeoutMs: number }) =>
      pullSandboxRootArchive(
        sb,
        sandboxRoots.chatContextRoot as string,
        "chat_context",
        {
          ...transferLimits,
          ...(operationalBudget ? { maxBytes: Math.min(transferLimits.maxBytes, operationalBudget.maxBytes) } : {}),
        },
        skipped,
        contextHostBaseline.files,
        contextHostBaseline.selectionComplete,
        contextPagination,
        operationalBudget?.timeoutMs,
      );
    const contextPull = opts.chatContextRoot && contextFd !== null ? await pullContextRound() : null;
    if (opts.chatContextRoot && contextPull === null) {
      // No archive metadata means the sandbox command/archive itself was
      // unavailable. Do not falsely claim that Vercel returned a partial
      // selection with unknown counts; retain the generic typed failure.
      throw new WorkspaceBridgeContextIncompleteError("pull");
    }
    if (opts.chatContextRoot && !contextPull?.metadata.manifestComplete) {
      throw sandboxContextArchiveFailure("pull", contextPull?.metadata ?? null, bridgeLimits("pull"));
    }

    if (contextPull && contextFd !== null) {
      const activeContextFd = contextFd;
      const operationalPlan = workspacePullOperationalPlan(contextPagination, transferLimits);
      if (!operationalPlan) {
        throw sandboxContextArchiveFailure("pull", contextPull.metadata, bridgeLimits("pull"));
      }
      const pushFailures = splitPushFailedPaths(opts.pushFailedPaths ?? []);
      const contextPushBaseline = opts.pushDeletionBaseline?.chatContext;
      const contextManifestPaths = new Set(contextPull.manifestPaths);
      const contextDeletionComplete =
        contextPushBaseline?.selectionComplete === true &&
        contextPull.metadata.manifestComplete &&
        pushFailures.chatContext.length === 0;
      let contextDeletionPaths: string[] = [];
      const contextDeletionExpectedByPath = new Map<string, WorkspaceBridgeDeletionBaselineFile>();
      if (contextDeletionComplete && contextPushBaseline) {
        if (contextPull.manifestPaths.length === 0 && contextPushBaseline.files.length > 0) {
          bump(skipped, "delete_unsafe_empty_enumeration");
        } else {
          const failedPush = new Set(pushFailures.chatContext);
          contextDeletionPaths = contextPushBaseline.files
            .filter((file) => !contextManifestPaths.has(file.path) && !failedPush.has(file.path))
            .map((file) => file.path);
          const deletionPathSet = new Set(contextDeletionPaths);
          for (const file of contextPushBaseline.files) {
            if (deletionPathSet.has(file.path)) contextDeletionExpectedByPath.set(file.path, file);
          }
        }
      }
      contextDeletionAuthorized = contextDeletionComplete;
      if (contextPull.manifestPaths.length === 0 && (contextPushBaseline?.files.length ?? 0) > 0) {
        contextDeletionAuthorized = false;
      }
      const expectedContextByPath = new Map(contextHostBaseline.files.map((file) => [file.path, file]));
      for (const [path, expected] of contextDeletionExpectedByPath) expectedContextByPath.set(path, expected);
      const contextHostPaths = new Set(contextHostBaseline.files.map((file) => file.path));
      contextDeletionWithheld =
        opts.allowHostDeletions === false &&
        contextDeletionAuthorized &&
        contextDeletionPaths.some((path) => contextHostPaths.has(path));
      opts.assertHostWriteAllowed?.();
      const contextApply = await applyDescriptorBoundPagedChatContextPull({
        contextRootFd: activeContextFd,
        contextRootPath: opts.chatContextRoot as string,
        initialPage: contextPull,
        operationalPlan,
        deletionPaths: opts.allowHostDeletions === false ? [] : contextDeletionPaths,
        expectedBaselineByPath: expectedContextByPath,
        nextPage: (budget) => pullContextRound(budget),
        skipped,
        policy: {
          pathIsAllowed: isWorkspacePullPathAllowed,
        },
        startedAtMs: contextPullStartedAtMs,
        assertWriteAllowed: opts.assertHostWriteAllowed,
      }).catch(() => {
        throw hostContextApplyFailure(
          "pull",
          { rollbackFailed: false, appliedFiles: 0, metadata: contextPull.metadata },
          bridgeLimits("pull"),
        );
      });
      if (contextApply.cleanupFailed) bump(skipped, "cleanup_failed");
      if (contextApply.completion !== "complete") {
        bump(skipped, contextApply.diagnosis ?? "transfer_failed");
        // The diagnosis is bumped above for the histogram, but only
        // `transfer_failed` is a reason the receipt can join a path to; the
        // other two chat-context diagnoses are counted as operations and
        // carry no path, so labelling one here would drop the path instead.
        if (contextApply.failure?.path && (contextApply.diagnosis ?? "transfer_failed") === "transfer_failed") {
          failedPaths.push({ root: "chat_context", path: contextApply.failure.path, reason: "transfer_failed" });
        }
        throw hostContextApplyFailure(
          "pull",
          {
            rollbackFailed: contextApply.rollbackFailed,
            appliedFiles: contextApply.count,
            metadata: contextPull.metadata,
          },
          bridgeLimits("pull"),
        );
      }
      count += contextApply.count;
      bytes += contextApply.bytes;
      deletedContextCount = contextApply.deleted;
      contextPullComplete = true;
    }

    if (projectOnDrive) {
      return {
        completion: contextDeletionAuthorized && !contextDeletionWithheld ? "completed" : "incomplete",
        count,
        bytes,
        deleted: deletedContextCount,
        changedPaths: [],
        deletedPaths: [],
        deletedDirectoryPaths: [],
        changedDirectoryPaths: [],
        skipped,
        failedPaths,
      };
    }

    // One rule set serves the scanner, every validator and the deletion pass of
    // this pull, so they cannot disagree.
    const projectIgnore = await loadPullProjectIgnoreRules({
      sandbox: sb,
      sandboxProjectRoot: sandboxRoots.projectRoot,
      hostRootFd: workspaceRootHandle.fd,
      context: { direction: "pull", workspace: root },
    });
    const projectEntryCapBeforeSnapshot = skipped.entry_count_cap ?? 0;
    // Built with this pull's rules, so a folder the project started ignoring is
    // never a deletion candidate: absence from the scan is not a deletion.
    const projectHostSnapshot = collectBridgeRootFilesAt(
      workspaceRootHandle.fd,
      "project",
      skipped,
      transferLimits,
      undefined,
      projectIgnore,
    );
    const projectHostSnapshotHitEntryCap = (skipped.entry_count_cap ?? 0) > projectEntryCapBeforeSnapshot;
    const collectCurrentProjectPullBaseline = (): WorkspacePullBaselineScan =>
      projectHostSnapshotHitEntryCap
        ? { files: [], selectionComplete: false }
        : collectProjectPullBaseline({
            workspaceRootFd: workspaceRootHandle.fd,
            skipped,
            policy: { pathIsAllowed: isWorkspacePullPathAllowed },
            projectIgnore,
          });
    const initialProjectPullBaseline = collectCurrentProjectPullBaseline();

    const projectPullStartedAtMs = performance.now();
    const pullProjectRound = (
      baseline: WorkspacePullBaselineScan,
      operationalBudget?: { maxBytes: number; timeoutMs: number },
    ) =>
      pullSandboxRootArchive(
        sb,
        sandboxRoots.projectRoot,
        opts.chatContextRoot ? "project" : "task_project",
        {
          ...transferLimits,
          ...(operationalBudget
            ? {
                maxBytes: Math.min(transferLimits.maxBytes, operationalBudget.maxBytes),
              }
            : {}),
        },
        skipped,
        baseline.files,
        baseline.selectionComplete,
        projectPagination,
        operationalBudget?.timeoutMs,
        projectIgnore,
      );
    let projectPull = await pullProjectRound(initialProjectPullBaseline);
    if (!projectPull) {
      const pushIncompleteness = opts.pushDeletionBaseline?.project.incompleteness;
      return {
        completion: "incomplete",
        count,
        bytes,
        deleted: 0,
        changedPaths,
        deletedPaths: [],
        deletedDirectoryPaths: [],
        skipped,
        truncation: buildWorkspacePullTruncation({
          pullMetadata: null,
          pushIncompleteness,
          hasPushBaseline: opts.pushDeletionBaseline !== undefined,
          transferFailed: workspacePullTransferFailedCount({
            pushIncompleteness,
            pushFailedProjectPaths: splitPushFailedPaths(opts.pushFailedPaths ?? []).project,
            failedPaths,
          }),
          manifestComplete: false,
          deletionAuthorized: false,
          laterRoundIncomplete: true,
          roundsAttempted: 0,
        }),
        failedPaths,
      };
    }
    // Deletion answers to the push-time baseline; writing answers to the same
    // one, so a sibling chat's unchanged-by-the-agent file is kept.
    const pushDigestByPath = new Map(
      (opts.pushDeletionBaseline?.project.files ?? []).map((file) => [file.path, file.digest] as const),
    );
    const priorByPath = new Map(projectHostSnapshot.files.map((file) => [file.path, file]));
    // Only a path the host already has can be replaced; the first page binds
    // the whole manifest, so later pages bring no path outside it.
    const baselineLostHistory = opts.baselineLostHistory
      ? await opts.baselineLostHistory(projectPull.manifestPaths.filter((path) => priorByPath.has(path)))
      : null;
    const pullWriter = createWorkspacePullWriter({
      staleBaseGuard: new WorkspaceStaleBaseGuard(
        pushDigestByPath,
        opts.pushDeletionBaseline?.project.selectionComplete === true,
        opts.pushDeletionBaseline?.projectIgnore ?? NO_WORKSPACE_IGNORE_RULES,
      ),
      baselineLost: baselineLostHistory ? new WorkspaceBaselineLostRecovery(baselineLostHistory) : null,
      write: writeSnapshotBoundFileAt,
    });
    const pushFailures = splitPushFailedPaths(opts.pushFailedPaths ?? []);

    const convergence = await runWorkspacePullConvergence({
      workspaceRootFd: workspaceRootHandle.fd,
      initialPull: projectPull,
      priorByPath,
      baselineFiles: initialProjectPullBaseline.files,
      skipped,
      changedPaths,
      failedPaths,
      pushFailedPaths: pushFailures.project,
      writeFile: (rootFd, file, prior) => {
        opts.assertHostWriteAllowed?.();
        return pullWriter.writeFile(rootFd, file, prior);
      },
      startedAtMs: projectPullStartedAtMs,
      operationalPlan:
        workspacePullOperationalPlan(projectPagination, {
          maxFiles: transferLimits.maxFiles,
          maxBytes: transferLimits.maxBytes,
        }) ?? undefined,
      // The immutable sandbox pagination plan already binds every later page
      // to the first round's manifest and digests. Re-scanning and hashing the
      // growing host tree here would restore the O(n-squared) work envelope the
      // pagination protocol exists to remove.
      nextPull: (budget) => pullProjectRound(initialProjectPullBaseline, budget),
    });
    projectPull = convergence.pull;
    count += convergence.count;
    bytes += convergence.bytes;

    const pushBaseline = opts.pushDeletionBaseline;
    let projectManifestComplete = false;
    let fullManifestComplete = false;
    if (pushBaseline) {
      projectManifestComplete = isWorkspaceBridgeDeletionSelectionComplete({
        projectManifestComplete:
          pushBaseline.project.selectionComplete &&
          projectPull.metadata.manifestComplete &&
          !convergence.laterRoundIncomplete,
        chatContextManifestComplete: true,
      });
      fullManifestComplete = isWorkspaceBridgeDeletionSelectionComplete({
        projectManifestComplete:
          pushBaseline.project.selectionComplete &&
          projectPull.metadata.manifestComplete &&
          !convergence.laterRoundIncomplete,
        chatContextManifestComplete:
          !opts.chatContextRoot ||
          (pushBaseline.chatContext.selectionComplete &&
            (contextPull?.metadata.manifestComplete ?? true) &&
            contextPullComplete),
      });
    }
    const projectUnsafeEmptyBefore = skipped.delete_unsafe_empty_enumeration ?? 0;
    const projectDeleteFailedBefore = skipped.delete_failed ?? 0;
    const projectDeletionComplete =
      projectManifestComplete &&
      pushFailures.project.length === 0 &&
      !failedPaths.some((failedPath) => failedPath.root === "project");
    const projectPushBaselineFiles = pushBaseline?.project.files ?? [];
    const regularPushBaselineFiles = projectPushBaselineFiles.filter((file) =>
      isWorkspaceProjectBridgePath(file.path, projectIgnore),
    );
    const sandboxProjectFiles = projectPull.manifestPaths.filter((path) => isWorkspaceProjectBridgePath(path)).length;
    const manifestHasRegularFiles = sandboxProjectFiles > 0;
    const emptyProjectionBaselineFiles =
      regularPushBaselineFiles.length > 0 && !manifestHasRegularFiles ? regularPushBaselineFiles : [];
    let projectEmptyEnumerationAuthorized = true;
    if (projectDeletionComplete && emptyProjectionBaselineFiles.length > 0) {
      projectEmptyEnumerationAuthorized = await confirmSandboxBaselineFilesAbsent(
        sb,
        sandboxRoots.projectRoot,
        emptyProjectionBaselineFiles.map((file) => file.path),
      );
      bump(
        skipped,
        projectEmptyEnumerationAuthorized ? "delete_empty_enumeration_confirmed" : "delete_unsafe_empty_enumeration",
      );
    }
    const projectDeletionAuthorized = projectDeletionComplete && projectEmptyEnumerationAuthorized;
    const projectFileDeletionCandidates = projectDeletionAuthorized
      ? computeHostDeletions({
          hostFiles: regularPushBaselineFiles,
          sandboxRelPaths: projectPull.manifestPaths.filter(
            (rel) => !rel.startsWith("..") && !isAbsolute(rel) && isWorkspaceProjectBridgePath(rel, projectIgnore),
          ),
          pushFailedRelPaths: pushFailures.project,
          projectIgnore,
        }).toDelete
      : [];
    const projectFileDeletionWithheld =
      opts.allowHostDeletions === false &&
      projectDeletionAuthorized &&
      projectFileDeletionCandidates.some(
        (rel) => readFileAtBoundedResult(workspaceRootHandle.fd, rel, MAX_BRIDGE_FILE_BYTES).kind !== "absent",
      );
    const projectDirectoryDeletionCandidates = selectHostDirectoryDeletionCandidates(
      projectPull.directories,
      projectDeletionAuthorized && projectPull.metadata.directoryCap === 0,
      pushFailures.project,
      projectHostSnapshot.directories,
      (pushBaseline?.project.directories ?? []).filter(
        (directory) => !isIgnoredWorkspacePath(directory.path, projectIgnore, true),
      ),
    );
    const projectDirectoryDeletionWithheld =
      opts.allowHostDeletions === false && projectDirectoryDeletionCandidates.length > 0;
    opts.assertHostWriteAllowed?.();
    const { deletedPaths, overwrittenDeletedPaths } =
      opts.allowHostDeletions === false || !projectEmptyEnumerationAuthorized
        ? { deletedPaths: [], overwrittenDeletedPaths: [] }
        : await applyHostDeletions(
            workspaceRootHandle.fd,
            projectPull.manifestPaths,
            projectDeletionComplete,
            skipped,
            pushFailures.project,
            regularPushBaselineFiles,
            projectIgnore,
          );
    opts.assertHostWriteAllowed?.();
    const deletedDirectoryPaths =
      opts.allowHostDeletions === false
        ? []
        : applyHostDirectoryDeletions(
            workspaceRootHandle.fd,
            projectPull.directories,
            projectDeletionAuthorized && projectPull.metadata.directoryCap === 0,
            skipped,
            pushFailures.project,
            projectHostSnapshot.directories,
            (pushBaseline?.project.directories ?? []).filter(
              (directory) => !isIgnoredWorkspacePath(directory.path, projectIgnore, true),
            ),
          );
    // Mirror agent-created directories (a bare `mkdir` of an empty chain) onto
    // the host BEFORE collapsing emptied ancestors, so a directory the agent
    // deliberately created this turn is never pruned as a deletion side effect.
    opts.assertHostWriteAllowed?.();
    const changedDirectoryPaths = pushBaseline
      ? applyHostDirectoryCreations(
          workspaceRootHandle.fd,
          projectPull.directories,
          skipped,
          projectHostSnapshot.directories,
          pushBaseline.project.directories ?? [],
        )
      : [];
    // File deletions can also empty ancestor directories that were not removed
    // by a bare `rmdir`; collapse those after applying the explicit directory
    // tombstones. `rmdir` semantics ensure retained content is never dropped.
    opts.assertHostWriteAllowed?.();
    pruneEmptiedAncestorDirectories(workspaceRootHandle.fd, deletedPaths);
    const projectDeleteFailed = (skipped.delete_failed ?? 0) > projectDeleteFailedBefore;
    const projectUnsafeEmpty = (skipped.delete_unsafe_empty_enumeration ?? 0) > projectUnsafeEmptyBefore;
    const deletionWithheld = projectFileDeletionWithheld || projectDirectoryDeletionWithheld || contextDeletionWithheld;
    const deletionAuthorized =
      projectDeletionAuthorized &&
      contextDeletionAuthorized &&
      (opts.allowHostDeletions !== false || !deletionWithheld);
    const truncation = buildWorkspacePullTruncation({
      pullMetadata: projectPull.metadata,
      pushIncompleteness: pushBaseline?.project.incompleteness,
      hasPushBaseline: pushBaseline !== undefined,
      transferFailed: workspacePullTransferFailedCount({
        pushIncompleteness: pushBaseline?.project.incompleteness,
        pushFailedProjectPaths: pushFailures.project,
        failedPaths,
      }),
      manifestComplete: fullManifestComplete,
      deletionAuthorized,
      laterRoundIncomplete: convergence.laterRoundIncomplete,
      roundsAttempted: convergence.rounds,
    });
    const projectProvenanceEntries = convergence.laterRoundIncomplete
      ? []
      : buildWorkspacePullProvenanceEntriesFromBaseline({
          manifestEntries: projectPull.manifestEntries,
          manifestDigestComplete: projectPull.metadata.manifestDigestComplete,
          baselineFiles: collectCurrentProjectPullBaseline().files,
        });
    const currentContextBaseline =
      contextPull && contextFd !== null
        ? collectChatContextPullBaseline(contextFd, skipped, {
            pathIsAllowed: isWorkspacePullPathAllowed,
          })
        : { files: [], selectionComplete: true };
    const chatContextProvenanceEntries =
      contextPull && currentContextBaseline.selectionComplete
        ? buildWorkspacePullProvenanceEntriesFromBaseline({
            manifestEntries: contextPull.manifestEntries,
            manifestDigestComplete: contextPull.metadata.manifestDigestComplete,
            baselineFiles: currentContextBaseline.files,
          })
        : [];
    const runtimeSessionId = sb.runtimeSessionId;
    if (
      typeof runtimeSessionId === "string" &&
      runtimeSessionId.length > 0 &&
      (await retainedDirectoryPathIsBound(root, workspaceRootHandle))
    ) {
      opts.assertHostWriteAllowed?.();
      await writeWorkspacePushProvenance(
        root,
        { project: projectProvenanceEntries, chatContext: chatContextProvenanceEntries },
        { name: sb.name, runtimeSessionId },
        opts.chatContextRoot,
      );
      if (sb.projectDriveName) {
        opts.assertHostWriteAllowed?.();
        await refreshProjectDriveCache({
          sandbox: sb,
          workspaceDir: root,
          projectRoot: sandboxRoots.projectRoot,
          acceptedFiles: projectProvenanceEntries,
        });
      }
    }
    return {
      completion:
        projectDeletionComplete &&
        projectPull.metadata.selectionComplete &&
        !projectUnsafeEmpty &&
        contextDeletionAuthorized &&
        !projectDeleteFailed &&
        (opts.allowHostDeletions !== false || !deletionWithheld)
          ? "completed"
          : "incomplete",
      count,
      bytes,
      deleted: deletedPaths.length + deletedDirectoryPaths.length + deletedContextCount,
      changedPaths: changedPaths.sort(),
      deletedPaths: deletedPaths.sort(),
      deletedDirectoryPaths,
      changedDirectoryPaths,
      ...(projectPull.metadata.manifestComplete && !convergence.laterRoundIncomplete ? { sandboxProjectFiles } : {}),
      skipped,
      ...(truncation ? { truncation } : {}),
      ...pullWriter.report(),
      ...(overwrittenDeletedPaths.length > 0 ? { overwrittenDeletedPaths: overwrittenDeletedPaths.sort() } : {}),
      failedPaths,
    };
  } finally {
    if (sandboxRoots.chatContextRoot) {
      await cleanupWorkspacePullPagination({
        sandbox: sb,
        state: contextPagination,
        skipped,
      });
    }
    if (!projectOnDrive) {
      await cleanupWorkspacePullPagination({
        sandbox: sb,
        state: projectPagination,
        skipped,
      });
    }
    if (contextFd !== null) closeSync(contextFd);
    await workspaceRootHandle.close();
  }
}

/**
 * Mirrors agent-created sandbox directories onto the host. A directory is an
 * agent creation only when the sandbox enumerates it while neither the push
 * baseline (what this turn seeded) nor the current host tree has it. Promised
 * contract directories are seeded into every sandbox and are never claimed.
 * Paths were already validated by the archive trust boundary
 * (`isWorkspacePullDirectoryAllowed`); creation stays descriptor-bound.
 */
function applyHostDirectoryCreations(
  rootFd: number,
  sandboxDirectories: readonly string[],
  skipped: Record<string, number>,
  hostDirectories: readonly DescriptorBoundBridgeDirectory[],
  pushBaselineDirectories: readonly WorkspaceBridgeDeletionBaselineDirectory[],
): string[] {
  const baselinePaths = new Set(pushBaselineDirectories.map((directory) => directory.path));
  const hostPaths = new Set(hostDirectories.map((directory) => directory.path));
  const promisedPaths = new Set<string>(WORKSPACE_PROMISED_DIRECTORIES);
  const created: string[] = [];
  const shallowestFirst = [...sandboxDirectories].sort(
    (left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right),
  );
  for (const path of shallowestFirst) {
    if (baselinePaths.has(path) || hostPaths.has(path) || promisedPaths.has(path)) continue;
    try {
      ensureDirectoryPathAt(rootFd, path);
      created.push(path);
    } catch {
      bump(skipped, "directory_create_failed");
    }
  }
  return created;
}

/**
 * Corroborates an empty deletion enumeration through the sandbox file-op
 * channel, which is independent of the `find`-based enumeration (the failure
 * mode the fail-safe exists for). Confirms a legitimate full wipe only when
 * EVERY baseline file individually stats absent; any present file, transport
 * error, or an over-cap baseline stays inconclusive and keeps the refusal.
 */
export const MAX_EMPTY_ENUMERATION_STAT_FILES = 200;
async function confirmSandboxBaselineFilesAbsent(
  sb: SandboxHandle,
  sandboxRoot: string,
  relPaths: readonly string[],
): Promise<boolean> {
  if (relPaths.length === 0 || relPaths.length > MAX_EMPTY_ENUMERATION_STAT_FILES) return false;
  try {
    for (const rel of relPaths) {
      if (await sb.exists(join(sandboxRoot, rel))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function selectHostDirectoryDeletionCandidates(
  sandboxDirectories: readonly string[],
  selectionComplete: boolean,
  pushFailedPaths: readonly string[],
  hostDirectories: readonly DescriptorBoundBridgeDirectory[],
  pushBaselineDirectories: readonly WorkspaceBridgeDeletionBaselineDirectory[],
): WorkspaceBridgeDeletionBaselineDirectory[] {
  if (!selectionComplete) return [];
  const present = new Set(sandboxDirectories);
  const pushFailed = new Set(pushFailedPaths);
  const currentByPath = new Map(hostDirectories.map((directory) => [directory.path, directory]));
  return pushBaselineDirectories
    .filter((directory) => {
      const current = currentByPath.get(directory.path);
      if (!current || present.has(directory.path) || pushFailed.has(directory.path)) return false;
      // The crash-recovery store keeps folder paths without identities (dev/ino 0), so the
      // path is all it can match; a live baseline must still name the same folder.
      const identityless = directory.dev === 0 && directory.ino === 0;
      return identityless || (current.identity.dev === directory.dev && current.identity.ino === directory.ino);
    })
    .sort(
      (left, right) =>
        right.path.split("/").length - left.path.split("/").length || left.path.localeCompare(right.path),
    );
}

function applyHostDirectoryDeletions(
  rootFd: number,
  sandboxDirectories: readonly string[],
  selectionComplete: boolean,
  skipped: Record<string, number>,
  pushFailedPaths: readonly string[],
  hostDirectories: readonly DescriptorBoundBridgeDirectory[],
  pushBaselineDirectories: readonly WorkspaceBridgeDeletionBaselineDirectory[],
): string[] {
  const candidates = selectHostDirectoryDeletionCandidates(
    sandboxDirectories,
    selectionComplete,
    pushFailedPaths,
    hostDirectories,
    pushBaselineDirectories,
  );
  const currentByPath = new Map(hostDirectories.map((directory) => [directory.path, directory]));
  const deleted: string[] = [];
  for (const baseline of candidates) {
    const current = currentByPath.get(baseline.path);
    if (!current || current.identity.dev !== baseline.dev || current.identity.ino !== baseline.ino) continue;
    const name = basename(baseline.path);
    const parentPath = relativeParentPath(baseline.path);
    let parentFd: number | null = null;
    let directoryFd: number | null = null;
    try {
      directoryFd = openExistingDirectoryPathAt(rootFd, baseline.path);
      if (directoryFd === null) continue;
      const identity = fstatSync(directoryFd);
      if (identity.dev !== baseline.dev || identity.ino !== baseline.ino) continue;
      closeSync(directoryFd);
      directoryFd = null;
      parentFd = openExistingDirectoryPathAt(rootFd, parentPath);
      if (parentFd === null) continue;
      if (removeEmptyDirectoryEntryIfPresent(parentFd, name)) deleted.push(baseline.path);
    } catch (error) {
      // A directory that vanished mid-walk is a satisfied delete, not a failure.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      bump(skipped, "delete_failed");
    } finally {
      if (directoryFd !== null) closeSync(directoryFd);
      if (parentFd !== null) closeSync(parentFd);
    }
  }
  return deleted;
}

/**
 * Remove host files the agent deleted in the sandbox so the durable workspace
 * mirrors the agent's intent (otherwise a deleted/renamed file lingers on the
 * host, re-seeds into the sandbox next turn, and resurfaces in project_files).
 *
 * The separately transferred manifest is deletion authority only when the
 * sandbox-side manifest reports complete. Content-transfer truncation does not
 * weaken that authority; an incomplete or refused manifest disables deletion.
 */
async function applyHostDeletions(
  rootFd: number,
  manifestRelPaths: string[],
  manifestComplete: boolean,
  skipped: Record<string, number>,
  pushFailedRelPaths: string[],
  pushBaselineFiles: readonly WorkspaceBridgeDeletionBaselineFile[],
  projectIgnore: WorkspaceIgnoreRules,
): Promise<{ deletedPaths: string[]; overwrittenDeletedPaths: string[] }> {
  if (!manifestComplete) {
    bump(skipped, "delete_unsafe_truncated");
    return { deletedPaths: [], overwrittenDeletedPaths: [] };
  }
  const sandboxRelPaths = manifestRelPaths.filter(
    (rel) => !rel.startsWith("..") && !isAbsolute(rel) && isWorkspaceProjectBridgePath(rel, projectIgnore),
  );

  const { toDelete, skippedTruncated } = computeHostDeletions({
    hostFiles: pushBaselineFiles,
    sandboxRelPaths,
    pushFailedRelPaths,
    projectIgnore,
  });
  if (skippedTruncated) {
    bump(skipped, "delete_unsafe_truncated");
    return { deletedPaths: [], overwrittenDeletedPaths: [] };
  }

  const deletedPaths: string[] = [];
  const overwrittenDeletedPaths: string[] = [];
  const baselineByPath = new Map(pushBaselineFiles.map((file) => [file.path, file]));
  for (const rel of toDelete) {
    try {
      // A staged push or persistent restore can cover many transfer pages, so the
      // one-page host content snapshot does not hold every authorized path. Read each exact
      // path under the same per-file cap the snapshot itself used, keeping the
      // descriptor-bound replacement guard.
      const read = readFileAtBoundedResult(rootFd, rel, MAX_BRIDGE_FILE_BYTES);
      // Already gone is a satisfied delete. A path the read cannot trust (an
      // oversized or unsafe entry) is still there and still a failure.
      if (read.kind === "absent") continue;
      if (read.kind !== "data") {
        bump(skipped, "delete_failed");
        continue;
      }
      // The later save wins for deletes too: a file changed elsewhere since push
      // is still deleted, and named, because its tombstone keeps it restorable.
      if (!replaceDescriptorBoundFileAt(rootFd, { path: rel, content: read.data, identity: read.identity }, null)) {
        throw new Error("workspace deletion candidate changed");
      }
      deletedPaths.push(rel);
      if (sha256(read.data) !== baselineByPath.get(rel)?.digest) overwrittenDeletedPaths.push(rel);
    } catch {
      bump(skipped, "delete_failed");
    }
  }
  return { deletedPaths, overwrittenDeletedPaths };
}

/**
 * Removes ancestor directories that the agent's deletions emptied, deepest
 * first. Every step is descriptor-bound below the retained workspace root
 * (O_NOFOLLOW parent walk + `unlinkat(..., AT_REMOVEDIR)`), so a symlink
 * swapped in anywhere along the path can never redirect the prune outside
 * the workspace. The kernel rejects removal of non-empty targets, so an
 * intentionally-kept file can never be affected. Returns pruned paths.
 */
export function pruneEmptiedAncestorDirectories(workspaceRootFd: number, deletedRelPaths: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const rel of deletedRelPaths) {
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const segments = rel.split("/").slice(0, -1);
    for (let depth = segments.length; depth > 0; depth--) {
      directories.add(segments.slice(0, depth).join("/"));
    }
  }
  directories.delete("");
  const pruned: string[] = [];
  const deepestFirst = [...directories].sort((left, right) => right.split("/").length - left.split("/").length);
  for (const rel of deepestFirst) {
    const name = basename(rel);
    const parentRel = rel.slice(0, -(name.length + 1));
    let parentFd: number | null = null;
    try {
      parentFd = openExistingDirectoryPathAt(workspaceRootFd, parentRel === "" ? null : parentRel);
      if (parentFd === null) continue;
      if (removeEmptyDirectoryEntryIfPresent(parentFd, name)) pruned.push(rel);
    } catch {
      // Non-empty, not a directory, or an unsafe/symlinked path — keep it.
    } finally {
      if (parentFd !== null) closeSync(parentFd);
    }
  }
  return pruned;
}
