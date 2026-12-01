/**
 * Public projection of a turn's post-provider settlement, bound to the exact
 * assistant reply it belongs to.
 *
 * WHY THIS IS STRUCTURED AND NOT PROSE — the public error boundary
 * (`sanitizeTaskConversationError`) rewrites any message text that matches none
 * of its branches into one generic sentence, on both SSE and REST. Work on
 * #1720 lost five message variants that way. A settlement notice therefore
 * carries no server-authored sentence at all: every field here is a closed enum
 * member, an opaque support id, or a bounded integer, and the user-facing
 * wording lives in the client (`ui/src/lib/settlement-notice-copy.ts`). There is
 * no free text for the sanitizer to flatten, and nothing here can be routed
 * through it by mistake.
 *
 * WHEN A NOTICE EXISTS — every turn that persists an assistant reply also
 * writes a settlement row (migration 221), so the row's presence says nothing
 * on its own. The notice exists only when settlement is something the user
 * would want explained:
 *
 *   - `settlement_failed` — the reply is durable but the workspace save did not
 *     complete. Always worth saying, whether or not recovery was involved.
 *   - anything with `resume_attempts > 0` — a redelivery resumed this turn's
 *     saving step after a lost worker, so the turn was settled by recovery
 *     rather than by the provider run that produced the reply.
 *
 * Everything else — the overwhelmingly common `settled` with zero resume
 * attempts — projects to `null`, so an ordinary turn shows no notice.
 *
 * SCOPE OF WHAT THE NOTICE MAY CLAIM — a notice describes ONE turn that reached
 * the settlement mark. It is not evidence that interrupted turns are covered in
 * general: a worker that dies between persisting the reply and writing the mark
 * still degrades to the replay fence, and that window is deliberately open (see
 * `markTurnSettlementPending`). Client copy must stay per-reply for that reason.
 */

import {
  isWorkspaceSettlementReceiptPath,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS,
  WORKSPACE_SETTLEMENT_STAGES,
  type WorkspaceSettlementReceipt,
  type WorkspaceSettlementStage,
} from "@/agent/workspace-settlement-receipt.ts";
import { MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS, type TurnSettlementState } from "@/queue/turn-settlement-store.ts";
import {
  WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT,
  WORKSPACE_BRIDGE_FAILURE_REASONS,
  WORKSPACE_BRIDGE_PHASES,
  WORKSPACE_BRIDGE_SECONDARY_ACTIONS,
  type WorkspaceBridgeFailureReason,
  type WorkspaceBridgePhase,
  type WorkspaceBridgeSecondaryAction,
} from "@/sandbox/bridge-diagnosis.ts";

/**
 * The settlement states a notice can describe.
 *
 * `archived` is here since migration 224 gave it a production writer. Its
 * earlier exclusion rested on two claims that are both false now: that nothing
 * wrote it, and that an archived session has no transcript to annotate —
 * `agent/task-conversation-query.ts` renders archived sessions in the task
 * conversation like any other. A turn archived while it still owed settlement is
 * a turn whose workspace was never saved, which is exactly what this notice
 * exists to say.
 *
 * The parity test below fails if a new state appears without a decision here.
 */
export const TURN_SETTLEMENT_NOTICE_STATES = [
  "settlement_pending",
  "settled",
  "settlement_failed",
  "archived",
] as const;
export type TurnSettlementNoticeState = (typeof TURN_SETTLEMENT_NOTICE_STATES)[number];

export const TURN_SETTLEMENT_PUBLIC_SKIP_REASONS = [
  "already_saved",
  "too_large",
  "unavailable",
  "not_required",
  "change_not_applied",
  "save_incomplete",
] as const;
export type TurnSettlementPublicSkipReason = (typeof TURN_SETTLEMENT_PUBLIC_SKIP_REASONS)[number];

