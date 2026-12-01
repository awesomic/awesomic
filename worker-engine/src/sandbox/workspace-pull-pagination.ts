import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { createLogger } from "@/shared/logger.ts";
import type { SandboxHandle } from "./backend.ts";
import { MAX_BRIDGE_FILE_BYTES, PULL_ENUMERATION_TIMEOUT_MS } from "./bridge-limits.ts";
import { bump, removeSandboxFiles } from "./bridge-transfer.ts";
import {
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
  WORKSPACE_PULL_ARCHIVE_SCRIPT,
} from "./workspace-pull-archive-script.ts";
import { writeWorkspacePullBaseline } from "./workspace-pull-baseline.ts";
import {
  parseWorkspacePullArchiveMetadata,
  type WorkspacePullArchiveMetadata,
  type WorkspacePullBaselineEntry,
  type WorkspacePullManifestEntry,
  type WorkspacePullManifestParseResult,
  type WorkspacePullRootKind,
  workspacePullArchiveMatchesManifest,
  workspacePullArchiveMetadataBinds,
} from "./workspace-pull-delta.ts";

const log = createLogger("workspace-pull-pagination");

export interface WorkspacePullPageFile {
  path: string;
  content: Buffer;
}

export interface ParsedWorkspacePullPage {
  files: WorkspacePullPageFile[];
  directories: string[];
}

export type WorkspacePullArchiveParseResult =
  | {
      ok: true;
      /** Entries admitted by the host policy. */
      archive: ParsedWorkspacePullPage;
      /** Structurally valid scanner entries before host filtering. */
      protocolArchive?: ParsedWorkspacePullPage;
    }
  | { ok: false; reason: "archive_invalid" | "archive_size_mismatch" };

export interface PulledWorkspaceRootPage {
  files: WorkspacePullPageFile[];
  /** Safe scanner files dropped only because the full host matcher ignores them. */
  protocolFilteredCount: number;
  manifestEntries: WorkspacePullManifestEntry[];
  manifestPaths: string[];
  directories: string[];
  metadata: WorkspacePullArchiveMetadata;
}

export interface WorkspacePullPaginationState {
  identity: string;
  path: string;
  offset: number;
  index: number;
  count?: number;
  manifestEntries?: WorkspacePullManifestEntry[];
  protocolManifestEntries?: WorkspacePullManifestEntry[];
  directories?: string[];
  metadata?: WorkspacePullArchiveMetadata;
  plannedEntries?: WorkspacePullManifestEntry[];
  /** Current unresolved page-budget contribution to the shared result histogram. */
  fileCountCap: number;
  /** Current unresolved page-budget contribution to the shared result histogram. */
  totalCap: number;
}

export function createWorkspacePullPaginationState(scratchRoot: string): WorkspacePullPaginationState {
  if (!isAbsolute(scratchRoot)) throw new Error("Workspace pull scratch root must be absolute");
  const identity = randomUUID().replaceAll("-", "");
  return {
    identity,
    path: join(scratchRoot, `.somic-pull-${identity}.pages`),
    offset: 0,
    index: 0,
    fileCountCap: 0,
    totalCap: 0,
  };
}

function replacePaginationCap(
  skipped: Record<string, number>,
  reason: "file_count_cap" | "total_cap",
  previous: number,
  current: number,
): void {
  const next = Math.max(0, (skipped[reason] ?? 0) - previous) + current;
  if (next > 0) skipped[reason] = next;
  else delete skipped[reason];
}

export async function cleanupWorkspacePullPagination(input: {
  sandbox: SandboxHandle;
  state: WorkspacePullPaginationState;
  skipped: Record<string, number>;
}): Promise<void> {
  try {
    await input.sandbox.removeFile(input.state.path);
  } catch {
    bump(input.skipped, "cleanup_failed");
  }
}

export function selectWorkspacePullPage(
  entries: readonly WorkspacePullManifestEntry[],
  start: number,
  limits: { maxFiles: number; maxBytes: number },
): WorkspacePullManifestEntry[] {
  const selected: WorkspacePullManifestEntry[] = [];
  let bytes = 0;
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || selected.length >= limits.maxFiles || bytes + entry.size > limits.maxBytes) break;
    selected.push(entry);
    bytes += entry.size;
  }
  return selected;
}

