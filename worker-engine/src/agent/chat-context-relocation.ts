import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { closeSync, fchmodSync, fstatSync, readSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { isValidUUID } from "@/shared/validation.ts";
import { clearChatContextDirectoryContentsBounded } from "./chat-context-cleanup.ts";
import {
  assertChatContextSlug,
  CHAT_CONTEXT_LOGICAL_DIRECTORY,
  resolveExternalChatContextRoot,
} from "./chat-context-paths.ts";
import {
  assertExternalContextParentIdentity,
  assertPublishedChatContextReceipt,
  type OpenedLegacyContextParent,
  openExistingDirectoryChild,
  openExistingExternalContextParent,
  openExistingLegacyContextParent,
  openLegacyContextEntry,
} from "./chat-context-store.ts";
import {
  directoryHasAnyEntryAt,
  ensureDirectoryPathAt,
  forEachDirectoryNameAt,
  openDirectoryChildFd,
  openEnumeratedDirectoryChildFd,
  openFileForExclusiveWriteAt,
  openFileForReadAt,
  readFileAtBoundedResult,
  removeEmptyDirectoryEntryIfPresent,
  renameDirectoryEntryExclusive,
  unlinkFileAt,
  writeFileExclusiveAt,
} from "./directory-fd.ts";

const LEGACY_RELOCATION_MARKER_FILE = ".somic-legacy-relocation.json";
const LEGACY_RELOCATION_MARKER_MAX_BYTES = 2_048;
const LEGACY_RELOCATION_MAX_DEPTH = 32;
const LEGACY_RELOCATION_MAX_ENTRIES = 50_000;
const LEGACY_RELOCATION_MAX_FILE_BYTES = 64 * 1024 * 1024;
const LEGACY_RELOCATION_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export interface LegacyRelocationLimits {
  maxDepth: number;
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

const DEFAULT_LEGACY_RELOCATION_LIMITS: LegacyRelocationLimits = {
  maxDepth: LEGACY_RELOCATION_MAX_DEPTH,
  maxEntries: LEGACY_RELOCATION_MAX_ENTRIES,
  maxFileBytes: LEGACY_RELOCATION_MAX_FILE_BYTES,
  maxTotalBytes: LEGACY_RELOCATION_MAX_TOTAL_BYTES,
};

interface TraversalBudget {
  entries: number;
  totalBytes: number;
  limits: LegacyRelocationLimits;
}

interface LegacyRelocationMarker {
  version: 1;
  taskId: string;
  projectId: string;
  slug: string;
  sourceDev: string;
  sourceIno: string;
  targetDev: string;
  targetIno: string;
  treeSha256: string;
}

export function populateLegacyRelocationStaging(input: {
  sourceFd: number;
  targetFd: number;
  taskId: string;
  projectId: string;
  slug: string;
  limits?: LegacyRelocationLimits;
  afterFileChunk?: (relativePath: string, totalBytesRead: number) => void;
}): void {
  const limits = validateLegacyRelocationLimits(input.limits ?? DEFAULT_LEGACY_RELOCATION_LIMITS);
  const sourceIdentity = fstatSync(input.sourceFd);
  if (!sourceIdentity.isDirectory()) throw new Error("legacy chat context root is unsafe");
  const sourceBudget = createTraversalBudget(limits);
  copyTrustedLegacyContextTree(input.sourceFd, input.targetFd, sourceBudget, input.afterFileChunk);
  const sourceDigest = digestTrustedContextTree(input.sourceFd, false, createTraversalBudget(limits));
  const targetDigest = digestTrustedContextTree(input.targetFd, false, createTraversalBudget(limits));
  if (sourceDigest !== targetDigest) {
    throw new Error("legacy chat context copy validation failed");
  }
  const targetIdentity = fstatSync(input.targetFd);
  if (targetIdentity.dev === sourceIdentity.dev && targetIdentity.ino === sourceIdentity.ino) {
    throw new Error("legacy chat context relocation did not create a fresh root inode");
  }
  writeFileExclusiveAt(
    input.targetFd,
    LEGACY_RELOCATION_MARKER_FILE,
    JSON.stringify({
      version: 1,
      taskId: input.taskId,
      projectId: input.projectId,
      slug: input.slug,
      sourceDev: String(sourceIdentity.dev),
      sourceIno: String(sourceIdentity.ino),
      targetDev: String(targetIdentity.dev),
      targetIno: String(targetIdentity.ino),
      treeSha256: targetDigest,
    } satisfies LegacyRelocationMarker),
  );
}

export async function finalizePublishedLegacyRelocationIfPresent(input: {
  cwdPath: string;
  taskId: string;
  projectId: string;
  slug: string;
  contextRoot: string;
  afterLegacyParentOpen?: () => Promise<void>;
  afterLegacySourceStage?: () => Promise<void>;
}): Promise<boolean> {
  const contextParent = await openExistingExternalContextParent(input.cwdPath, input.projectId);
  if (!contextParent) return false;
  let targetFd: number | null = null;
  let legacyParent: OpenedLegacyContextParent | null = null;
  let legacyFd: number | null = null;
  let legacyTombstoneFd: number | null = null;
  try {
    targetFd = openExistingDirectoryChild(contextParent.parentFd, input.slug);
    if (targetFd === null) return false;
    assertPublishedChatContextReceipt({
      parentFd: contextParent.parentFd,
      taskId: input.taskId,
      projectId: input.projectId,
      slug: input.slug,
      contextFd: targetFd,
    });
    const markerResult = readFileAtBoundedResult(
      targetFd,
      LEGACY_RELOCATION_MARKER_FILE,
      LEGACY_RELOCATION_MARKER_MAX_BYTES,
    );
    if (markerResult.kind === "absent") return false;
    if (markerResult.kind !== "data") {
      throw new Error("external chat context relocation marker is unsafe");
    }
    const marker = parseLegacyRelocationMarker(markerResult.data);
    validateRelocationIdentity(marker, input);
    validateRelocationTarget(targetFd, marker);

    legacyParent = await openExistingLegacyContextParent(input.cwdPath);
    assertExternalContextParentIdentity(
      contextParent.artifactsHandle.fd,
      contextParent.storeFd,
      contextParent.storeIdentity,
      input.projectId,
      contextParent.parentIdentity,
    );
    await input.afterLegacyParentOpen?.();
    assertExternalContextParentIdentity(
      contextParent.artifactsHandle.fd,
      contextParent.storeFd,
      contextParent.storeIdentity,
      input.projectId,
      contextParent.parentIdentity,
    );
    if (legacyParent) {
      // The published copy is authoritative. Studio still owns only the exact
      // directory it copied, unchanged, or its own tombstone; anything else at
      // those names was written into the project tree since and stays there.
      legacyFd = openLegacyContextEntry(legacyParent.parentFd, input.slug);
      const tombstoneName = legacyRelocationTombstoneName(input.taskId);
      legacyTombstoneFd = openLegacyContextEntry(legacyParent.parentFd, tombstoneName);
      if (legacyTombstoneFd !== null && !isRelocationSource(legacyTombstoneFd, marker)) {
        closeSync(legacyTombstoneFd);
        legacyTombstoneFd = null;
      }
      if (legacyFd !== null && (legacyTombstoneFd !== null || !isUnchangedRelocationSource(legacyFd, marker))) {
        closeSync(legacyFd);
        legacyFd = null;
      }
      if (legacyFd !== null) {
        closeSync(legacyFd);
        legacyFd = null;
        assertExternalContextParentIdentity(
          contextParent.artifactsHandle.fd,
          contextParent.storeFd,
          contextParent.storeIdentity,
          input.projectId,
          contextParent.parentIdentity,
        );
        renameDirectoryEntryExclusive(legacyParent.parentFd, input.slug, legacyParent.parentFd, tombstoneName);
        legacyTombstoneFd = openDirectoryChildFd(legacyParent.parentFd, tombstoneName);
        assertRelocationSourceIdentity(legacyTombstoneFd, marker);
        await input.afterLegacySourceStage?.();
      }
      if (legacyTombstoneFd !== null) {
        assertExternalContextParentIdentity(
          contextParent.artifactsHandle.fd,
          contextParent.storeFd,
          contextParent.storeIdentity,
          input.projectId,
          contextParent.parentIdentity,
        );
        assertRelocationSourceIdentity(legacyTombstoneFd, marker);
        clearChatContextDirectoryContentsBounded(legacyTombstoneFd);
        closeSync(legacyTombstoneFd);
        legacyTombstoneFd = null;
        removeEmptyDirectoryEntryIfPresent(legacyParent.parentFd, tombstoneName);
      }
      if (!directoryHasAnyEntryAt(legacyParent.parentFd)) {
        removeEmptyDirectoryEntryIfPresent(legacyParent.cwdHandle.fd, CHAT_CONTEXT_LOGICAL_DIRECTORY);
      }
    }
    assertExternalContextParentIdentity(
      contextParent.artifactsHandle.fd,
      contextParent.storeFd,
      contextParent.storeIdentity,
      input.projectId,
      contextParent.parentIdentity,
    );
    unlinkFileAt(targetFd, LEGACY_RELOCATION_MARKER_FILE);
    return true;
  } finally {
    if (legacyFd !== null) closeSync(legacyFd);
    if (legacyTombstoneFd !== null) closeSync(legacyTombstoneFd);
    if (legacyParent) {
      closeSync(legacyParent.parentFd);
      await legacyParent.cwdHandle.close();
    }
    if (targetFd !== null) closeSync(targetFd);
    closeSync(contextParent.parentFd);
    closeSync(contextParent.storeFd);
    await contextParent.artifactsHandle.close();
  }
}

function validateRelocationIdentity(
  marker: LegacyRelocationMarker,
  input: { cwdPath: string; taskId: string; projectId: string; slug: string; contextRoot: string },
): void {
  if (
    marker.taskId !== input.taskId ||
    marker.projectId !== input.projectId ||
    marker.slug !== input.slug ||
    resolve(input.contextRoot) !== resolveExternalChatContextRoot(input.cwdPath, input.projectId, marker.slug)
  ) {
    throw new Error("external chat context relocation marker identity does not match");
  }
}

function validateRelocationTarget(targetFd: number, marker: LegacyRelocationMarker): void {
  const targetIdentity = fstatSync(targetFd);
  if (
    String(targetIdentity.dev) !== marker.targetDev ||
    String(targetIdentity.ino) !== marker.targetIno ||
    safeRelocationMode(targetIdentity.mode) !== 0o700 ||
    digestTrustedContextTree(targetFd, true, createTraversalBudget(DEFAULT_LEGACY_RELOCATION_LIMITS)) !==
      marker.treeSha256
  ) {
    throw new Error("external chat context relocation target changed");
  }
}

/** The directory the copy was taken from, with exactly the bytes that were copied. */
function isUnchangedRelocationSource(sourceFd: number, marker: LegacyRelocationMarker): boolean {
  if (!isRelocationSource(sourceFd, marker)) return false;
  try {
    return (
      digestTrustedContextTree(sourceFd, false, createTraversalBudget(DEFAULT_LEGACY_RELOCATION_LIMITS)) ===
      marker.treeSha256
    );
  } catch {
    // A tree the bounded digest refuses (too big, a link) is not the tree that was copied.
    return false;
  }
}

function isRelocationSource(sourceFd: number, marker: LegacyRelocationMarker): boolean {
  const sourceIdentity = fstatSync(sourceFd);
  return String(sourceIdentity.dev) === marker.sourceDev && String(sourceIdentity.ino) === marker.sourceIno;
}

function assertRelocationSourceIdentity(sourceFd: number, marker: LegacyRelocationMarker): void {
  if (!isRelocationSource(sourceFd, marker)) {
    throw new Error("legacy chat context relocation source changed");
  }
}

function legacyRelocationTombstoneName(taskId: string): string {
  return `.somic-legacy-relocation-${taskId}`;
}

interface CopyTraversalFrame {
  sourceFd: number;
  targetFd: number;
  prefix: string;
  depth: number;
  names: string[];
  index: number;
  ownsDescriptors: boolean;
}

interface DigestTraversalFrame {
  directoryFd: number;
  prefix: string;
  depth: number;
  names: string[];
  index: number;
  ownsDescriptor: boolean;
}

function copyTrustedLegacyContextTree(
  sourceFd: number,
  targetFd: number,
  budget: TraversalBudget,
  afterFileChunk?: (relativePath: string, totalBytesRead: number) => void,
): void {
  const sourceRoot = fstatSync(sourceFd);
  const targetRoot = fstatSync(targetFd);
  if (sourceRoot.dev === targetRoot.dev && sourceRoot.ino === targetRoot.ino) {
    throw new Error("legacy chat context relocation requires a fresh root inode");
  }
  const frames: CopyTraversalFrame[] = [
    {
      sourceFd,
      targetFd,
      prefix: "",
      depth: 0,
      names: collectBoundedDirectoryNames(sourceFd, budget),
      index: 0,
      ownsDescriptors: false,
    },
  ];
  try {
    while (frames.length > 0) {
      const frame = frames.at(-1);
      if (!frame) break;
      const name = frame.names[frame.index++];
      if (name === undefined) {
        frames.pop();
        if (frame.ownsDescriptors) {
          closeSync(frame.targetFd);
          closeSync(frame.sourceFd);
        }
        continue;
      }
      const relativePath = frame.prefix ? `${frame.prefix}/${name}` : name;
      const sourceDirectoryFd = openEnumeratedDirectoryChildFd(frame.sourceFd, name);
      if (sourceDirectoryFd !== null) {
        const childDepth = frame.depth + 1;
        if (childDepth > budget.limits.maxDepth) {
          closeSync(sourceDirectoryFd);
          throw new Error("legacy chat context exceeds the maximum depth");
        }
        ensureDirectoryPathAt(frame.targetFd, name);
        const targetDirectoryFd = openDirectoryChildFd(frame.targetFd, name);
        try {
          const sourceIdentity = fstatSync(sourceDirectoryFd);
          fchmodSync(targetDirectoryFd, safeRelocationMode(sourceIdentity.mode));
          const targetIdentity = fstatSync(targetDirectoryFd);
          if (sourceIdentity.dev === targetIdentity.dev && sourceIdentity.ino === targetIdentity.ino) {
            throw new Error("legacy chat context relocation reused a directory inode");
          }
          frames.push({
            sourceFd: sourceDirectoryFd,
            targetFd: targetDirectoryFd,
            prefix: relativePath,
            depth: childDepth,
            names: collectBoundedDirectoryNames(sourceDirectoryFd, budget),
            index: 0,
            ownsDescriptors: true,
          });
        } catch (error) {
          closeSync(targetDirectoryFd);
          closeSync(sourceDirectoryFd);
          throw error;
        }
        continue;
      }

      copyTrustedRegularFile(frame.sourceFd, frame.targetFd, name, relativePath, budget, afterFileChunk);
    }
  } finally {
    for (const frame of frames.reverse()) {
      if (!frame.ownsDescriptors) continue;
      closeSync(frame.targetFd);
      closeSync(frame.sourceFd);
    }
  }
}

function digestTrustedContextTree(
  rootFd: number,
  excludeRelocationMarker = false,
  budget = createTraversalBudget(DEFAULT_LEGACY_RELOCATION_LIMITS),
): string {
  const hash = createHash("sha256");
  hash.update(`R\0${(0o700).toString(8)}\0`);
  const frames: DigestTraversalFrame[] = [
    {
      directoryFd: rootFd,
      prefix: "",
      depth: 0,
      names: collectBoundedDirectoryNames(
        rootFd,
        budget,
        excludeRelocationMarker ? LEGACY_RELOCATION_MARKER_FILE : null,
      ),
      index: 0,
      ownsDescriptor: false,
    },
  ];
  try {
    while (frames.length > 0) {
      const frame = frames.at(-1);
      if (!frame) break;
      const name = frame.names[frame.index++];
      if (name === undefined) {
        frames.pop();
        if (frame.ownsDescriptor) closeSync(frame.directoryFd);
        continue;
      }
      const relativePath = frame.prefix ? `${frame.prefix}/${name}` : name;
      const childDirectoryFd = openEnumeratedDirectoryChildFd(frame.directoryFd, name);
      if (childDirectoryFd !== null) {
        const childDepth = frame.depth + 1;
        if (childDepth > budget.limits.maxDepth) {
          closeSync(childDirectoryFd);
          throw new Error("legacy chat context exceeds the maximum depth");
        }
        hash.update(`D\0${relativePath}\0${safeRelocationMode(fstatSync(childDirectoryFd).mode).toString(8)}\0`);
        try {
          frames.push({
            directoryFd: childDirectoryFd,
            prefix: relativePath,
            depth: childDepth,
            names: collectBoundedDirectoryNames(childDirectoryFd, budget),
            index: 0,
            ownsDescriptor: true,
          });
        } catch (error) {
          closeSync(childDirectoryFd);
          throw error;
        }
        continue;
      }
      hashTrustedRegularFile(frame.directoryFd, name, relativePath, hash, budget);
    }
  } finally {
    for (const frame of frames.reverse()) {
      if (frame.ownsDescriptor) closeSync(frame.directoryFd);
    }
  }
  return hash.digest("hex");
}

function copyTrustedRegularFile(
  sourceParentFd: number,
  targetParentFd: number,
  name: string,
  relativePath: string,
  budget: TraversalBudget,
  afterFileChunk?: (relativePath: string, totalBytesRead: number) => void,
): void {
  const sourceFileFd = openFileForReadAt(sourceParentFd, name);
  if (sourceFileFd === null) throw new Error(`legacy chat context contains an unsafe entry: ${relativePath}`);
  let targetFileFd: number | null = null;
  try {
    const sourceIdentity = validateTrustedRegularFileBeforeRead(sourceFileFd, budget);
    targetFileFd = openFileForExclusiveWriteAt(targetParentFd, name);
    streamTrustedRegularFile(
      sourceFileFd,
      sourceIdentity,
      budget,
      (chunk) => writeAll(targetFileFd as number, chunk),
      (totalBytesRead) => afterFileChunk?.(relativePath, totalBytesRead),
    );
    fchmodSync(targetFileFd, safeRelocationMode(sourceIdentity.mode));
    const targetIdentity = fstatSync(targetFileFd);
    if (
      !targetIdentity.isFile() ||
      targetIdentity.nlink !== 1 ||
      targetIdentity.size !== sourceIdentity.size ||
      (targetIdentity.dev === sourceIdentity.dev && targetIdentity.ino === sourceIdentity.ino)
    ) {
      throw new Error("legacy chat context relocation did not create a trusted fresh file");
    }
  } finally {
    if (targetFileFd !== null) closeSync(targetFileFd);
    closeSync(sourceFileFd);
  }
}

function hashTrustedRegularFile(
  parentFd: number,
  name: string,
  relativePath: string,
  hash: ReturnType<typeof createHash>,
  budget: TraversalBudget,
): void {
  const fileFd = openFileForReadAt(parentFd, name);
  if (fileFd === null) throw new Error(`chat context contains an unsafe entry: ${relativePath}`);
  try {
    const identity = validateTrustedRegularFileBeforeRead(fileFd, budget);
    hash.update(`F\0${relativePath}\0${safeRelocationMode(identity.mode).toString(8)}\0${identity.size}\0`);
    streamTrustedRegularFile(fileFd, identity, budget, (chunk) => hash.update(chunk));
  } finally {
    closeSync(fileFd);
  }
}

function safeRelocationMode(mode: number): number {
  return mode & 0o777;
}

function validateTrustedRegularFileBeforeRead(fileFd: number, budget: TraversalBudget): Stats {
  const before = fstatSync(fileFd);
  if (!before.isFile() || before.nlink !== 1) {
    throw new Error("legacy chat context contains a non-regular or hardlinked file");
  }
  if (before.size > budget.limits.maxFileBytes) {
    throw new Error("legacy chat context file exceeds the per-file byte limit");
  }
  if (budget.totalBytes + before.size > budget.limits.maxTotalBytes) {
    throw new Error("legacy chat context exceeds the total byte limit");
  }
  return before;
}

function streamTrustedRegularFile(
  fileFd: number,
  before: Stats,
  budget: TraversalBudget,
  consumeChunk: (chunk: Buffer) => void,
  afterChunk?: (totalBytesRead: number) => void,
): void {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  while (true) {
    const bytesRead = readSync(fileFd, chunk, 0, chunk.byteLength, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > before.size || total > budget.limits.maxFileBytes) {
      throw new Error("legacy chat context file changed or exceeded the per-file byte limit during relocation");
    }
    if (budget.totalBytes + total > budget.limits.maxTotalBytes) {
      throw new Error("legacy chat context exceeds the total byte limit");
    }
    consumeChunk(chunk.subarray(0, bytesRead));
    afterChunk?.(total);
  }
  const after = fstatSync(fileFd);
  if (
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.nlink !== 1 ||
    safeRelocationMode(after.mode) !== safeRelocationMode(before.mode) ||
    after.size !== before.size ||
    total !== before.size
  ) {
    throw new Error("legacy chat context file changed during relocation");
  }
  budget.totalBytes += total;
}

function writeAll(fileFd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fileFd, bytes, offset, bytes.length - offset);
    if (written === 0) throw new Error("legacy chat context streaming write made no progress");
    offset += written;
  }
}