/** Public/API/UI path samples are explanatory, never recovery authority. */
export const TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT = 20;
export const TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMITS = [20, 10, 5, 2, 1, 0] as const;
export const TURN_SETTLEMENT_PUBLIC_RECEIPT_TARGET_BYTES = 32 * 1024;
export const TURN_SETTLEMENT_PUBLIC_RECEIPT_MAX_BYTES = 64 * 1024;
/** Pull plus project-file durable skip groups; every group remains exact. */
export const TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT = MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS * 2;

/** Settlement states that exist but are never shown in the transcript. */
export const TURN_SETTLEMENT_NOTICE_EXCLUDED_STATES: readonly TurnSettlementState[] = [];

export interface TurnSettlementNotice {
  state: TurnSettlementNoticeState;
  /** Opaque, quotable in support. Null when the turn recorded no diagnosis. */
  support_id: string | null;
  /** The stated cause: where the transfer stopped and why. */
  primary: { phase: WorkspaceBridgePhase; reason: WorkspaceBridgeFailureReason } | null;
  /** A safety action taken after the primary cause, never a cause itself. */
  secondary: { action: WorkspaceBridgeSecondaryAction; count: number } | null;
  /** Bounded, public-safe facts from the durable workspace receipt. */
  receipt?: {
    published: Array<{ path: string; url: string }>;
    published_count: number;
    published_omitted_count: number;
    publication_failures: Array<{ path: string; reason: "publication_failed" }>;
    publication_failures_count: number;
    publication_failures_omitted_count: number;
    synced: { count: number; paths: string[]; paths_omitted_count: number };
    skipped: Array<{
      source: "pull" | "project_files";
      reason: TurnSettlementPublicSkipReason;
      count: number;
      count_certainty: "exact" | "lower_bound";
      paths: string[];
      paths_omitted_count: number;
    }>;
    loss: {
      certainty: "none" | "known" | "unknown";
      known_count: number;
      known_paths: string[];
      known_paths_omitted_count: number;
    };
  };
}

export type TurnSettlementPublicReceiptFacts = NonNullable<TurnSettlementNotice["receipt"]>;

/** Bounded public-only projection stored beside the private durable receipt. */
export interface TurnSettlementPublicReceipt {
  version: 1;
  stage: WorkspaceSettlementStage;
  receipt: TurnSettlementPublicReceiptFacts;
}

const NOTICE_STATE_SET = new Set<string>(TURN_SETTLEMENT_NOTICE_STATES);
const PHASE_SET = new Set<string>(WORKSPACE_BRIDGE_PHASES);
const REASON_SET = new Set<string>(WORKSPACE_BRIDGE_FAILURE_REASONS);
const SECONDARY_ACTION_SET = new Set<string>(WORKSPACE_BRIDGE_SECONDARY_ACTIONS);
const WORKSPACE_SETTLEMENT_STAGE_SET = new Set<string>(WORKSPACE_SETTLEMENT_STAGES);
/** Mirrors the `agent_turn_bridge_diagnoses_support_id_check` constraint. */
const SUPPORT_ID_PATTERN = /^[0-9a-f]{16}$/;

/**
 * Project one joined settlement row into the public notice, or `null` when the
 * turn needs no notice.
 *
 * Validates every nested field rather than the outer object: a half-written or
 * unrecognized diagnosis must degrade to "no detail", never render a raw enum
 * identifier or an unbounded count to the user.
 */
