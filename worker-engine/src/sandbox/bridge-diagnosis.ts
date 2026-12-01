/**
 * Closed diagnosis taxonomy for workspace-bridge context failures.
 *
 * NOTE ON NAMING — not the same concern as `queue/workspace-restore-diagnosis.ts`,
 * which explains persistent-restore CAP crossings to the designer. This one
 * explains chat-context push/pull failures to the operator. Do not merge the two.
 *
 * A turn can finish provider work, persist its assistant reply, and only then
 * fail while moving project state or private chat context between the host and
 * the sandbox. The generic typed error tells an operator only that the transfer
 * was incomplete, so the real cause has to be reconstructed from worker logs —
 * and those are lost on restart.
 *
 * This module owns the error and the *bounded* classification that travels with
 * it. Every field is either a member of a closed enum, a non-negative safe
 * integer, or an opaque generated id. There is deliberately no free-text field:
 * raw paths, file contents, exception text, credentials, and provider-private
 * state have no representation here and therefore cannot leak through it.
 */

import { randomBytes } from "node:crypto";
import {
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_FILES,
  MAX_BRIDGE_TOTAL_BYTES,
  PULL_ENUMERATION_TIMEOUT_MS,
  PUSH_ENUMERATION_TIMEOUT_MS,
} from "./bridge-limits.ts";
import type { WorkspaceBridgeFailedPath } from "./file-bridge.ts";

/**
 * Bumped when a phase/reason member changes meaning. A stored record is only
 * interpretable together with the taxonomy that produced it.
 */
export const WORKSPACE_BRIDGE_DIAGNOSIS_VERSION = 1;

export const WORKSPACE_BRIDGE_DIRECTIONS = ["push", "pull"] as const;
export type WorkspaceBridgeDirection = (typeof WORKSPACE_BRIDGE_DIRECTIONS)[number];

/** Where in the bridge the transfer stopped. */
export const WORKSPACE_BRIDGE_PHASES = [
  /** Reading the host-side context tree before it is transferred. */
  "host_context_enumeration",
  /** Writing enumerated context files into the sandbox. */
  "sandbox_context_write",
  /** Producing and reading the sandbox-side context archive. */
  "sandbox_context_archive",
  /** Applying pulled context back onto the host tree. */
  "host_context_apply",
  /**
   * Reaching the runtime that holds the turn's work, before any transfer.
   *
   * Recovery does not resume the turn's own microVM by identity — it asks for
   * the task's persistent sandbox BY NAME, and a name whose runtime expired,
   * lost its snapshot, or failed provenance is answered with a REPLACEMENT built
   * from the base image. A pull from a replacement transfers a clean tree and
   * succeeds, so this phase exists to say the transfer never had anything to
   * carry.
   */
  "sandbox_runtime_reached",
  /** The phase could not be determined at the failure site. */
  "unclassified",
] as const;
export type WorkspaceBridgePhase = (typeof WORKSPACE_BRIDGE_PHASES)[number];

/**
 * Why that phase stopped. These are the classes the evidence-gated bridge
 * successor has to tell apart: capacity, transient transfer, and invariant
 * violation each need a different remedy, so they never share a member.
 */
export const WORKSPACE_BRIDGE_FAILURE_REASONS = [
  /** Host enumeration did not observe the whole tree (limit, depth, or timeout). */
  "host_enumeration_incomplete",
  /** Host enumeration observed the tree but could not read specific entries. */
  "host_path_unreadable",
  /** The sandbox rejected or lost writes for enumerated context files. */
  "sandbox_write_failed",
  /** The sandbox archive covered only part of the requested selection. */
  "sandbox_selection_incomplete",
  /** Applying pulled context onto the host failed; the host was rolled back. */
  "host_apply_failed",
  /** Applying pulled context failed AND the host rollback also failed. */
  "host_apply_rollback_failed",
  /**
   * The runtime that answered is a replacement, so the turn's work is not in it.
   *
   * Its own class rather than a transfer failure: nothing was lost in transit,
   * and no retry, limit change, or streaming rewrite reaches it. The remedy is
   * runtime lifetime and snapshot retention, which is a different decision from
   * every other member here.
   */
  "sandbox_runtime_replaced",
  /**
   * The runtime's project tree held no files at all, although this turn's own
   * durable manifest says it wrote some, so the turn's work is not in it.
   *
   * The same loss as `sandbox_runtime_replaced`, learned differently: that
   * member is the runtime's own replacement signal, which only a runtime built
   * from a tagged base snapshot can raise. This one is read from what the
   * runtime actually holds, so it also covers the runtimes that cannot raise
   * that signal. Kept apart because support follows it to a different place:
   * why the replacement went unannounced, not how long runtimes are kept.
   */
  "sandbox_workspace_empty",
  /** The reason could not be determined at the failure site. */
  "unclassified",
] as const;
export type WorkspaceBridgeFailureReason = (typeof WORKSPACE_BRIDGE_FAILURE_REASONS)[number];

