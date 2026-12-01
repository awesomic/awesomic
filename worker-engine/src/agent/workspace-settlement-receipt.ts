import { BRIDGE_PATH_TOO_LONG_SKIP_REASON } from "../sandbox/bridge-limits.ts";
import {
  createWorkspaceSettlementReceiptDecodeBudget,
  decodeWorkspaceSettlementReceiptV2,
  isWorkspaceSettlementReceiptPath,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES,
  serializeWorkspaceSettlementReceipt,
  WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION,
} from "./workspace-settlement-receipt-codec.ts";

export {
  isWorkspaceSettlementReceiptPath,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_COLLECTION_ENTRIES,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS,
  serializeWorkspaceSettlementReceipt,
  WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION,
} from "./workspace-settlement-receipt-codec.ts";

export const WORKSPACE_SETTLEMENT_RECEIPT_VERSION = 1 as const;

export const WORKSPACE_SETTLEMENT_STAGES = ["pulled", "project_files_settled", "complete", "failed"] as const;
export type WorkspaceSettlementStage = (typeof WORKSPACE_SETTLEMENT_STAGES)[number];

export const WORKSPACE_SETTLEMENT_PULL_STATUSES = [
  "pending",
  "not_required",
  "completed",
  "incomplete",
  "failed",
] as const;
export type WorkspaceSettlementPullStatus = (typeof WORKSPACE_SETTLEMENT_PULL_STATUSES)[number];

export const WORKSPACE_SETTLEMENT_STEP_STATUSES = ["pending", "completed", "failed"] as const;
export type WorkspaceSettlementStepStatus = (typeof WORKSPACE_SETTLEMENT_STEP_STATUSES)[number];

export const WORKSPACE_SETTLEMENT_PUBLICATION_STATUSES = ["pending", "completed", "failed", "withheld"] as const;
export type WorkspaceSettlementPublicationStatus = (typeof WORKSPACE_SETTLEMENT_PUBLICATION_STATUSES)[number];

export const WORKSPACE_SETTLEMENT_SYNC_MODES = ["successful", "failed"] as const;
export type WorkspaceSettlementSyncMode = (typeof WORKSPACE_SETTLEMENT_SYNC_MODES)[number];

export const WORKSPACE_SETTLEMENT_LOSS_CERTAINTIES = ["none", "known", "unknown"] as const;
export type WorkspaceSettlementLossCertainty = (typeof WORKSPACE_SETTLEMENT_LOSS_CERTAINTIES)[number];

/**
 * Pull/project-sync facts that describe a successful optimization, confirmed
 * operation, or an already-durable/non-project path rather than user work that
 * failed to settle. Keep this list closed and next to the canonical loss
 * computation so receipt producers cannot disagree.
 */
export const WORKSPACE_SETTLEMENT_NON_LOSS_SKIP_REASONS = [
  "unchanged",
  "provider_internal",
  "attachment_reserved",
  "deleted",
  "duplicate_content",
  "missing_project",
  "unowned_deletion_confirmation_required",
  "digest_match",
  "drive_match",
  // A host file whose path no sandbox root can hold never left the host, so the
  // pull's host walk counting it names a durable file, not unsaved work.
  BRIDGE_PATH_TOO_LONG_SKIP_REASON,
  "delta_hash_unavailable",
  "delete_empty_enumeration_confirmed",
  "cleanup_failed",
  "failed_turn_mutation_withheld",
] as const;
export type WorkspaceSettlementNonLossSkipReason = (typeof WORKSPACE_SETTLEMENT_NON_LOSS_SKIP_REASONS)[number];

const workspaceSettlementNonLossSkipReasons = new Set<string>(WORKSPACE_SETTLEMENT_NON_LOSS_SKIP_REASONS);

export interface WorkspaceSettlementSkip {
  reason: string;
  count: number;
  /**
   * `count` is exact unless this is false. A lower bound survives concurrent
   * partial snapshots without inventing a union cardinality.
   */
  countExact?: false;
  /**
   * Omitted means project paths. Operational counters stay durable but are
   * never projected as skipped project paths.
   */
  unit?: "operations";
  /** Exact project paths when known. A partial list keeps loss unknown. */
  paths: string[];
}

export interface WorkspaceSettlementPullTruncation {
  kind: "transient" | "structural";
  fileCountCap: number;
  totalCap: number;
  oversized: number;
  manifestEntryCap: number;
  manifestBytesCap: number;
  directoryCap: number;
  scanEntryCap?: number;
  readFailed?: number;
  transferFailed?: number;
  roundsAttempted?: number;
}

export interface WorkspaceSettlementPullReceipt {
  status: WorkspaceSettlementPullStatus;
  manifestComplete: boolean;
  truncation: WorkspaceSettlementPullTruncation | null;
  changedPaths: string[];
  deletedPaths: string[];
  skipped: WorkspaceSettlementSkip[];
}

