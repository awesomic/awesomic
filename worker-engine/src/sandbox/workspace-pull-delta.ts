import { createHash } from "node:crypto";
import { MAX_BRIDGE_DIRECTORIES, MAX_BRIDGE_FILES, MAX_BRIDGE_TOTAL_BYTES } from "./bridge-limits.ts";
import type {
  WorkspaceBridgeFailedPath,
  WorkspaceBridgePushIncompleteness,
  WorkspacePullTruncation,
} from "./file-bridge.ts";
import {
  MAX_BRIDGE_ARCHIVE_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
  WORKSPACE_PULL_ARCHIVE_VERSION,
  WORKSPACE_PULL_BASELINE_MAX_BYTES,
  WORKSPACE_PULL_BASELINE_VERSION,
} from "./workspace-pull-archive-script.ts";

export type WorkspacePullRootKind = "project" | "task_project" | "chat_context";

export interface WorkspacePullArchiveMetadata {
  version: typeof WORKSPACE_PULL_ARCHIVE_VERSION;
  archivePath: string;
  archiveBytes: number;
  manifestPath: string;
  manifestBytes: number;
  manifestCount: number;
  manifestComplete: boolean;
  manifestEntryCap: number;
  manifestBytesCap: number;
  selectedCount: number;
  selectedBytes: number;
  directoryCount: number;
  directoryCap: number;
  selectionComplete: boolean;
  oversized: number;
  fileCountCap: number;
  totalCap: number;
  baselineIdentity: string | null;
  hashAlgorithm: "sha256sum" | "openssl" | null;
  manifestDigestComplete: boolean;
  paginationIdentity: string | null;
  paginationOffset: number;
  paginationNextOffset: number;
  paginationCount: number;
  paginationIndex: number;
}

export interface WorkspacePullManifestEntry {
  path: string;
  size: number;
  digest: string;
}

export type WorkspacePullManifestFailureReason = "manifest_path_disallowed" | "manifest_malformed";

export type WorkspacePullManifestParseResult =
  | {
      ok: true;
      /** Entries admitted by the host policy. */
      entries: WorkspacePullManifestEntry[];
      /** All structurally safe scanner entries, retained when host filtering drops any. */
      protocolEntries?: WorkspacePullManifestEntry[];
    }
  | { ok: false; reason: WorkspacePullManifestFailureReason };

export type WorkspacePullArchiveManifestFailureReason =
  | "manifest_malformed"
  | "archive_size_mismatch"
  | "archive_digest_mismatch";

export type WorkspacePullArchiveManifestMatchResult =
  | { ok: true }
  | { ok: false; reason: WorkspacePullArchiveManifestFailureReason };

export type WorkspacePullBaselineEntry = WorkspacePullManifestEntry;