export function toTurnSettlementNotice(raw: unknown): TurnSettlementNotice | null {
  if (!isRecord(raw)) return null;
  const state = raw.state;
  if (typeof state !== "string" || !NOTICE_STATE_SET.has(state)) return null;

  const resumeAttempts = boundedCount(raw.resume_attempts, MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS);
  const publicProjection = parseTurnSettlementPublicReceipt(raw.public_receipt);
  const receipt = publicProjection?.receipt ?? null;
  // An ordinary turn settles on the same worker that ran the provider. Saying
  // so every time would be noise, so only a save that did not finish, or a turn
  // recovery had to finish, gets a notice. `archived` joins `settlement_failed`
  // here regardless of attempts unless the durable receipt below proves the
  // turn had already completed without loss before its conversation ended.
  if (state !== "settlement_failed" && state !== "archived" && (resumeAttempts ?? 0) === 0) return null;
  // A complete receipt with no loss is the normal successful result, including
  // when settlement-only recovery finished it or the conversation was archived
  // after the receipt committed. Archive remains the durable lifecycle state;
  // it is not evidence that an already-complete save became incomplete.
  if (
    (state === "settled" || state === "archived") &&
    publicProjection?.stage === "complete" &&
    publicProjection.receipt.loss.certainty === "none"
  ) {
    return null;
  }

  const supportId =
    typeof raw.support_id === "string" && SUPPORT_ID_PATTERN.test(raw.support_id) ? raw.support_id : null;
  const phase = typeof raw.phase === "string" && PHASE_SET.has(raw.phase) ? (raw.phase as WorkspaceBridgePhase) : null;
  const reason =
    typeof raw.reason === "string" && REASON_SET.has(raw.reason) ? (raw.reason as WorkspaceBridgeFailureReason) : null;
  const secondaryAction =
    typeof raw.secondary_action === "string" && SECONDARY_ACTION_SET.has(raw.secondary_action)
      ? (raw.secondary_action as WorkspaceBridgeSecondaryAction)
      : null;
  const secondaryCount = boundedCount(raw.secondary_count, WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT);
  return {
    state: state as TurnSettlementNoticeState,
    support_id: supportId,
    // The primary cause is stored whole or not at all; a partial read is no cause.
    primary: phase !== null && reason !== null ? { phase, reason } : null,
    secondary:
      secondaryAction !== null && secondaryCount !== null && secondaryCount > 0
        ? { action: secondaryAction, count: secondaryCount }
        : null,
    ...(receipt ? { receipt } : {}),
  };
}

/**
 * Build the stored public projection without ever truncating a string. If a
 * sample is too large, retry with fewer complete path/URL entries; exact counts,
 * omitted counts, count certainty, and loss certainty never change.
 */
export function buildTurnSettlementPublicReceipt(receipt: WorkspaceSettlementReceipt): TurnSettlementPublicReceipt {
  const maximumProjection = publicReceipt(receipt, TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT);
  for (const sampleLimit of TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMITS) {
    const projected: TurnSettlementPublicReceipt = {
      version: 1,
      stage: receipt.stage,
      receipt:
        sampleLimit === TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT
          ? maximumProjection
          : resamplePublicReceipt(maximumProjection, sampleLimit),
    };
    if (jsonByteLength(projected) <= TURN_SETTLEMENT_PUBLIC_RECEIPT_TARGET_BYTES) return projected;
  }
  throw new Error("Turn settlement public receipt did not fit its bounded projection");
}

export function serializeTurnSettlementPublicReceipt(receipt: TurnSettlementPublicReceipt): string {
  return JSON.stringify(receipt);
}

/** Strict parse boundary for the transcript-safe stored projection. */
export function parseTurnSettlementPublicReceipt(raw: unknown): TurnSettlementPublicReceipt | null {
  let parsed = raw;
  if (typeof parsed === "string") {
    if (utf8ByteLength(parsed) > TURN_SETTLEMENT_PUBLIC_RECEIPT_MAX_BYTES) return null;
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, ["version", "stage", "receipt"])) return null;
  if (jsonByteLength(parsed) > TURN_SETTLEMENT_PUBLIC_RECEIPT_MAX_BYTES) return null;
  if (parsed.version !== 1 || typeof parsed.stage !== "string" || !WORKSPACE_SETTLEMENT_STAGE_SET.has(parsed.stage)) {
    return null;
  }
  const receipt = parsePublicReceiptFacts(parsed.receipt);
  if (!receipt) return null;
  if (parsed.stage === "complete" && receipt.loss.certainty !== "none") return null;
  if (parsed.stage === "pulled" && receipt.loss.certainty !== "unknown") return null;
  // A failed site auto-publish runs after every project file is durable, so a
  // saved turn settles `complete` with its publish failures beside it. Only a
  // stage that has not finished publishing yet cannot carry one.
  if (parsed.stage !== "failed" && parsed.stage !== "complete" && receipt.publication_failures_count > 0) return null;
  return { version: 1, stage: parsed.stage as WorkspaceSettlementStage, receipt };
}