export interface WorkspaceSettlementProjectFilesReceipt {
  status: WorkspaceSettlementStepStatus;
  /** Determines the success/failure projection semantics during provider-free recovery. */
  mode: WorkspaceSettlementSyncMode;
  /** Exact durable input for settlement-only project sync after worker loss. */
  manifest: WorkspaceSettlementProjectFile[];
  /** Every touched path confirmed durable, including byte-identical files. */
  syncedPaths: string[];
  /** Paths that created a new durable project-file version. */
  updatedPaths: string[];
  deletedPaths: string[];
  skipped: WorkspaceSettlementSkip[];
}

export interface WorkspaceSettlementProjectFile {
  path: string;
  deleted: boolean;
  kind: "file" | "directory";
}

export interface WorkspaceSettlementPublication {
  path: string;
  status:
    | "published"
    | "superseded"
    | "skipped_custom_domain"
    | "skipped_missing_site"
    | "skipped_non_html"
    | "skipped_missing_source";
  publishId?: string;
  /** Public address confirmed by the publication boundary. */
  url?: string;
}

export interface WorkspaceSettlementPublicationFailure {
  path: string;
  message: string;
  /**
   * Decode-only: receipts stored before publish failures were recorded as
   * `{ path, message }` may carry these project paths. No writer sets them; a
   * site's ambiguous or missing assets are public URL paths and stay in `message`.
   */
  missingAssets?: string[];
  ambiguousAssets?: string[];
}

export interface WorkspaceSettlementPublicationsReceipt {
  status: WorkspaceSettlementPublicationStatus;
  artifacts: WorkspaceSettlementPublication[];
  failures: WorkspaceSettlementPublicationFailure[];
}

export interface WorkspaceSettlementReceipt {
  version: typeof WORKSPACE_SETTLEMENT_RECEIPT_VERSION;
  stage: WorkspaceSettlementStage;
  pull: WorkspaceSettlementPullReceipt;
  projectFiles: WorkspaceSettlementProjectFilesReceipt;
  publications: WorkspaceSettlementPublicationsReceipt;
  loss: {
    certainty: WorkspaceSettlementLossCertainty;
    knownPaths: string[];
  };
}

export type WorkspaceSettlementReceiptInput = Pick<
  WorkspaceSettlementReceipt,
  "pull" | "projectFiles" | "publications"
>;

const workspaceSettlementStageRank: Record<WorkspaceSettlementStage, number> = {
  pulled: 1,
  project_files_settled: 2,
  failed: 3,
  complete: 4,
};

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function skipUnit(skip: WorkspaceSettlementSkip): "paths" | "operations" {
  // Omitted unit is the v1 path contract, including receipts that knew a
  // cardinality but could not name any paths. Operations are explicit only.
  return skip.unit === "operations" ? "operations" : "paths";
}

function normalizeSkips(skips: readonly WorkspaceSettlementSkip[]): WorkspaceSettlementSkip[] {
  const byIdentity = new Map<
    string,
    { reason: string; unit: "paths" | "operations"; count: number; countExact: boolean; paths: string[] }
  >();
  for (const skip of skips) {
    if (skip.count <= 0) continue;
    const unit = skipUnit(skip);
    const identity = `${unit}\0${skip.reason}`;
    const aggregate = byIdentity.get(identity) ?? {
      reason: skip.reason,
      unit,
      count: 0,
      countExact: true,
      paths: [],
    };
    aggregate.count += skip.count;
    aggregate.countExact &&= skip.countExact !== false;
    aggregate.paths.push(...skip.paths);
    byIdentity.set(identity, aggregate);
  }
  return [...byIdentity.values()]
    .map((aggregate) => {
      const paths = sortedUnique(aggregate.paths);
      return {
        reason: aggregate.reason,
        count: Math.max(aggregate.count, paths.length),
        ...(aggregate.countExact ? {} : { countExact: false as const }),
        ...(aggregate.unit === "operations" ? { unit: "operations" as const } : {}),
        paths,
      };
    })
    .sort((left, right) =>
      left.reason === right.reason
        ? String(left.unit ?? "paths").localeCompare(String(right.unit ?? "paths"))
        : left.reason.localeCompare(right.reason),
    );
}

function normalizeTruncation(
  truncation: WorkspaceSettlementPullTruncation | null,
): WorkspaceSettlementPullTruncation | null {
  if (!truncation) return null;
  return {
    kind: truncation.kind,
    fileCountCap: truncation.fileCountCap,
    totalCap: truncation.totalCap,
    oversized: truncation.oversized,
    manifestEntryCap: truncation.manifestEntryCap,
    manifestBytesCap: truncation.manifestBytesCap,
    directoryCap: truncation.directoryCap,
    ...(truncation.scanEntryCap === undefined ? {} : { scanEntryCap: truncation.scanEntryCap }),
    ...(truncation.readFailed === undefined ? {} : { readFailed: truncation.readFailed }),
    ...(truncation.transferFailed === undefined ? {} : { transferFailed: truncation.transferFailed }),
    ...(truncation.roundsAttempted === undefined ? {} : { roundsAttempted: truncation.roundsAttempted }),
  };
}

function normalizePublication(publication: WorkspaceSettlementPublication): WorkspaceSettlementPublication {
  return {
    path: publication.path,
    status: publication.status,
    ...(publication.status === "published"
      ? { publishId: publication.publishId, url: publication.url }
      : publication.status === "superseded"
        ? { publishId: publication.publishId }
        : {}),
  };
}