/**
 * Safety actions the system takes *after* a primary cause already exists. They
 * are recorded as secondary so a later refusal can never displace the first
 * cause of the turn.
 */
export const WORKSPACE_BRIDGE_SECONDARY_ACTIONS = ["provider_replay_refused"] as const;
export type WorkspaceBridgeSecondaryAction = (typeof WORKSPACE_BRIDGE_SECONDARY_ACTIONS)[number];

/** Upper bound for every persisted counter, above the enforced 1 GiB bridge page. */
export const WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT = 4 * 1024 * 1024 * 1024;

/** Upper bound for the secondary-action counter across redeliveries. */
export const WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT = 1000;

export interface WorkspaceBridgeDiagnosisCounts {
  /** Context entries the failing phase had selected when it stopped. */
  selectedFiles: number | null;
  /** Bytes those entries accounted for. */
  selectedBytes: number | null;
  /** Entries the failing phase could not carry. */
  failedPaths: number | null;
}

export interface WorkspaceBridgeDiagnosisLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
  enumerationTimeoutMs: number;
}

export interface WorkspaceBridgeDiagnosis {
  version: number;
  direction: WorkspaceBridgeDirection;
  phase: WorkspaceBridgePhase;
  reason: WorkspaceBridgeFailureReason;
  counts: WorkspaceBridgeDiagnosisCounts;
  limits: WorkspaceBridgeDiagnosisLimits;
  /** Opaque, quotable in support without revealing anything about the workspace. */
  supportId: string;
}

export interface WorkspaceBridgeDiagnosisInput {
  direction: WorkspaceBridgeDirection;
  phase: WorkspaceBridgePhase;
  reason: WorkspaceBridgeFailureReason;
  limits: WorkspaceBridgeDiagnosisLimits;
  selectedFiles?: number | null;
  selectedBytes?: number | null;
  failedPaths?: number | null;
}

function boundedCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  if (floored < 0) return 0;
  return Math.min(floored, WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT);
}

function boundedLimit(value: number): number {
  const bounded = boundedCount(value);
  return bounded ?? 0;
}

function closedMember<T extends string>(members: readonly T[], value: unknown, fallback: T): T {
  return members.includes(value as T) ? (value as T) : fallback;
}

/** Opaque support id. Random, never derived from workspace identity or content. */
export function newBridgeDiagnosisSupportId(): string {
  return randomBytes(8).toString("hex");
}

/**
 * Build the bounded record. This never throws: it runs on a failure path, and a
 * malformed classification must degrade to `unclassified` rather than replace
 * the original bridge failure with a diagnosis crash.
 */
export function buildWorkspaceBridgeDiagnosis(input: WorkspaceBridgeDiagnosisInput): WorkspaceBridgeDiagnosis {
  return {
    version: WORKSPACE_BRIDGE_DIAGNOSIS_VERSION,
    direction: closedMember(WORKSPACE_BRIDGE_DIRECTIONS, input.direction, "pull"),
    phase: closedMember(WORKSPACE_BRIDGE_PHASES, input.phase, "unclassified"),
    reason: closedMember(WORKSPACE_BRIDGE_FAILURE_REASONS, input.reason, "unclassified"),
    counts: {
      selectedFiles: boundedCount(input.selectedFiles),
      selectedBytes: boundedCount(input.selectedBytes),
      failedPaths: boundedCount(input.failedPaths),
    },
    limits: {
      maxFiles: boundedLimit(input.limits.maxFiles),
      maxBytes: boundedLimit(input.limits.maxBytes),
      maxFileBytes: boundedLimit(input.limits.maxFileBytes),
      enumerationTimeoutMs: boundedLimit(input.limits.enumerationTimeoutMs),
    },
    supportId: newBridgeDiagnosisSupportId(),
  };
}

export const WORKSPACE_BRIDGE_CONTEXT_INCOMPLETE_CODE = "workspace_bridge_context_incomplete";

/**
 * The generic typed error, now carrying its classification. The message stays
 * generic on purpose — it reaches logs and provider-facing surfaces, and the
 * bounded detail belongs in the durable record, not in a string.
 */
export class WorkspaceBridgeContextIncompleteError extends Error {
  readonly code = WORKSPACE_BRIDGE_CONTEXT_INCOMPLETE_CODE;
  readonly diagnosis: WorkspaceBridgeDiagnosis;

  constructor(
    readonly direction: WorkspaceBridgeDirection,
    classification?: Omit<WorkspaceBridgeDiagnosisInput, "direction">,
  ) {
    super(`active chat context ${direction} is incomplete`);
    this.name = "WorkspaceBridgeContextIncompleteError";
    this.diagnosis = buildWorkspaceBridgeDiagnosis({
      direction,
      phase: classification?.phase ?? "unclassified",
      reason: classification?.reason ?? "unclassified",
      limits: classification?.limits ?? {
        maxFiles: 0,
        maxBytes: 0,
        maxFileBytes: 0,
        enumerationTimeoutMs: 0,
      },
      selectedFiles: classification?.selectedFiles ?? null,
      selectedBytes: classification?.selectedBytes ?? null,
      failedPaths: classification?.failedPaths ?? null,
    });
  }
}