function publicReceipt(receipt: WorkspaceSettlementReceipt, sampleLimit: number): TurnSettlementPublicReceiptFacts {
  const published: Array<{ path: string; url: string }> = [];
  let publishedCount = 0;
  for (const artifact of receipt.publications.artifacts) {
    if (artifact.status !== "published" || !artifact.url || !isHttpsUrl(artifact.url)) continue;
    publishedCount += 1;
    if (published.length < sampleLimit && isTurnSettlementPublicPath(artifact.path)) {
      published.push({ path: artifact.path, url: artifact.url });
    }
  }
  const publicationFailures: Array<{ path: string; reason: "publication_failed" }> = [];
  const publicationFailurePaths = new Set<string>();
  for (const failure of receipt.publications.failures) {
    if (publicationFailurePaths.has(failure.path)) continue;
    publicationFailurePaths.add(failure.path);
    if (publicationFailures.length < sampleLimit && isTurnSettlementPublicPath(failure.path)) {
      publicationFailures.push({ path: failure.path, reason: "publication_failed" });
    }
  }
  const syncedPaths = publicPathSamples(receipt.projectFiles.syncedPaths, sampleLimit);
  const knownPaths = publicPathSamples(receipt.loss.knownPaths, sampleLimit);
  return {
    published,
    published_count: publishedCount,
    published_omitted_count: Math.max(0, publishedCount - published.length),
    // The path is useful and already structurally validated by the durable
    // receipt parser. Backend messages and missing/ambiguous-asset payloads are
    // intentionally not public; this closed reason is the complete safe fact.
    publication_failures: publicationFailures,
    publication_failures_count: publicationFailurePaths.size,
    publication_failures_omitted_count: Math.max(0, publicationFailurePaths.size - publicationFailures.length),
    synced: {
      count: receipt.projectFiles.syncedPaths.length,
      paths: syncedPaths,
      paths_omitted_count: receipt.projectFiles.syncedPaths.length - syncedPaths.length,
    },
    skipped: [
      ...receipt.pull.skipped.flatMap((entry) => {
        const projected = publicSkipEntry(entry, "pull", sampleLimit);
        return projected ? [projected] : [];
      }),
      ...receipt.projectFiles.skipped.flatMap((entry) => {
        const projected = publicSkipEntry(entry, "project_files", sampleLimit);
        return projected ? [projected] : [];
      }),
    ].slice(0, TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT),
    loss: {
      certainty: receipt.loss.certainty,
      known_count: receipt.loss.knownPaths.length,
      known_paths: knownPaths,
      known_paths_omitted_count: receipt.loss.knownPaths.length - knownPaths.length,
    },
  };
}

function publicSkipEntry(
  entry: WorkspaceSettlementReceipt["pull"]["skipped"][number],
  source: "pull" | "project_files",
  sampleLimit: number,
): TurnSettlementPublicReceiptFacts["skipped"][number] | null {
  if (entry.unit === "operations") return null;
  const paths = publicPathSamples(entry.paths, sampleLimit);
  return {
    source,
    reason: publicSkipReason(entry.reason),
    count: entry.count,
    count_certainty: entry.countExact === false ? "lower_bound" : "exact",
    paths,
    paths_omitted_count: entry.paths.length - paths.length,
  };
}

function publicPathSamples(paths: readonly string[], sampleLimit: number): string[] {
  const samples: string[] = [];
  for (const path of paths) {
    if (samples.length >= sampleLimit) break;
    if (isTurnSettlementPublicPath(path)) samples.push(path);
  }
  return samples;
}