function normalizePublicationFailure(
  failure: WorkspaceSettlementPublicationFailure,
): WorkspaceSettlementPublicationFailure {
  return {
    path: failure.path,
    message: failure.message,
    ...(failure.missingAssets === undefined ? {} : { missingAssets: sortedUnique(failure.missingAssets) }),
    ...(failure.ambiguousAssets === undefined ? {} : { ambiguousAssets: sortedUnique(failure.ambiguousAssets) }),
  };
}

function normalizeProjectFileManifest(
  manifest: readonly WorkspaceSettlementProjectFile[],
): WorkspaceSettlementProjectFile[] {
  const byPath = new Map<string, WorkspaceSettlementProjectFile>();
  for (const file of manifest) {
    byPath.set(file.path, { path: file.path, deleted: file.deleted, kind: file.kind });
  }
  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * The deletions and folder changes a failed or stopped turn made that its
 * project-file save deliberately does not apply. They follow from the manifest
 * alone, so the receipt knows them before the save runs. A new folder that holds
 * a file the turn wrote is not withheld: saving that file creates its folders.
 */
export function failedTurnWithheldMutations(
  projectFiles: Pick<WorkspaceSettlementProjectFilesReceipt, "mode" | "manifest">,
): WorkspaceSettlementProjectFile[] {
  if (projectFiles.mode !== "failed") return [];
  // Every folder above a written file, built once: a manifest can hold many entries.
  const foldersOfWrittenFiles = new Set<string>();
  for (const file of projectFiles.manifest) {
    if (file.deleted || file.kind !== "file") continue;
    for (let slash = file.path.indexOf("/"); slash > 0; slash = file.path.indexOf("/", slash + 1)) {
      foldersOfWrittenFiles.add(file.path.slice(0, slash));
    }
  }
  return projectFiles.manifest.filter(
    (file) => file.deleted || (file.kind === "directory" && !foldersOfWrittenFiles.has(file.path)),
  );
}

function settlementStage(input: WorkspaceSettlementReceiptInput): WorkspaceSettlementStage {
  // `projectFiles.mode === "failed"` says the TURN did not succeed (an error, or
  // the user pressed Stop), not that its SAVE failed. A failed or stopped turn
  // whose writes all saved is a complete settlement; treating the mode itself as
  // a failed save made every stopped turn read "We couldn't confirm this turn
  // finished saving" after a reload. A deletion or folder change the failed mode
  // withholds is a change the user's project did not get, so it stays failed and
  // the notice names it.
  if (
    input.pull.status === "failed" ||
    input.projectFiles.status === "failed" ||
    failedTurnWithheldMutations(input.projectFiles).length > 0
  ) {
    return "failed";
  }
  if (input.projectFiles.status === "pending") return "pulled";
  if (input.publications.status === "pending") return "project_files_settled";
  return (input.pull.status === "completed" || input.pull.status === "not_required") && input.pull.manifestComplete
    ? "complete"
    : "failed";
}

function settlementLoss(input: WorkspaceSettlementReceiptInput): WorkspaceSettlementReceipt["loss"] {
  const skipped = [...input.pull.skipped, ...input.projectFiles.skipped].filter(
    (entry) => entry.count > 0 && !workspaceSettlementNonLossSkipReasons.has(entry.reason),
  );
  const knownPaths = sortedUnique(skipped.flatMap((entry) => (skipUnit(entry) === "paths" ? entry.paths : [])));
  const unknownSkippedPaths = skipped.some(
    (entry) => skipUnit(entry) === "operations" || entry.countExact === false || entry.paths.length !== entry.count,
  );
  if (
    !input.pull.manifestComplete ||
    input.pull.status === "failed" ||
    input.projectFiles.status !== "completed" ||
    unknownSkippedPaths
  ) {
    return { certainty: "unknown", knownPaths };
  }
  if (input.pull.status === "incomplete" || knownPaths.length > 0) {
    return { certainty: "known", knownPaths };
  }
  return { certainty: "none", knownPaths: [] };
}

/** Build the canonical JSONB value; every path list is deterministic and duplicate-free. */
export function buildWorkspaceSettlementReceipt(input: WorkspaceSettlementReceiptInput): WorkspaceSettlementReceipt {
  const normalized: WorkspaceSettlementReceiptInput = {
    pull: {
      status: input.pull.status,
      manifestComplete: input.pull.manifestComplete,
      truncation: normalizeTruncation(input.pull.truncation),
      changedPaths: sortedUnique(input.pull.changedPaths),
      deletedPaths: sortedUnique(input.pull.deletedPaths),
      skipped: normalizeSkips(input.pull.skipped),
    },
    projectFiles: {
      status: input.projectFiles.status,
      mode: input.projectFiles.mode,
      manifest: normalizeProjectFileManifest(input.projectFiles.manifest),
      syncedPaths: sortedUnique(input.projectFiles.syncedPaths),
      updatedPaths: sortedUnique(input.projectFiles.updatedPaths),
      deletedPaths: sortedUnique(input.projectFiles.deletedPaths),
      skipped: normalizeSkips(input.projectFiles.skipped),
    },
    publications: {
      status: input.publications.status,
      artifacts: input.publications.artifacts
        .map(normalizePublication)
        .sort((left, right) => left.path.localeCompare(right.path)),
      failures: input.publications.failures
        .map(normalizePublicationFailure)
        .sort((left, right) => left.path.localeCompare(right.path)),
    },
  };
  const loss = settlementLoss(normalized);
  const derivedStage = settlementStage(normalized);
  const receipt: WorkspaceSettlementReceipt = {
    version: WORKSPACE_SETTLEMENT_RECEIPT_VERSION,
    // Completion is a user-data claim, not merely a step-status summary. Any
    // known or unknown loss keeps the turn in an honest failed settlement even
    // if a malformed producer labelled every individual step completed.
    stage: derivedStage === "complete" && loss.certainty !== "none" ? "failed" : derivedStage,
    ...normalized,
    loss,
  };
  // New writers must always fit the single-table compact durable contract.
  // This validates both the structural path cardinality and encoded JSONB size
  // before any settlement code can treat the receipt as recovery authority.
  serializeWorkspaceSettlementReceipt(receipt);
  return receipt;
}

/**
 * True only for the one settlement shape whose sole defect is a fully
 * enumerated set of unsaved paths: every step succeeded, the manifest was
 * complete, and the receipt is `failed` purely because `buildWorkspaceSettlementReceipt`
 * refuses to call a lossy save `complete`.
 *
 * This answers a conversational question, never a durable one. The receipt
 * stage, the loss record, and the `settlement_failed` terminal state stay
 * exactly as they are; callers use this only to decide whether an *additional*
 * synthetic turn error would tell the user something the settlement notice has
 * not already told them precisely.
 *
 * Anything the receipt cannot enumerate -- unknown loss, a failed pull or
 * project sync, an incomplete manifest -- is a real failure and returns false.
 */
export function isKnownLossOnlySettlementFailure(receipt: WorkspaceSettlementReceipt): boolean {
  if (receipt.stage !== "failed" || receipt.loss.certainty !== "known") return false;
  // Re-derive the stage the receipt would have had without the loss override.
  // Reusing the one stage function keeps this from becoming a second, drifting
  // copy of the same rules.
  return settlementStage(receipt) === "complete";
}

/**
 * True for a settlement whose every step succeeded and whose only defect is
 * loss the receipt could not fully enumerate.
 *
 * `settlementLoss` returns `unknown` for two different situations, and only one
 * of them belongs here. A failed pull, an incomplete manifest, or a failed
 * project sync also produce `unknown`, but they make `settlementStage` return
 * `failed` on its own -- those keep their error. What remains is the narrow
 * case this admits: transfer and projection both completed and the manifest was
 * whole, yet at least one skip group was counted in operations or reported an
 * inexact count, so the receipt can say that something was not saved without
 * being able to name it.
 *
 * Like [[isKnownLossOnlySettlementFailure]], this answers a conversational
 * question and never a durable one. The stage stays `failed`, the loss stays
 * `unknown`, and the terminal state stays `settlement_failed`; the notice built
 * from this receipt reports the loss with its certainty, so the user is told
 * that files may be missing even though no list can be produced.
 */
export function isUnenumeratedLossOnlySettlementFailure(receipt: WorkspaceSettlementReceipt): boolean {
  if (receipt.stage !== "failed" || receipt.loss.certainty !== "unknown") return false;
  return settlementStage(receipt) === "complete";
}

/**
 * True when settlement saved everything it could prove it could save, and the
 * turn's remaining defect is loss alone -- named or merely counted.
 *
 * This is the single question the worker asks before deciding whether to add a
 * synthetic turn error on top of a durable reply.
 */
export function isLossOnlySettlementFailure(receipt: WorkspaceSettlementReceipt): boolean {
  return isKnownLossOnlySettlementFailure(receipt) || isUnenumeratedLossOnlySettlementFailure(receipt);
}

function mergeSkipProgress(
  current: readonly WorkspaceSettlementSkip[],
  incoming: readonly WorkspaceSettlementSkip[],
): WorkspaceSettlementSkip[] {
  const byIdentity = new Map<string, WorkspaceSettlementSkip>();
  for (const skip of [...current, ...incoming]) {
    const unit = skipUnit(skip);
    const identity = `${unit}\0${skip.reason}`;
    const previous = byIdentity.get(identity);
    const paths = sortedUnique([...(previous?.paths ?? []), ...skip.paths]);
    const hasConcurrentSnapshots = previous !== undefined;
    const exactPathUnion =
      unit === "paths" &&
      previous !== undefined &&
      previous.countExact !== false &&
      skip.countExact !== false &&
      previous.count === previous.paths.length &&
      skip.count === skip.paths.length;
    const countExact = previous === undefined ? skip.countExact !== false : exactPathUnion;
    byIdentity.set(identity, {
      reason: skip.reason,
      // Same-stage snapshots are cumulative lower bounds, not additive event
      // counters. Keep the largest proved bound and every exact path. Only two
      // complete path sets prove their union's exact cardinality; partial path
      // sets and operational snapshots retain an explicit lower-bound marker.
      count: exactPathUnion ? paths.length : Math.max(previous?.count ?? 0, skip.count, paths.length),
      ...(!countExact || (unit === "operations" && hasConcurrentSnapshots) ? { countExact: false as const } : {}),
      ...(unit === "operations" ? { unit: "operations" as const } : {}),
      paths,
    });
  }
  return [...byIdentity.values()];
}

function mergeProjectFileProgress(
  current: readonly WorkspaceSettlementProjectFile[],
  incoming: readonly WorkspaceSettlementProjectFile[],
): WorkspaceSettlementProjectFile[] {
  const byPath = new Map(current.map((file) => [file.path, file]));
  for (const file of incoming) byPath.set(file.path, file);
  return [...byPath.values()];
}

function mergePublicationProgress(
  current: readonly WorkspaceSettlementPublication[],
  incoming: readonly WorkspaceSettlementPublication[],
): WorkspaceSettlementPublication[] {
  const byPath = new Map(current.map((publication) => [publication.path, publication]));
  for (const publication of incoming) {
    const previous = byPath.get(publication.path);
    // `superseded` only says that this publish attempt lost a race. It cannot
    // retract an already-proven public URL for the same path.
    if (previous?.status === "published" && publication.status === "superseded") continue;
    byPath.set(publication.path, publication);
  }
  return [...byPath.values()];
}

function mergePublicationFailureProgress(
  current: readonly WorkspaceSettlementPublicationFailure[],
  incoming: readonly WorkspaceSettlementPublicationFailure[],
): WorkspaceSettlementPublicationFailure[] {
  const byIdentity = new Map(current.map((failure) => [`${failure.path}\0${failure.message}`, failure]));
  for (const failure of incoming) byIdentity.set(`${failure.path}\0${failure.message}`, failure);
  return [...byIdentity.values()];
}

/**
 * Merge two concurrently observed coherent snapshots without losing facts.
 * `failed` may deliberately restart from an earlier recovery boundary, while
 * `complete` is terminal and immutable.
 */
export function mergeWorkspaceSettlementReceiptProgress(
  current: WorkspaceSettlementReceipt,
  incoming: WorkspaceSettlementReceipt,
): WorkspaceSettlementReceipt {
  // A complete workspace can still carry a failed publication. Let a later
  // publication result repair that delivery fact without reopening user-data settlement.
  if (current.stage === "complete" && current.publications.status !== "failed") return current;
  const currentHasFinalProjectSettlement =
    current.projectFiles.status === "completed" && current.publications.status !== "pending";
  const incomingHasFinalProjectSettlement =
    incoming.projectFiles.status === "completed" && incoming.publications.status !== "pending";
  // Failed-mode recovery is intentionally terminal as `failed`, even after it
  // saved every safe write. Stage rank alone therefore cannot distinguish its
  // final receipt from an earlier failed pull. Never let an early redelivery
  // snapshot erase the final project/publication truth.
  if (currentHasFinalProjectSettlement && !incomingHasFinalProjectSettlement) return current;
  if (current.projectFiles.mode !== incoming.projectFiles.mode) {
    throw new Error("Workspace settlement sync mode cannot change");
  }
  if (
    current.stage !== "failed" &&
    workspaceSettlementStageRank[current.stage] > workspaceSettlementStageRank[incoming.stage]
  ) {
    return current;
  }
  const repairingFailedAttempt = current.stage === "failed" && incoming.stage !== "failed";
  const repairingPull = current.pull.status === "failed" && incoming.pull.status !== "failed";
  const repairingProjectFiles = current.projectFiles.status === "failed" && incoming.projectFiles.status !== "failed";
  const repairingPublications = current.publications.status === "failed" && incoming.publications.status !== "failed";
  return buildWorkspaceSettlementReceipt({
    pull: {
      ...incoming.pull,
      changedPaths: [...current.pull.changedPaths, ...incoming.pull.changedPaths],
      deletedPaths: [...current.pull.deletedPaths, ...incoming.pull.deletedPaths],
      // A successful retry supersedes attempt-local failure skips. Retaining
      // `pull_failed` here would turn exact successful recovery back into
      // unknown loss even though the later attempt proved the full manifest.
      skipped:
        repairingFailedAttempt || repairingPull
          ? incoming.pull.skipped
          : mergeSkipProgress(current.pull.skipped, incoming.pull.skipped),
    },
    projectFiles: {
      ...incoming.projectFiles,
      manifest: mergeProjectFileProgress(current.projectFiles.manifest, incoming.projectFiles.manifest),
      syncedPaths: [...current.projectFiles.syncedPaths, ...incoming.projectFiles.syncedPaths],
      updatedPaths: [...current.projectFiles.updatedPaths, ...incoming.projectFiles.updatedPaths],
      deletedPaths: [...current.projectFiles.deletedPaths, ...incoming.projectFiles.deletedPaths],
      skipped:
        repairingFailedAttempt || repairingProjectFiles
          ? incoming.projectFiles.skipped
          : mergeSkipProgress(current.projectFiles.skipped, incoming.projectFiles.skipped),
    },
    publications: {
      ...incoming.publications,
      artifacts: mergePublicationProgress(current.publications.artifacts, incoming.publications.artifacts),
      failures:
        incoming.stage === "complete" || repairingPublications
          ? incoming.publications.failures
          : mergePublicationFailureProgress(current.publications.failures, incoming.publications.failures),
    },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEnum<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function isPathArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isWorkspaceSettlementReceiptPath);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSkip(value: unknown): value is WorkspaceSettlementSkip {
  return (
    isObject(value) &&
    typeof value.reason === "string" &&
    value.reason.length > 0 &&
    isNonNegativeInteger(value.count) &&
    (value.countExact === undefined || value.countExact === false) &&
    (value.unit === undefined || value.unit === "operations") &&
    isPathArray(value.paths) &&
    value.paths.length <= value.count &&
    (value.unit !== "operations" || value.paths.length === 0)
  );
}

function isSkips(value: unknown): value is WorkspaceSettlementSkip[] {
  return Array.isArray(value) && value.every(isSkip);
}

function isTruncation(value: unknown): value is WorkspaceSettlementPullTruncation | null {
  if (value === null) return true;
  if (!isObject(value) || !isEnum(value.kind, ["transient", "structural"] as const)) return false;
  const required = [
    "fileCountCap",
    "totalCap",
    "oversized",
    "manifestEntryCap",
    "manifestBytesCap",
    "directoryCap",
  ] as const;
  // A receipt stored before folder depth stopped being a cap may still carry
  // `directoryDepthCap`; an unlisted key is ignored here and dropped on rebuild.
  const optional = ["scanEntryCap", "readFailed", "transferFailed", "roundsAttempted"] as const;
  return (
    required.every((key) => isNonNegativeInteger(value[key])) &&
    optional.every((key) => value[key] === undefined || isNonNegativeInteger(value[key]))
  );
}

function isPull(value: unknown): value is WorkspaceSettlementPullReceipt {
  return (
    isObject(value) &&
    isEnum(value.status, WORKSPACE_SETTLEMENT_PULL_STATUSES) &&
    typeof value.manifestComplete === "boolean" &&
    isTruncation(value.truncation) &&
    isPathArray(value.changedPaths) &&
    isPathArray(value.deletedPaths) &&
    isSkips(value.skipped)
  );
}

function isProjectFiles(value: unknown): value is WorkspaceSettlementProjectFilesReceipt {
  return (
    isObject(value) &&
    isEnum(value.status, WORKSPACE_SETTLEMENT_STEP_STATUSES) &&
    isEnum(value.mode, WORKSPACE_SETTLEMENT_SYNC_MODES) &&
    Array.isArray(value.manifest) &&
    value.manifest.every(
      (file) =>
        isObject(file) &&
        isWorkspaceSettlementReceiptPath(file.path) &&
        typeof file.deleted === "boolean" &&
        isEnum(file.kind, ["file", "directory"] as const),
    ) &&
    isPathArray(value.syncedPaths) &&
    isPathArray(value.updatedPaths) &&
    isPathArray(value.deletedPaths) &&
    isSkips(value.skipped)
  );
}

function isPublication(value: unknown): value is WorkspaceSettlementPublication {
  if (!isObject(value) || !isWorkspaceSettlementReceiptPath(value.path)) return false;
  if (
    !isEnum(value.status, [
      "published",
      "superseded",
      "skipped_custom_domain",
      "skipped_missing_site",
      "skipped_non_html",
      "skipped_missing_source",
    ] as const)
  )
    return false;
  if (value.publishId !== undefined && (typeof value.publishId !== "string" || value.publishId.length === 0))
    return false;
  if (value.url !== undefined) {
    if (typeof value.url !== "string") return false;
    try {
      if (new URL(value.url).protocol !== "https:") return false;
    } catch {
      return false;
    }
  }
  if (value.status === "published" && (typeof value.publishId !== "string" || typeof value.url !== "string"))
    return false;
  if (value.status === "superseded" && (typeof value.publishId !== "string" || value.url !== undefined)) return false;
  if (
    value.status !== "published" &&
    value.status !== "superseded" &&
    (value.publishId !== undefined || value.url !== undefined)
  )
    return false;
  return true;
}

function isPublicationFailure(value: unknown): value is WorkspaceSettlementPublicationFailure {
  return (
    isObject(value) &&
    isWorkspaceSettlementReceiptPath(value.path) &&
    typeof value.message === "string" &&
    (value.missingAssets === undefined || isPathArray(value.missingAssets)) &&
    (value.ambiguousAssets === undefined || isPathArray(value.ambiguousAssets))
  );
}

function isPublications(value: unknown): value is WorkspaceSettlementPublicationsReceipt {
  return (
    isObject(value) &&
    isEnum(value.status, WORKSPACE_SETTLEMENT_PUBLICATION_STATUSES) &&
    Array.isArray(value.artifacts) &&
    value.artifacts.every(isPublication) &&
    Array.isArray(value.failures) &&
    value.failures.every(isPublicationFailure)
  );
}

function isLoss(value: unknown): value is WorkspaceSettlementReceipt["loss"] {
  return (
    isObject(value) &&
    isEnum(value.certainty, WORKSPACE_SETTLEMENT_LOSS_CERTAINTIES) &&
    isPathArray(value.knownPaths) &&
    (value.certainty !== "none" || value.knownPaths.length === 0)
  );
}

/** PostgreSQL JSONB drivers may return either a decoded object or a JSON string. */
export function parseWorkspaceSettlementReceipt(value: unknown): WorkspaceSettlementReceipt | null {
  let parsed = value;
  let knownJsonUtf8Bytes: number | undefined;
  if (typeof parsed === "string") {
    knownJsonUtf8Bytes = Buffer.byteLength(parsed);
    // Reject before JSON.parse so a stored/malformed oversized string cannot
    // force a second full receipt allocation merely to discover the bound.
    if (knownJsonUtf8Bytes > MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES) return null;
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (!isObject(parsed)) return null;
  const decodeBudget = createWorkspaceSettlementReceiptDecodeBudget(parsed, knownJsonUtf8Bytes);
  if (!decodeBudget) return null;
  // Storage has one admitted version. Semantic v1 exists only after this
  // compact value is decoded; it is never accepted directly from persistence.
  if (parsed.version !== WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION) return null;
  parsed = decodeWorkspaceSettlementReceiptV2(parsed, decodeBudget);
  if (!isObject(parsed)) return null;
  if (parsed.version !== WORKSPACE_SETTLEMENT_RECEIPT_VERSION) return null;
  if (!isEnum(parsed.stage, WORKSPACE_SETTLEMENT_STAGES)) return null;
  if (!isPull(parsed.pull) || !isProjectFiles(parsed.projectFiles) || !isPublications(parsed.publications)) return null;
  if (parsed.publications.status === "completed" && parsed.publications.failures.length > 0) return null;
  if (!isLoss(parsed.loss)) return null;
  const canonical = buildWorkspaceSettlementReceipt({
    pull: parsed.pull,
    projectFiles: parsed.projectFiles,
    publications: parsed.publications,
  });
  // Receipts written before a stopped/failed turn could settle complete stored
  // `failed` for every failed-mode receipt, pending or settled. Keep their durable stage.
  const legacyFailedModeStage =
    parsed.stage === "failed" && canonical.stage !== "failed" && parsed.projectFiles.mode === "failed";
  if (parsed.stage !== canonical.stage && !legacyFailedModeStage) return null;
  if (parsed.loss.certainty !== canonical.loss.certainty) return null;
  if (JSON.stringify(sortedUnique(parsed.loss.knownPaths)) !== JSON.stringify(canonical.loss.knownPaths)) return null;
  return legacyFailedModeStage ? { ...canonical, stage: "failed" } : canonical;
}

/**
 * Path-free settlement facts for one log line.
 *
 * Every value is a primitive: Sentry Logs stores flat attributes, so a nested
 * object would arrive unqueryable. Paths are user data and never appear here —
 * only the reasons and counts the receipt already keeps as protocol facts.
 */
export interface WorkspaceSettlementLogDetail {
  settlement_stage: WorkspaceSettlementStage | null;
  settlement_loss: WorkspaceSettlementLossCertainty | null;
  settlement_pull: WorkspaceSettlementPullStatus | null;
  settlement_project_files: WorkspaceSettlementStepStatus | null;
  settlement_publications: WorkspaceSettlementPublicationStatus | null;
  settlement_manifest_complete: boolean | null;
  /**
   * The largest loss-bearing **project-path** reason, so file loss can be
   * grouped by cause. Null when nothing was lost, and null for a settlement
   * whose only defect is operational -- see `settlement_operation_reason`.
   */
  settlement_skip_reason: string | null;
  /**
   * The largest loss-bearing **operational** reason.
   *
   * Five of the operational reasons are caps or enumeration failures
   * (`total_cap`, `file_count_cap`, `entry_count_cap`, `directory_count_cap`,
   * `enumerate_failed`) that by construction carry no
   * paths, so a settlement can fail on operations alone. Without its own field
   * that whole family would log a failed stage with no reason at all.
   */
  settlement_operation_reason: string | null;
  /**
   * Every project-path skip as `reason=count`, sorted by reason.
   *
   * Operations never appear here. The receipt keys skip identity as
   * `${unit}\0${reason}`, so the same reason can arrive as both a project-path
   * skip and an operational counter; merging them would produce one number
   * spanning two different units of measurement.
   */
  settlement_skips: string | null;
  /**
   * How many **project paths** the loss-bearing reasons account for.
   *
   * Only `unit: "paths"` entries are counted. An operational counter is never
   * a claim about a user's files, and `settlementLoss` already forces
   * `certainty: "unknown"` on any receipt carrying one; folding operations in
   * here made five protocol retries indistinguishable from five lost files on
   * a Sentry aggregate.
   */
  settlement_skipped_count: number;
  /**
   * How many operations the same loss-bearing filter accounts for, kept
   * separate so the fact survives without becoming a path claim.
   */
  settlement_operations_skipped: number;
  /** Every operational skip as `reason=count`, sorted by reason. */
  settlement_operations: string | null;
  /**
   * Whether the counts above are exact or a floor.
   *
   * `lower_bound` when any contributing skip carries `countExact: false` —
   * concurrent partial snapshots prove a minimum, never a total. One flag
   * covers the whole line because Sentry attributes are flat, so it is weaker
   * than the per-entry `count_certainty` a structured consumer reports: a
   * single inexact reason marks the line, and which reason it was is not
   * recoverable from the attribute alone.
   */
  settlement_count_certainty: "exact" | "lower_bound" | null;
}

/**
 * The reason accounting for the most entries, ties broken alphabetically.
 *
 * Pull and project-file settlement count the same reason in separate entries,
 * so the dominant reason has to be chosen from their combined totals. Picking
 * from the raw entries let a reason split across both steps lose to a smaller
 * single one, while the histogram reported its larger sum — the log line then
 * blamed one reason and totalled another. Both units share this function so
 * they can never drift into two different tie-breaks.
 */
function dominantSkipReason(entries: readonly WorkspaceSettlementSkip[]): string | null {
  const byReason = new Map<string, number>();
  for (const entry of entries) byReason.set(entry.reason, (byReason.get(entry.reason) ?? 0) + entry.count);
  return (
    [...byReason.entries()].sort(
      ([leftReason, leftCount], [rightReason, rightCount]) =>
        rightCount - leftCount || leftReason.localeCompare(rightReason),
    )[0]?.[0] ?? null
  );
}

/**
 * Flattens a settlement receipt into the facts a failed turn has to name.
 *
 * `stage !== "complete"` is the whole reason a turn reports "Workspace
 * settlement did not complete", and that sentence was the only thing reaching
 * the log: which step stopped, and which skip reason cost the user a file, were
 * computed and then dropped. `settlementStage` reads exactly `pull`,
 * `projectFiles` and `publications`, so naming those three plus loss certainty
 * makes the stage reproducible from the log line alone.
 *
 * A null receipt is its own fact — the turn never built one — and is reported
 * as null fields rather than omitted, so the Sentry column always exists.
 */
export function describeWorkspaceSettlementForLog(
  receipt: WorkspaceSettlementReceipt | null,
): WorkspaceSettlementLogDetail {
  if (!receipt) {
    return {
      settlement_stage: null,
      settlement_loss: null,
      settlement_pull: null,
      settlement_project_files: null,
      settlement_publications: null,
      settlement_manifest_complete: null,
      settlement_skip_reason: null,
      settlement_operation_reason: null,
      settlement_skips: null,
      settlement_skipped_count: 0,
      settlement_operations_skipped: 0,
      settlement_operations: null,
      settlement_count_certainty: null,
    };
  }
  const skips = [...receipt.pull.skipped, ...receipt.projectFiles.skipped].filter((entry) => entry.count > 0);
  // `unit` is part of the receipt's skip identity, not decoration: the same
  // reason can arrive as a project-path skip and as an operational counter, and
  // only the former is a claim about the user's files. Splitting here keeps the
  // log line from doing what `settlementLoss` and `publicSkipEntry` both refuse
  // to do -- report an operation as a missing file.
  const pathSkips = skips.filter((entry) => skipUnit(entry) === "paths");
  const operationSkips = skips.filter((entry) => skipUnit(entry) === "operations");
  // The same closed predicate the loss computation uses, so the reason a log
  // line blames can never disagree with the certainty it reports.
  const lossBearing = pathSkips.filter((entry) => !workspaceSettlementNonLossSkipReasons.has(entry.reason));
  const lossBearingOperations = operationSkips.filter(
    (entry) => !workspaceSettlementNonLossSkipReasons.has(entry.reason),
  );
  const dominant = dominantSkipReason(lossBearing);
  const dominantOperation = dominantSkipReason(lossBearingOperations);
  const merged = new Map<string, number>();
  for (const entry of pathSkips) merged.set(entry.reason, (merged.get(entry.reason) ?? 0) + entry.count);
  const mergedOperations = new Map<string, number>();
  for (const entry of operationSkips)
    mergedOperations.set(entry.reason, (mergedOperations.get(entry.reason) ?? 0) + entry.count);
  return {
    settlement_stage: receipt.stage,
    settlement_loss: receipt.loss.certainty,
    settlement_pull: receipt.pull.status,
    settlement_project_files: receipt.projectFiles.status,
    settlement_publications: receipt.publications.status,
    settlement_manifest_complete: receipt.pull.manifestComplete,
    settlement_skip_reason: dominant,
    settlement_operation_reason: dominantOperation,
    settlement_skips:
      merged.size === 0
        ? null
        : [...merged.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([reason, count]) => `${reason}=${count}`)
            .join(","),
    settlement_skipped_count: lossBearing.reduce((total, entry) => total + entry.count, 0),
    settlement_operations_skipped: lossBearingOperations.reduce((total, entry) => total + entry.count, 0),
    settlement_operations:
      mergedOperations.size === 0
        ? null
        : [...mergedOperations.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([reason, count]) => `${reason}=${count}`)
            .join(","),
    // Every reported count is a floor as soon as one contributing entry is,
    // including the non-loss reasons that reach settlement_skips and the
    // operational counters, since one flag covers the whole flat line.
    settlement_count_certainty:
      skips.length === 0 ? "exact" : skips.some((entry) => entry.countExact === false) ? "lower_bound" : "exact",
  };
}