interface WorkspacePullArchiveFile {
  path: string;
  content: Buffer;
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const WORKSPACE_PULL_ARCHIVE_PATH = /^\/(?:[^/]+\/)+\.somic-pull-[a-f0-9]{32}\.tar$/;
const WORKSPACE_PULL_MANIFEST_PATH = /^\/(?:[^/]+\/)+\.somic-pull-[a-f0-9]{32}\.manifest$/;
const WORKSPACE_PULL_IDENTITY = /^[a-f0-9]{32}$/;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseWorkspacePullArchiveMetadata(stdout: string): WorkspacePullArchiveMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.replaceAll("\0", "").trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const metadata = parsed as Partial<WorkspacePullArchiveMetadata>;
  const directoryCount = metadata.directoryCount ?? 0;
  const directoryCap = metadata.directoryCap ?? 0;
  // Version 4 made the pagination binding explicit. Do not default omitted
  // fields: absence would make forged/stale metadata look like a valid
  // non-paginated response.
  const paginationIdentity = metadata.paginationIdentity;
  const paginationOffset = metadata.paginationOffset;
  const paginationNextOffset = metadata.paginationNextOffset;
  const paginationCount = metadata.paginationCount;
  const paginationIndex = metadata.paginationIndex;
  if (
    metadata.version !== WORKSPACE_PULL_ARCHIVE_VERSION ||
    typeof metadata.archivePath !== "string" ||
    !WORKSPACE_PULL_ARCHIVE_PATH.test(metadata.archivePath) ||
    !isNonNegativeInteger(metadata.archiveBytes) ||
    metadata.archiveBytes === 0 ||
    metadata.archiveBytes > MAX_BRIDGE_ARCHIVE_BYTES ||
    typeof metadata.manifestPath !== "string" ||
    !WORKSPACE_PULL_MANIFEST_PATH.test(metadata.manifestPath) ||
    !isNonNegativeInteger(metadata.manifestBytes) ||
    metadata.manifestBytes > MAX_WORKSPACE_PULL_MANIFEST_BYTES ||
    !isNonNegativeInteger(metadata.manifestCount) ||
    metadata.manifestCount > MAX_WORKSPACE_PULL_MANIFEST_ENTRIES ||
    typeof metadata.manifestComplete !== "boolean" ||
    !isNonNegativeInteger(metadata.manifestEntryCap) ||
    !isNonNegativeInteger(metadata.manifestBytesCap) ||
    metadata.manifestComplete !== (metadata.manifestEntryCap + metadata.manifestBytesCap === 0) ||
    !isNonNegativeInteger(metadata.selectedCount) ||
    metadata.selectedCount > MAX_BRIDGE_FILES ||
    !isNonNegativeInteger(metadata.selectedBytes) ||
    metadata.selectedBytes > MAX_BRIDGE_TOTAL_BYTES ||
    !isNonNegativeInteger(directoryCount) ||
    directoryCount > MAX_BRIDGE_DIRECTORIES ||
    !isNonNegativeInteger(directoryCap) ||
    typeof metadata.selectionComplete !== "boolean" ||
    !isNonNegativeInteger(metadata.oversized) ||
    !isNonNegativeInteger(metadata.fileCountCap) ||
    !isNonNegativeInteger(metadata.totalCap) ||
    metadata.selectionComplete !==
      (metadata.oversized + metadata.fileCountCap + metadata.totalCap + directoryCap === 0) ||
    (metadata.baselineIdentity !== null &&
      (typeof metadata.baselineIdentity !== "string" || !WORKSPACE_PULL_IDENTITY.test(metadata.baselineIdentity))) ||
    (metadata.hashAlgorithm !== null &&
      metadata.hashAlgorithm !== "sha256sum" &&
      metadata.hashAlgorithm !== "openssl") ||
    typeof metadata.manifestDigestComplete !== "boolean" ||
    (metadata.manifestDigestComplete && metadata.hashAlgorithm === null) ||
    (metadata.baselineIdentity !== null && metadata.hashAlgorithm === null) ||
    (paginationIdentity !== null &&
      (typeof paginationIdentity !== "string" || !WORKSPACE_PULL_IDENTITY.test(paginationIdentity))) ||
    !isNonNegativeInteger(paginationOffset) ||
    !isNonNegativeInteger(paginationNextOffset) ||
    paginationNextOffset < paginationOffset ||
    !isNonNegativeInteger(paginationCount) ||
    paginationCount > MAX_WORKSPACE_PULL_MANIFEST_ENTRIES ||
    !isNonNegativeInteger(paginationIndex) ||
    paginationIndex > paginationCount ||
    (paginationIdentity !== null && metadata.selectionComplete && paginationIndex !== paginationCount) ||
    (paginationIdentity !== null && metadata.selectedCount > 0 && paginationNextOffset === paginationOffset) ||
    (paginationIdentity === null &&
      (paginationOffset !== 0 || paginationNextOffset !== 0 || paginationCount !== 0 || paginationIndex !== 0))
  ) {
    return null;
  }
  return {
    ...metadata,
    directoryCount,
    directoryCap,
    paginationIdentity,
    paginationOffset,
    paginationNextOffset,
    paginationCount,
    paginationIndex,
  } as WorkspacePullArchiveMetadata;
}