function resamplePublicReceipt(
  receipt: TurnSettlementPublicReceiptFacts,
  sampleLimit: number,
): TurnSettlementPublicReceiptFacts {
  const published = receipt.published.slice(0, sampleLimit);
  const publicationFailures = receipt.publication_failures.slice(0, sampleLimit);
  const syncedPaths = receipt.synced.paths.slice(0, sampleLimit);
  const knownPaths = receipt.loss.known_paths.slice(0, sampleLimit);
  return {
    published,
    published_count: receipt.published_count,
    published_omitted_count: receipt.published_count - published.length,
    publication_failures: publicationFailures,
    publication_failures_count: receipt.publication_failures_count,
    publication_failures_omitted_count: receipt.publication_failures_count - publicationFailures.length,
    synced: {
      count: receipt.synced.count,
      paths: syncedPaths,
      paths_omitted_count: receipt.synced.count - syncedPaths.length,
    },
    skipped: receipt.skipped.map((entry) => {
      const totalKnownPaths = entry.paths.length + entry.paths_omitted_count;
      const paths = entry.paths.slice(0, sampleLimit);
      return { ...entry, paths, paths_omitted_count: totalKnownPaths - paths.length };
    }),
    loss: {
      certainty: receipt.loss.certainty,
      known_count: receipt.loss.known_count,
      known_paths: knownPaths,
      known_paths_omitted_count: receipt.loss.known_count - knownPaths.length,
    },
  };
}

function parsePublicReceiptFacts(raw: unknown): TurnSettlementPublicReceiptFacts | null {
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, [
      "published",
      "published_count",
      "published_omitted_count",
      "publication_failures",
      "publication_failures_count",
      "publication_failures_omitted_count",
      "synced",
      "skipped",
      "loss",
    ])
  ) {
    return null;
  }
  const published = parsePublished(raw.published);
  const publicationFailures = parsePublicationFailures(raw.publication_failures);
  const synced = parsePathSummary(raw.synced);
  const skipped = parseSkipped(raw.skipped);
  const loss = parseLoss(raw.loss);
  const publishedCount = publicCount(raw.published_count);
  const publishedOmitted = publicCount(raw.published_omitted_count);
  const failureCount = publicCount(raw.publication_failures_count);
  const failureOmitted = publicCount(raw.publication_failures_omitted_count);
  if (
    !published ||
    !publicationFailures ||
    !synced ||
    !skipped ||
    !loss ||
    publishedCount === null ||
    publishedOmitted === null ||
    failureCount === null ||
    failureOmitted === null ||
    published.length + publishedOmitted !== publishedCount ||
    publicationFailures.length + failureOmitted !== failureCount
  ) {
    return null;
  }
  return {
    published,
    published_count: publishedCount,
    published_omitted_count: publishedOmitted,
    publication_failures: publicationFailures,
    publication_failures_count: failureCount,
    publication_failures_omitted_count: failureOmitted,
    synced,
    skipped,
    loss,
  };
}

function parsePublished(raw: unknown): Array<{ path: string; url: string }> | null {
  if (!Array.isArray(raw) || raw.length > TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT) return null;
  const entries: Array<{ path: string; url: string }> = [];
  for (const value of raw) {
    if (!isRecord(value) || !hasExactKeys(value, ["path", "url"]) || !publicString(value.path)) return null;
    if (typeof value.url !== "string" || !isHttpsUrl(value.url)) return null;
    entries.push({ path: value.path, url: value.url });
  }
  return entries;
}

function parsePublicationFailures(raw: unknown): Array<{ path: string; reason: "publication_failed" }> | null {
  if (!Array.isArray(raw) || raw.length > TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT) return null;
  const entries: Array<{ path: string; reason: "publication_failed" }> = [];
  const paths = new Set<string>();
  for (const value of raw) {
    if (
      !isRecord(value) ||
      !hasExactKeys(value, ["path", "reason"]) ||
      !publicString(value.path) ||
      value.reason !== "publication_failed"
    ) {
      return null;
    }
    if (paths.has(value.path)) return null;
    paths.add(value.path);
    entries.push({ path: value.path, reason: "publication_failed" });
  }
  return entries;
}