/** Exact whole-pull envelope derived from the already-validated immutable plan. */
export function workspacePullOperationalPlan(
  state: WorkspacePullPaginationState,
  laterPageLimits: { maxFiles: number; maxBytes: number },
): { maxRounds: number; maxBytes: number } | null {
  const entries = state.plannedEntries;
  if (!entries || state.index < 0 || state.index > entries.length) return null;
  if (state.metadata?.selectionComplete === false && state.index === entries.length) return null;
  let index = state.index;
  let remainingPages = 0;
  while (index < entries.length) {
    const page = selectWorkspacePullPage(entries, index, laterPageLimits);
    if (page.length === 0) return null;
    index += page.length;
    remainingPages++;
  }
  return {
    maxRounds: 1 + remainingPages,
    maxBytes: entries.reduce((total, entry) => total + entry.size, 0),
  };
}

export async function pullSandboxRootPage(input: {
  sandbox: SandboxHandle;
  root: string;
  /** Existing server-derived directory outside every project and chat-context scan root. */
  scratchRoot: string;
  rootKind: WorkspacePullRootKind;
  limits: { maxFiles: number; maxBytes: number };
  skipped: Record<string, number>;
  baselineFiles: readonly WorkspacePullBaselineEntry[];
  baselineComplete: boolean;
  pagination?: WorkspacePullPaginationState;
  timeoutMs?: number;
  /** The project's ignore rules as scanner argv data (`name:…` / `path:…`); none when omitted. */
  scannerIgnoreArgs?: readonly string[];
  pathIsAllowed: (path: string, rootKind: WorkspacePullRootKind) => boolean;
  parseManifest: (raw: Buffer, rootKind: WorkspacePullRootKind) => WorkspacePullManifestParseResult;
  parseArchive: (
    raw: Buffer,
    metadata: WorkspacePullArchiveMetadata,
    rootKind: WorkspacePullRootKind,
  ) => WorkspacePullArchiveParseResult;
}): Promise<PulledWorkspaceRootPage | null> {
  const scratchFromRoot = relative(input.root, input.scratchRoot);
  if (!isAbsolute(input.scratchRoot) || (scratchFromRoot !== ".." && !scratchFromRoot.startsWith(`..${sep}`))) {
    throw new Error("Workspace pull scratch root must be outside the scanned root");
  }
  const token = randomUUID().replaceAll("-", "");
  const scanPath = join(input.scratchRoot, `.somic-pull-${token}.scan`);
  const listPath = join(input.scratchRoot, `.somic-pull-${token}.list`);
  const archivePath = join(input.scratchRoot, `.somic-pull-${token}.tar`);
  const directoryPath = join(input.scratchRoot, `.somic-pull-${token}.directories`);
  const manifestPath = join(input.scratchRoot, `.somic-pull-${token}.manifest`);
  const baselinePath = join(input.scratchRoot, `.somic-pull-${token}.baseline`);
  const cleanupPaths = [scanPath, listPath, archivePath, directoryPath, manifestPath, baselinePath];
  try {
    const baselineWritten = input.pagination?.metadata
      ? false
      : await writeWorkspacePullBaseline({
          sandbox: input.sandbox,
          path: baselinePath,
          rootKind: input.rootKind,
          identity: token,
          files: input.baselineFiles,
          complete: input.baselineComplete,
          pathIsAllowed: input.pathIsAllowed,
          skipped: input.skipped,
        });
    let archiveCommand: Awaited<ReturnType<SandboxHandle["runCommand"]>>;
    try {
      archiveCommand = await input.sandbox.runCommand(
        "bash",
        [
          "-lc",
          WORKSPACE_PULL_ARCHIVE_SCRIPT,
          "file-bridge",
          scanPath,
          listPath,
          archivePath,
          directoryPath,
          manifestPath,
          input.rootKind,
          String(input.limits.maxFiles),
          String(input.limits.maxBytes),
          String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
          String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
          baselineWritten ? baselinePath : "",
          baselineWritten ? token : "",
          input.pagination?.path ?? "",
          input.pagination?.identity ?? "",
          String(input.pagination?.offset ?? 0),
          String(input.pagination?.count ?? 0),
          String(input.pagination?.index ?? 0),
          input.pagination ? (input.pagination.metadata ? "resume" : "create") : "none",
          ...(input.scannerIgnoreArgs ?? []),
        ],
        {
          cwd: input.root,
          timeoutMs: Math.max(1, Math.min(PULL_ENUMERATION_TIMEOUT_MS, input.timeoutMs ?? PULL_ENUMERATION_TIMEOUT_MS)),
          trustedControlPlane: "file-bridge",
        },
      );
    } catch (error) {
      log.warn("workspace pull enumeration command failed", {
        root_kind: input.rootKind,
        exit_code: null,
        error_name: error instanceof Error ? error.name : typeof error,
      });
      bump(input.skipped, "enumerate_failed");
      return null;
    }
    if (archiveCommand.exitCode !== 0) {
      log.warn("workspace pull enumeration command failed", {
        root_kind: input.rootKind,
        exit_code: archiveCommand.exitCode,
        error_name: null,
      });
      bump(input.skipped, "enumerate_failed");
      return null;
    }

    const metadata = parseWorkspacePullArchiveMetadata(archiveCommand.stdout);
    if (
      !metadata ||
      !workspacePullArchiveMetadataBinds(metadata, {
        archivePath,
        manifestPath,
        baselineIdentity: baselineWritten ? token : null,
        paginationIdentity: input.pagination?.identity ?? null,
        paginationOffset: input.pagination?.offset ?? 0,
        ...(input.pagination?.count === undefined ? {} : { paginationCount: input.pagination.count }),
        ...(input.pagination?.count === undefined ? {} : { paginationIndex: input.pagination.index }),
        maxFiles: input.limits.maxFiles,
        maxBytes: input.limits.maxBytes,
      })
    ) {
      bump(input.skipped, "archive_metadata_invalid");
      return null;
    }
    if (
      input.pagination &&
      !input.pagination.metadata &&
      metadata.paginationIndex < metadata.paginationCount &&
      !metadata.manifestDigestComplete
    ) {
      // Later pages are trusted against the first immutable plan. Without real
      // digests, a same-size file mutation between pages would be invisible.
      bump(input.skipped, "archive_metadata_invalid");
      return null;
    }

    let manifestEntries = input.pagination?.manifestEntries;
    let protocolManifestEntries = input.pagination?.protocolManifestEntries;
    if (!manifestEntries) {
      let manifestBytes: Buffer | null;
      try {
        manifestBytes = await input.sandbox.readFile(metadata.manifestPath);
      } catch {
        bump(input.skipped, "manifest_unreadable");
        return null;
      }
      if (!manifestBytes || manifestBytes.byteLength !== metadata.manifestBytes) {
        bump(input.skipped, "manifest_unreadable");
        return null;
      }
      const manifestResult = input.parseManifest(manifestBytes, input.rootKind);
      if (!manifestResult.ok) {
        bump(input.skipped, manifestResult.reason);
        return null;
      }
      manifestEntries = manifestResult.entries;
      protocolManifestEntries = manifestResult.protocolEntries ?? manifestEntries;
      if (protocolManifestEntries.length !== metadata.manifestCount) {
        bump(input.skipped, "manifest_malformed");
        return null;
      }
    }
    protocolManifestEntries ??= manifestEntries;

    let archiveBytes: Buffer | null;
    try {
      archiveBytes = await input.sandbox.readFile(metadata.archivePath);
    } catch {
      bump(input.skipped, "archive_unreadable");
      return null;
    }
    if (!archiveBytes) {
      bump(input.skipped, "archive_unreadable");
      return null;
    }
    const archiveResult = input.parseArchive(archiveBytes, metadata, input.rootKind);
    if (!archiveResult.ok) {
      bump(input.skipped, archiveResult.reason);
      return null;
    }
    const parsed = archiveResult.archive;
    const protocolArchive = archiveResult.protocolArchive ?? parsed;

    const effectiveMetadata =
      input.pagination?.metadata === undefined
        ? metadata
        : {
            ...input.pagination.metadata,
            archivePath: metadata.archivePath,
            archiveBytes: metadata.archiveBytes,
            selectedCount: metadata.selectedCount,
            selectedBytes: metadata.selectedBytes,
            selectionComplete: metadata.selectionComplete,
            fileCountCap: metadata.fileCountCap,
            totalCap: metadata.totalCap,
            paginationOffset: metadata.paginationOffset,
            paginationNextOffset: metadata.paginationNextOffset,
            paginationIndex: metadata.paginationIndex,
          };
    const archiveManifestMatch = workspacePullArchiveMatchesManifest({
      manifestEntries: protocolManifestEntries,
      manifestComplete: effectiveMetadata.manifestComplete,
      manifestDigestComplete: effectiveMetadata.manifestDigestComplete,
      files: protocolArchive.files,
    });
    if (!archiveManifestMatch.ok) {
      bump(input.skipped, archiveManifestMatch.reason);
      return null;
    }

    if (input.pagination) {
      if (!input.pagination.plannedEntries) {
        const baselineByPath = new Map(input.baselineFiles.map((entry) => [entry.path, entry]));
        input.pagination.plannedEntries = protocolManifestEntries.filter((entry) => {
          if (entry.size > MAX_BRIDGE_FILE_BYTES) return false;
          if (metadata.baselineIdentity === null || !metadata.manifestDigestComplete) return true;
          const baseline = baselineByPath.get(entry.path);
          return !baseline || baseline.size !== entry.size || baseline.digest !== entry.digest;
        });
      }
      if (input.pagination.plannedEntries.length !== metadata.paginationCount) {
        bump(input.skipped, "archive_metadata_invalid");
        return null;
      }
      const expectedPage = selectWorkspacePullPage(
        input.pagination.plannedEntries,
        input.pagination.index,
        input.limits,
      );
      if (
        expectedPage.length !== protocolArchive.files.length ||
        expectedPage.some((entry, index) => entry.path !== protocolArchive.files[index]?.path)
      ) {
        bump(input.skipped, "archive_metadata_invalid");
        return null;
      }
      input.pagination.count = metadata.paginationCount;
      input.pagination.offset = metadata.paginationNextOffset;
      input.pagination.index = metadata.paginationIndex;
      input.pagination.manifestEntries = manifestEntries;
      input.pagination.protocolManifestEntries = protocolManifestEntries;
      input.pagination.directories ??= parsed.directories;
      input.pagination.metadata ??= metadata;
    }

    if (metadata.oversized > 0) input.skipped.oversized = (input.skipped.oversized ?? 0) + metadata.oversized;
    if (input.pagination) {
      // A page cap is an unresolved remainder, not cumulative user loss. Each
      // trustworthy page replaces the prior remainder so full convergence
      // clears it, while a failed later page leaves the last proven remainder.
      replacePaginationCap(input.skipped, "file_count_cap", input.pagination.fileCountCap, metadata.fileCountCap);
      replacePaginationCap(input.skipped, "total_cap", input.pagination.totalCap, metadata.totalCap);
      input.pagination.fileCountCap = metadata.fileCountCap;
      input.pagination.totalCap = metadata.totalCap;
    } else {
      if (metadata.fileCountCap > 0) {
        input.skipped.file_count_cap = (input.skipped.file_count_cap ?? 0) + metadata.fileCountCap;
      }
      if (metadata.totalCap > 0) input.skipped.total_cap = (input.skipped.total_cap ?? 0) + metadata.totalCap;
    }
    if (baselineWritten && metadata.hashAlgorithm === null) bump(input.skipped, "delta_hash_unavailable");
    return {
      files: parsed.files,
      protocolFilteredCount: protocolArchive.files.length - parsed.files.length,
      manifestEntries,
      manifestPaths: manifestEntries.map((entry) => entry.path),
      directories: input.pagination?.directories ?? parsed.directories,
      metadata: effectiveMetadata,
    };
  } finally {
    await removeSandboxFiles(input.sandbox, cleanupPaths, () => bump(input.skipped, "cleanup_failed"));
  }
}