/** Read the classification off an unknown rejection without narrowing at every call site. */
export function workspaceBridgeDiagnosisOf(error: unknown): WorkspaceBridgeDiagnosis | null {
  return error instanceof WorkspaceBridgeContextIncompleteError ? error.diagnosis : null;
}

/**
 * The caps every classification is measured against, so a stored diagnosis
 * always states the limits that were in force when the transfer stopped. Read
 * from `bridge-limits.ts` rather than restated here, so a cap can never drift
 * between the value the bridge enforced and the value a diagnosis reports. The
 * enumeration window differs per direction, so the caller states which one it
 * was rather than letting a push diagnosis report the pull ceiling.
 */
export function bridgeLimits(direction: WorkspaceBridgeDirection): WorkspaceBridgeDiagnosisLimits {
  return {
    maxFiles: MAX_BRIDGE_FILES,
    maxBytes: MAX_BRIDGE_TOTAL_BYTES,
    maxFileBytes: MAX_BRIDGE_FILE_BYTES,
    enumerationTimeoutMs: direction === "pull" ? PULL_ENUMERATION_TIMEOUT_MS : PUSH_ENUMERATION_TIMEOUT_MS,
  };
}

/**
 * How many failed paths belong to the chat-context root. Only context failures
 * make a transfer incomplete, so a project-root failure must never inflate the
 * count a diagnosis records.
 */
export function countContextFailures(failedPaths: readonly WorkspaceBridgeFailedPath[]): number {
  return failedPaths.filter((failedPath) => failedPath.root === "chat_context").length;
}

/**
 * The classification decisions themselves. They live here rather than at the
 * bridge's throw sites so the taxonomy has exactly one owner, and so a bridge
 * failure site stays a single statement.
 */

interface BridgeRootSelection {
  files: readonly unknown[];
  selectionComplete: boolean;
  failedPaths: readonly unknown[];
}

interface BridgeArchiveMetadata {
  selectedCount: number;
  selectedBytes: number;
}

/**
 * Host enumeration stopped. A partial walk (entry cap, depth cap, timeout) and
 * individually unreadable entries are different classes with different
 * remedies, so they never share a reason.
 */
export function hostContextEnumerationFailure(
  direction: WorkspaceBridgeDirection,
  selection: BridgeRootSelection,
  limits: WorkspaceBridgeDiagnosisLimits,
): WorkspaceBridgeContextIncompleteError {
  return new WorkspaceBridgeContextIncompleteError(direction, {
    phase: "host_context_enumeration",
    reason: selection.selectionComplete ? "host_path_unreadable" : "host_enumeration_incomplete",
    limits,
    selectedFiles: selection.files.length,
    failedPaths: selection.failedPaths.length,
  });
}

/** Enumerated context was read on the host but did not land in the sandbox. */
export function sandboxContextWriteFailure(
  direction: WorkspaceBridgeDirection,
  budget: { count: number; bytes: number } | null,
  failedPaths: number,
  limits: WorkspaceBridgeDiagnosisLimits,
): WorkspaceBridgeContextIncompleteError {
  return new WorkspaceBridgeContextIncompleteError(direction, {
    phase: "sandbox_context_write",
    reason: "sandbox_write_failed",
    limits,
    selectedFiles: budget?.count ?? null,
    selectedBytes: budget?.bytes ?? null,
    failedPaths,
  });
}

/** The sandbox archive covered only part of the requested context selection. */
export function sandboxContextArchiveFailure(
  direction: WorkspaceBridgeDirection,
  metadata: BridgeArchiveMetadata | null,
  limits: WorkspaceBridgeDiagnosisLimits,
): WorkspaceBridgeContextIncompleteError {
  return new WorkspaceBridgeContextIncompleteError(direction, {
    phase: "sandbox_context_archive",
    reason: "sandbox_selection_incomplete",
    limits,
    selectedFiles: metadata?.selectedCount ?? null,
    selectedBytes: metadata?.selectedBytes ?? null,
  });
}

/**
 * Pulled context could not be applied to the host. A failed rollback is a
 * strictly worse state than a clean one and gets its own reason.
 */
export function hostContextApplyFailure(
  direction: WorkspaceBridgeDirection,
  input: { rollbackFailed: boolean; appliedFiles: number; metadata: BridgeArchiveMetadata },
  limits: WorkspaceBridgeDiagnosisLimits,
): WorkspaceBridgeContextIncompleteError {
  return new WorkspaceBridgeContextIncompleteError(direction, {
    phase: "host_context_apply",
    reason: input.rollbackFailed ? "host_apply_rollback_failed" : "host_apply_failed",
    limits,
    selectedFiles: input.metadata.selectedCount,
    selectedBytes: input.metadata.selectedBytes,
    failedPaths: input.appliedFiles,
  });
}