function parsePathSummary(raw: unknown): TurnSettlementPublicReceiptFacts["synced"] | null {
  if (!isRecord(raw) || !hasExactKeys(raw, ["count", "paths", "paths_omitted_count"])) return null;
  const count = publicCount(raw.count);
  const paths = parsePublicPaths(raw.paths);
  const omitted = publicCount(raw.paths_omitted_count);
  if (count === null || !paths || omitted === null || paths.length + omitted !== count) return null;
  return { count, paths, paths_omitted_count: omitted };
}

function parseSkipped(raw: unknown): TurnSettlementPublicReceiptFacts["skipped"] | null {
  if (!Array.isArray(raw) || raw.length > TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT) return null;
  const entries: TurnSettlementPublicReceiptFacts["skipped"] = [];
  for (const value of raw) {
    if (
      !isRecord(value) ||
      !hasExactKeys(value, ["source", "reason", "count", "count_certainty", "paths", "paths_omitted_count"]) ||
      (value.source !== "pull" && value.source !== "project_files") ||
      typeof value.reason !== "string" ||
      !TURN_SETTLEMENT_PUBLIC_SKIP_REASONS.includes(value.reason as TurnSettlementPublicSkipReason) ||
      (value.count_certainty !== "exact" && value.count_certainty !== "lower_bound")
    ) {
      return null;
    }
    const count = publicCount(value.count);
    const paths = parsePublicPaths(value.paths);
    const omitted = publicCount(value.paths_omitted_count);
    if (count === null || count === 0 || !paths || omitted === null || paths.length + omitted > count) return null;
    entries.push({
      source: value.source,
      reason: value.reason as TurnSettlementPublicSkipReason,
      count,
      count_certainty: value.count_certainty,
      paths,
      paths_omitted_count: omitted,
    });
  }
  return entries;
}

function parseLoss(raw: unknown): TurnSettlementPublicReceiptFacts["loss"] | null {
  if (!isRecord(raw) || !hasExactKeys(raw, ["certainty", "known_count", "known_paths", "known_paths_omitted_count"])) {
    return null;
  }
  if (raw.certainty !== "none" && raw.certainty !== "known" && raw.certainty !== "unknown") return null;
  const count = publicCount(raw.known_count);
  const paths = parsePublicPaths(raw.known_paths);
  const omitted = publicCount(raw.known_paths_omitted_count);
  if (count === null || !paths || omitted === null || paths.length + omitted !== count) return null;
  if (raw.certainty === "none" && count !== 0) return null;
  if (raw.certainty === "known" && count === 0) return null;
  return { certainty: raw.certainty, known_count: count, known_paths: paths, known_paths_omitted_count: omitted };
}

function parsePublicPaths(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT) return null;
  if (!raw.every(publicString)) return null;
  return raw as string[];
}

function publicString(value: unknown): value is string {
  return isTurnSettlementPublicPath(value);
}

function isTurnSettlementPublicPath(value: unknown): value is string {
  if (!isWorkspaceSettlementReceiptPath(value)) return false;
  return !hasUnsafeTurnSettlementDisplayCharacter(value);
}

function hasUnsafeTurnSettlementDisplayCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) as number;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x206f)
    ) {
      return true;
    }
  }
  return false;
}

function publicCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function jsonByteLength(value: unknown): number {
  try {
    return utf8ByteLength(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function publicSkipReason(reason: string): TurnSettlementPublicSkipReason {
  switch (reason) {
    case "unchanged":
    case "duplicate_content":
    case "digest_match":
    case "drive_match":
      return "already_saved";
    case "oversized":
      return "too_large";
    case "read_failed":
    case "unsafe_path":
      return "unavailable";
    case "provider_internal":
    case "attachment_reserved":
    case "deleted":
    case "missing_project":
      return "not_required";
    case "failed_turn_mutation_withheld":
    case "unowned_deletion_confirmation_required":
      return "change_not_applied";
    default:
      return "save_incomplete";
  }
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function boundedCount(value: unknown, max: number): number | null {
  // Postgres BIGINT arrives as a string through jsonb in some driver paths.
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) return null;
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