function collectBoundedDirectoryNames(
  directoryFd: number,
  budget: TraversalBudget,
  excludedRootName: string | null = null,
): string[] {
  const names: string[] = [];
  forEachDirectoryNameAt(directoryFd, (name) => {
    if (excludedRootName !== null && name === excludedRootName) return;
    consumeTraversalEntry(budget);
    names.push(name);
  });
  return names.sort((a, b) => a.localeCompare(b));
}

function createTraversalBudget(limits: LegacyRelocationLimits): TraversalBudget {
  return { entries: 0, totalBytes: 0, limits: validateLegacyRelocationLimits(limits) };
}

function consumeTraversalEntry(budget: TraversalBudget): void {
  budget.entries += 1;
  if (budget.entries > budget.limits.maxEntries) {
    throw new Error("legacy chat context exceeds the entry-count limit");
  }
}

function validateLegacyRelocationLimits(limits: LegacyRelocationLimits): LegacyRelocationLimits {
  for (const value of [limits.maxDepth, limits.maxEntries, limits.maxFileBytes, limits.maxTotalBytes]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("legacy relocation limits must be non-negative");
  }
  return limits;
}

function parseLegacyRelocationMarker(raw: Buffer): LegacyRelocationMarker {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("legacy chat context relocation marker is invalid");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    !("taskId" in parsed) ||
    typeof parsed.taskId !== "string" ||
    !isValidUUID(parsed.taskId) ||
    !("projectId" in parsed) ||
    typeof parsed.projectId !== "string" ||
    !isValidUUID(parsed.projectId) ||
    !("slug" in parsed) ||
    typeof parsed.slug !== "string" ||
    !("sourceDev" in parsed) ||
    typeof parsed.sourceDev !== "string" ||
    !/^\d+$/.test(parsed.sourceDev) ||
    !("sourceIno" in parsed) ||
    typeof parsed.sourceIno !== "string" ||
    !/^\d+$/.test(parsed.sourceIno) ||
    !("targetDev" in parsed) ||
    typeof parsed.targetDev !== "string" ||
    !/^\d+$/.test(parsed.targetDev) ||
    !("targetIno" in parsed) ||
    typeof parsed.targetIno !== "string" ||
    !/^\d+$/.test(parsed.targetIno) ||
    !("treeSha256" in parsed) ||
    typeof parsed.treeSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed.treeSha256)
  ) {
    throw new Error("legacy chat context relocation marker is invalid");
  }
  assertChatContextSlug(parsed.slug);
  return parsed as LegacyRelocationMarker;
}