export function parseWorkspacePullManifestEntries(
  raw: Buffer,
  rootKind: WorkspacePullRootKind,
  pathIsAllowed: (path: string, rootKind: WorkspacePullRootKind) => boolean,
): WorkspacePullManifestParseResult {
  const malformed = (): WorkspacePullManifestParseResult => ({ ok: false, reason: "manifest_malformed" });
  if (raw.byteLength > MAX_WORKSPACE_PULL_MANIFEST_BYTES) return malformed();
  if (raw.byteLength === 0) return { ok: true, entries: [] };
  if (raw[raw.byteLength - 1] !== 0) return malformed();
  const entries: WorkspacePullManifestEntry[] = [];
  const seen = new Set<string>();
  const fields: string[] = [];
  let start = 0;
  for (let offset = 0; offset < raw.byteLength; offset++) {
    if (raw[offset] !== 0) continue;
    if (offset === start) return malformed();
    let field: string;
    try {
      field = UTF8_DECODER.decode(raw.subarray(start, offset));
    } catch {
      return malformed();
    }
    fields.push(field);
    if (fields.length === 3) {
      if (entries.length >= MAX_WORKSPACE_PULL_MANIFEST_ENTRIES) return malformed();
      const [path, rawSize, digest] = fields;
      if (path === undefined || rawSize === undefined || digest === undefined) return malformed();
      if (!pathIsAllowed(path, rootKind)) return { ok: false, reason: "manifest_path_disallowed" };
      const size = Number(rawSize);
      if (
        seen.has(path) ||
        !/^(0|[1-9][0-9]*)$/.test(rawSize) ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !/^[a-f0-9]{64}$/.test(digest)
      ) {
        return malformed();
      }
      seen.add(path);
      entries.push({ path, size, digest });
      fields.length = 0;
    }
    start = offset + 1;
  }
  return start === raw.byteLength && fields.length === 0 ? { ok: true, entries } : malformed();
}

export function serializeWorkspacePullBaseline(input: {
  rootKind: WorkspacePullRootKind;
  identity: string;
  files: readonly { path: string; content: Buffer }[];
  pathIsAllowed: (path: string, rootKind: WorkspacePullRootKind) => boolean;
}): Buffer | null {
  return serializeWorkspacePullBaselineEntries({
    ...input,
    files: input.files.map((file) => ({
      path: file.path,
      size: file.content.byteLength,
      digest: createHash("sha256").update(file.content).digest("hex"),
    })),
  });
}

/**
 * UTF-8 byte order over paths — the order the sandbox's `LC_ALL=C sort -z` scan
 * and byte-order shell merge use. JavaScript string comparison (UTF-16 code
 * units) disagrees with it for some valid Unicode names, which would make the
 * shell reject the baseline and silently degrade the pull to a full archive.
 */
export function compareWorkspacePullPaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf-8"), Buffer.from(right, "utf-8"));
}

export function serializeWorkspacePullBaselineEntries(input: {
  rootKind: WorkspacePullRootKind;
  identity: string;
  files: readonly WorkspacePullBaselineEntry[];
  pathIsAllowed: (path: string, rootKind: WorkspacePullRootKind) => boolean;
}): Buffer | null {
  if (!WORKSPACE_PULL_IDENTITY.test(input.identity) || input.files.length > MAX_WORKSPACE_PULL_MANIFEST_ENTRIES) {
    return null;
  }
  const sorted = [...input.files].sort((left, right) => compareWorkspacePullPaths(left.path, right.path));
  const seen = new Set<string>();
  const chunks = [
    Buffer.from(`${WORKSPACE_PULL_BASELINE_VERSION}\0${input.identity}\0${input.rootKind}\0${sorted.length}\0`),
  ];
  let bytes = chunks[0]?.byteLength ?? 0;
  for (const file of sorted) {
    if (!input.pathIsAllowed(file.path, input.rootKind) || seen.has(file.path)) return null;
    seen.add(file.path);
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.digest)) return null;
    const chunk = Buffer.from(`${file.path}\0${file.size}\0${file.digest}\0`);
    bytes += chunk.byteLength;
    if (bytes > WORKSPACE_PULL_BASELINE_MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

/** Baseline entries for a root whose host content is already resident in memory. */
export function workspacePullBaselineEntriesFrom(
  files: readonly { path: string; content: Buffer }[],
): WorkspacePullBaselineEntry[] {
  return files.map((file) => ({
    path: file.path,
    size: file.content.byteLength,
    digest: createHash("sha256").update(file.content).digest("hex"),
  }));
}

/**
 * Provenance for the paths a manifest and a freshly re-read host baseline agree
 * on, entry by entry. Neither the manifest's nor the baseline's completeness
 * flag is a precondition: an entry either matches the host bytes on disk or is
 * dropped, so a partial scan yields fewer entries rather than wrong ones.
 */
export function buildWorkspacePullProvenanceEntriesFromBaseline(input: {
  manifestEntries: readonly WorkspacePullManifestEntry[];
  manifestDigestComplete: boolean;
  baselineFiles: readonly WorkspacePullBaselineEntry[];
}): Array<{ path: string; digest: string }> {
  if (!input.manifestDigestComplete) return [];
  const baseline = new Map(input.baselineFiles.map((file) => [file.path, file]));
  const provenance: Array<{ path: string; digest: string }> = [];
  for (const entry of input.manifestEntries) {
    const current = baseline.get(entry.path);
    if (!current || current.size !== entry.size || current.digest !== entry.digest) continue;
    provenance.push({ path: entry.path, digest: current.digest });
  }
  return provenance;
}

export function buildWorkspacePullProvenanceEntries(input: {
  manifestEntries: readonly WorkspacePullManifestEntry[];
  manifestComplete: boolean;
  manifestDigestComplete: boolean;
  appliedFiles: readonly WorkspacePullArchiveFile[];
  baselineFiles: readonly WorkspacePullArchiveFile[];
}): Array<{ path: string; digest: string }> {
  const applied = new Map(input.appliedFiles.map((file) => [file.path, file.content]));
  const baseline = new Map(input.baselineFiles.map((file) => [file.path, file.content]));
  const provenance: Array<{ path: string; digest: string }> = [];
  for (const entry of input.manifestEntries) {
    const appliedContent = applied.get(entry.path);
    if (appliedContent) {
      const digest = createHash("sha256").update(appliedContent).digest("hex");
      if (appliedContent.byteLength !== entry.size || (input.manifestDigestComplete && digest !== entry.digest)) {
        continue;
      }
      provenance.push({ path: entry.path, digest });
      continue;
    }
    const baselineContent = baseline.get(entry.path);
    if (!baselineContent || !input.manifestDigestComplete) continue;
    const digest = createHash("sha256").update(baselineContent).digest("hex");
    if (baselineContent.byteLength !== entry.size || digest !== entry.digest) continue;
    provenance.push({ path: entry.path, digest });
  }
  return provenance;
}

/**
 * Binds parsed archive metadata to the exact per-pull paths, baseline identity, and
 * caps this invocation asked for. Metadata that describes any other pull is refused.
 */
export function workspacePullArchiveMetadataBinds(
  metadata: WorkspacePullArchiveMetadata,
  expected: {
    archivePath: string;
    manifestPath: string;
    baselineIdentity: string | null;
    paginationIdentity?: string | null;
    paginationOffset?: number;
    paginationCount?: number;
    paginationIndex?: number;
    maxFiles: number;
    maxBytes: number;
  },
): boolean {
  return (
    metadata.archivePath === expected.archivePath &&
    metadata.manifestPath === expected.manifestPath &&
    (metadata.baselineIdentity === null || metadata.baselineIdentity === expected.baselineIdentity) &&
    metadata.paginationIdentity === (expected.paginationIdentity ?? null) &&
    metadata.paginationOffset === (expected.paginationOffset ?? 0) &&
    (expected.paginationCount === undefined || metadata.paginationCount === expected.paginationCount) &&
    (expected.paginationIndex === undefined ||
      metadata.paginationIndex - metadata.selectedCount === expected.paginationIndex) &&
    (!metadata.selectionComplete || metadata.paginationIndex === metadata.paginationCount) &&
    metadata.selectedCount <= expected.maxFiles &&
    metadata.selectedBytes <= expected.maxBytes
  );
}

/**
 * Every archived file must match the retained manifest facts for its path. Manifest
 * completeness controls whole-tree/deletion authority elsewhere; it never weakens
 * the path, size, or available digest proof for entries the manifest did retain.
 */
export function workspacePullArchiveMatchesManifest(input: {
  manifestEntries: readonly WorkspacePullManifestEntry[];
  manifestComplete: boolean;
  manifestDigestComplete: boolean;
  files: readonly WorkspacePullArchiveFile[];
}): WorkspacePullArchiveManifestMatchResult {
  const byPath = new Map(input.manifestEntries.map((entry) => [entry.path, entry]));
  for (const file of input.files) {
    const entry = byPath.get(file.path);
    if (!entry) return { ok: false, reason: "manifest_malformed" };
    if (entry.size !== file.content.byteLength) return { ok: false, reason: "archive_size_mismatch" };
    if (input.manifestDigestComplete && entry.digest !== createHash("sha256").update(file.content).digest("hex")) {
      return { ok: false, reason: "archive_digest_mismatch" };
    }
  }
  return { ok: true };
}

/**
 * How many project-root paths this transfer could not carry. Push-side and
 * pull-side failures describe the same paths from two directions, so the count
 * is the larger of the two rather than their sum.
 */
export function workspacePullTransferFailedCount(input: {
  pushIncompleteness: WorkspaceBridgePushIncompleteness | undefined;
  pushFailedProjectPaths: readonly unknown[];
  failedPaths: readonly WorkspaceBridgeFailedPath[];
}): number {
  return Math.max(
    input.pushIncompleteness?.transferFailed ?? 0,
    input.pushFailedProjectPaths.length +
      input.failedPaths.filter((failedPath) => failedPath.root === "project").length,
  );
}

/**
 * The truncation record a pull reports, or `undefined` when the pull carried
 * everything it promised.
 *
 * A missing `pullMetadata` means the sandbox never produced trustworthy archive
 * metadata: nothing about the sandbox tree is known, so the record states only
 * the push-side caps and is structural by construction. Otherwise the kind is
 * structural when either side hit a cap that repeating the transfer cannot
 * clear, and transient only when every observed problem is a per-call budget or
 * a failed individual path.
 */
export function buildWorkspacePullTruncation(input: {
  pullMetadata: WorkspacePullArchiveMetadata | null;
  pushIncompleteness: WorkspaceBridgePushIncompleteness | undefined;
  /** Whether the caller has a push deletion baseline at all; without one, deletions were never in play. */
  hasPushBaseline: boolean;
  transferFailed: number;
  manifestComplete: boolean;
  deletionAuthorized: boolean;
  laterRoundIncomplete: boolean;
  roundsAttempted: number;
}): WorkspacePullTruncation | undefined {
  const push = input.pushIncompleteness;
  const pull = input.pullMetadata;
  if (!pull) {
    return {
      kind: "structural",
      manifestComplete: false,
      deletionAuthorized: false,
      fileCountCap: push?.fileCountCap ?? 0,
      totalCap: push?.totalCap ?? 0,
      oversized: push?.oversized ?? 0,
      manifestEntryCap: 0,
      manifestBytesCap: 0,
      directoryCap: push?.directoryCountCap ?? 0,
      scanEntryCap: push?.scanEntryCap ?? 0,
      readFailed: push?.readFailed ?? 0,
      transferFailed: input.transferFailed,
    };
  }
  if (
    pull.selectionComplete &&
    pull.manifestComplete &&
    !input.laterRoundIncomplete &&
    (!input.hasPushBaseline || input.deletionAuthorized)
  ) {
    return undefined;
  }
  const structuralPushProblem =
    (push?.oversized ?? 0) > 0 ||
    (push?.scanEntryCap ?? 0) > 0 ||
    (push?.directoryCountCap ?? 0) > 0 ||
    (push?.readFailed ?? 0) > 0;
  const structuralPullProblem =
    input.laterRoundIncomplete ||
    pull.oversized > 0 ||
    pull.manifestEntryCap > 0 ||
    pull.manifestBytesCap > 0 ||
    pull.directoryCap > 0;
  const transientProblem =
    pull.fileCountCap > 0 ||
    pull.totalCap > 0 ||
    (push?.fileCountCap ?? 0) > 0 ||
    (push?.totalCap ?? 0) > 0 ||
    input.transferFailed > 0;
  return {
    kind: structuralPushProblem || structuralPullProblem || !transientProblem ? "structural" : "transient",
    manifestComplete: input.manifestComplete,
    deletionAuthorized: input.deletionAuthorized,
    fileCountCap: pull.fileCountCap + (push?.fileCountCap ?? 0),
    totalCap: pull.totalCap + (push?.totalCap ?? 0),
    oversized: pull.oversized + (push?.oversized ?? 0),
    manifestEntryCap: pull.manifestEntryCap,
    manifestBytesCap: pull.manifestBytesCap,
    directoryCap: pull.directoryCap + (push?.directoryCountCap ?? 0),
    scanEntryCap: push?.scanEntryCap ?? 0,
    readFailed: push?.readFailed ?? 0,
    transferFailed: input.transferFailed,
    roundsAttempted: input.roundsAttempted,
  };
}
