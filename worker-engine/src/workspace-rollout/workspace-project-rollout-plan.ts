import {
  sha256,
  stablePathCompare,
  type WorkspaceProjectProjectionEntry,
  type WorkspaceProjectProjectionSkippedEntry,
  type WorkspaceProjectProjectionSkipReason,
} from "./workspace-project-files-projection.ts";
import type { WorkspaceProjectRolloutAuthority } from "./workspace-project-rollout-dry-run.ts";
import {
  DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  type WorkspaceProjectRolloutProfile,
} from "./workspace-project-rollout-profile.ts";
import type {
  WorkspaceRolloutDirectorySnapshot,
  WorkspaceRolloutSnapshotEntry,
} from "./workspace-project-rollout-snapshot.ts";

export type WorkspaceRolloutPlanSourceKind = "project_folder" | "project_file" | "legacy_task";

/**
 * Bounded numeric-suffix ceiling for deterministic legacy-entry rename
 * disambiguation (`<chatSlug>-<leaf>-2.ext` .. `-N.ext`). Exhausting this
 * range without finding a free destination is a fail-closed `MULTIPLE_SOURCES`
 * blocker, never an unbounded retry.
 */
export const WORKSPACE_ROLLOUT_LEGACY_RENAME_MAX_NUMERIC_SUFFIX = 5;

export interface WorkspaceRolloutPlanEntry {
  ordinal: number;
  entryKind: "directory" | "file";
  sourceKind: WorkspaceRolloutPlanSourceKind;
  sourceId: string;
  sourceRelativePath: string;
  destinationRelativePath: string;
  sha256: string;
  sizeBytes: number;
  mode: number;
}

export interface WorkspaceRolloutPlan {
  schemaVersion: 1;
  status: "ready" | "blocked";
  blockers: Array<{ code: string; count: number }>;
  entries: WorkspaceRolloutPlanEntry[];
  sourceFingerprint: string;
  targetFingerprint: string;
  targetExisted: boolean;
  manifestFingerprint: string;
  planFingerprint: string;
  review: {
    renames: Array<{
      sourceKind: "legacy_task";
      sourceId: string;
      sourceRelativePath: string;
      destinationRelativePath: string;
    }>;
    collisions: WorkspaceRolloutPlanCollision[];
    /**
     * `project_files` rows whose storage object could not be read, so they
     * were excluded from `entries` rather than blocking the whole project's
     * rollout. The row itself is untouched in the database and stays broken
     * in the Files UI exactly as before this operation ran.
     */
    skipped: WorkspaceRolloutPlanSkippedSource[];
    /** Present only for an opt-in profile that suppresses exact legacy repeats. */
    dedupes?: WorkspaceRolloutPlanLegacyDedupe[];
  };
  summary: {
    projectFolderCount: number;
    projectFileCount: number;
    legacyTaskCount: number;
    plannedDirectoryCount: number;
    plannedFileCount: number;
    totalBytes: number;
    /** Renames of a *root* `index.html` specifically — preserved for wire compatibility. */
    renamedRootIndexes: number;
    /** Total legacy_task file entries renamed to resolve a destination collision (superset of renamedRootIndexes). */
    renamedLegacyEntries: number;
    skippedFileCount: number;
    /** Present only for an opt-in profile that enables exact legacy dedupe. */
    dedupedLegacyFileCount?: number;
  };
}

export interface WorkspaceRolloutPlanLegacyDedupe {
  sourceKind: "legacy_task";
  sourceId: string;
  sourceRelativePath: string;
  retainedSourceId: string;
  retainedSourceRelativePath: string;
  retainedDestinationRelativePath: string;
  sha256: string;
  sizeBytes: number;
  mode: number;
}

export interface WorkspaceRolloutPlanSkippedSource {
  sourceKind: "project_file";
  sourceId: string;
  sourceRelativePath: string;
  reason: WorkspaceProjectProjectionSkipReason;
}

export interface WorkspaceRolloutPlanCollision {
  code: "CASE_COLLISION" | "FILE_DIRECTORY_COLLISION" | "TARGET_OCCUPIED" | "MULTIPLE_SOURCES";
  destinationRelativePath: string;
  existing: RolloutPlanSourceRef;
  incoming: RolloutPlanSourceRef;
}

interface RolloutPlanSourceRef {
  sourceKind: WorkspaceRolloutPlanSourceKind | "canonical_target";
  sourceId: string;
  sourceRelativePath: string;
}

export interface WorkspaceRolloutLegacySource {
  taskId: string;
  snapshot: WorkspaceRolloutDirectorySnapshot;
}

export function planWorkspaceProjectRollout(input: {
  authority: WorkspaceProjectRolloutAuthority;
  projectEntries: readonly WorkspaceProjectProjectionEntry[];
  legacySources: readonly WorkspaceRolloutLegacySource[];
  target: WorkspaceRolloutDirectorySnapshot;
  /**
   * `project_files` rows the projection could not read and therefore left out
   * of `projectEntries`. Reported for operator visibility only — never fed
   * into `sourceFingerprint` / `manifestFingerprint` / `planFingerprint`, so a
   * project with no skipped rows keeps a byte-identical plan fingerprint.
   */
  skippedProjectEntries?: readonly WorkspaceProjectProjectionSkippedEntry[];
  /** Omitted means the byte-compatible historical planner. */
  profile?: WorkspaceProjectRolloutProfile;
}): WorkspaceRolloutPlan {
  const profile = input.profile ?? DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE;
  const blockerCounts = new Map<string, number>();
  const collisions: WorkspaceRolloutPlanCollision[] = [];
  const block = (code: string) => blockerCounts.set(code, (blockerCounts.get(code) ?? 0) + 1);
  if (input.authority.workspaceModelEnabled) block("WORKSPACE_MODEL_ALREADY_ENABLED");
  for (const _session of input.authority.inFlightSessions) block("IN_FLIGHT_SESSIONS");

  const taskById = new Map(input.authority.tasks.map((task) => [task.taskId, task]));
  const sourceByTask = new Map<string, WorkspaceRolloutDirectorySnapshot>();
  for (const source of input.legacySources) {
    if (!taskById.has(source.taskId) || sourceByTask.has(source.taskId)) throw planError("LEGACY_AUTHORITY_MISMATCH");
    sourceByTask.set(source.taskId, source.snapshot);
  }
  if (sourceByTask.size !== taskById.size) throw planError("LEGACY_AUTHORITY_MISMATCH");

  const authority = new Map<string, PathOccupant>();
  for (const entry of input.target.entries)
    reserve(
      entry.relativePath,
      entry.entryKind,
      "canonical_target",
      { sourceKind: "canonical_target", sourceId: input.authority.projectId, sourceRelativePath: entry.relativePath },
      snapshotFingerprint(entry),
      authority,
      block,
      collisions,
    );

  const planned: Omit<WorkspaceRolloutPlanEntry, "ordinal">[] = [];
  const addSource = (entry: Omit<WorkspaceRolloutPlanEntry, "ordinal">, owner: "project_files" | "legacy_task") => {
    const reservation = reserve(
      entry.destinationRelativePath,
      entry.entryKind,
      owner,
      { sourceKind: entry.sourceKind, sourceId: entry.sourceId, sourceRelativePath: entry.sourceRelativePath },
      { sha256: entry.sha256, sizeBytes: entry.sizeBytes, mode: entry.mode },
      authority,
      block,
      collisions,
    );
    if (reservation === "new") planned.push(entry);
    return reservation;
  };

  for (const entry of [...input.projectEntries].sort((left, right) =>
    stablePathCompare(left.destinationRelativePath, right.destinationRelativePath),
  )) {
    addSource(
      entry.entryKind === "directory"
        ? {
            entryKind: "directory",
            sourceKind: entry.sourceKind,
            sourceId: entry.sourceId,
            sourceRelativePath: entry.sourceRelativePath,
            destinationRelativePath: entry.destinationRelativePath,
            sha256: sha256("directory"),
            sizeBytes: 0,
            mode: entry.mode,
          }
        : {
            entryKind: "file",
            sourceKind: "project_file",
            sourceId: entry.sourceId,
            sourceRelativePath: entry.sourceRelativePath,
            destinationRelativePath: entry.destinationRelativePath,
            sha256: entry.sha256,
            sizeBytes: entry.sizeBytes,
            mode: entry.mode,
          },
      "project_files",
    );
  }

  let renamedRootIndexes = 0;
  let renamedLegacyEntries = 0;
  let rootIndexSeen = false;
  const dedupes: WorkspaceRolloutPlanLegacyDedupe[] = [];
  const retainedLegacyByExactSource = new Map<
    string,
    { sourceId: string; sourceRelativePath: string; destinationRelativePath: string }
  >();
  const tasks = [...input.authority.tasks].sort(compareTasks);
  for (const task of tasks) {
    const snapshot = sourceByTask.get(task.taskId);
    if (!snapshot) throw planError("LEGACY_AUTHORITY_MISMATCH");
    if (profile.legacyDestination === "task_namespace" && snapshot.entries.length > 0) {
      addSource(legacyNamespaceDirectoryEntry(task.taskId, "legacy", ""), "legacy_task");
      addSource(legacyNamespaceDirectoryEntry(task.taskId, legacyTaskNamespace(task.taskId), "."), "legacy_task");
    }
    for (const entry of snapshot.entries) {
      const policyDestination = legacyPolicyDestination(profile, task.taskId, entry.relativePath);
      if (entry.entryKind === "directory") {
        addSource(legacyPlanEntry(task.taskId, entry, policyDestination), "legacy_task");
        continue;
      }

      const dedupeKey = legacyDedupeKey(entry);
      if (profile.deduplicateLegacyFiles) {
        const retained = retainedLegacyByExactSource.get(dedupeKey);
        if (retained) {
          dedupes.push({
            sourceKind: "legacy_task",
            sourceId: task.taskId,
            sourceRelativePath: entry.relativePath,
            retainedSourceId: retained.sourceId,
            retainedSourceRelativePath: retained.sourceRelativePath,
            retainedDestinationRelativePath: retained.destinationRelativePath,
            sha256: entry.sha256,
            sizeBytes: entry.sizeBytes,
            mode: normalizedLegacyMode(entry.mode),
          });
          continue;
        }
      }

      // Preserved verbatim from the pre-rename-ladder planner: the second and
      // later legacy root index.html is renamed unconditionally, whether or not
      // the destination is actually occupied. This is the FIRST rename
      // candidate, not a replacement for the ladder, so every plan that was
      // previously `ready` had no MULTIPLE_SOURCES blocker, never engages the
      // ladder, and resolves on candidate 1 with a byte-identical fingerprint.
      let preferredDestination = policyDestination;
      if (profile.legacyDestination === "merge_root" && entry.relativePath === "index.html") {
        if (rootIndexSeen) preferredDestination = `${task.contextSlug ?? `chat-${task.taskId}`}-index.html`;
        rootIndexSeen = true;
      }

      const accepted = reserveLegacyFileWithRename(entry, preferredDestination, task, authority, block, collisions);
      if (!accepted || accepted.reservation !== "new") continue;
      planned.push(legacyPlanEntry(task.taskId, entry, accepted.destination));
      if (profile.deduplicateLegacyFiles) {
        retainedLegacyByExactSource.set(dedupeKey, {
          sourceId: task.taskId,
          sourceRelativePath: entry.relativePath,
          destinationRelativePath: accepted.destination,
        });
      }
      if (
        accepted.destination !==
        (profile.legacyDestination === "merge_root" ? entry.relativePath : preferredDestination)
      ) {
        renamedLegacyEntries++;
      }
      if (profile.legacyDestination === "merge_root" && accepted.destination !== entry.relativePath) {
        if (entry.relativePath === "index.html") renamedRootIndexes++;
      }
    }
  }

  planned.sort((left, right) => {
    const pathOrder = stablePathCompare(left.destinationRelativePath, right.destinationRelativePath);
    if (pathOrder !== 0) return pathOrder;
    return stablePathCompare(left.sourceId, right.sourceId);
  });
  const entries = planned.map((entry, ordinal) => ({ ordinal, ...entry }));
  const sourceFingerprint = sha256(
    JSON.stringify({
      project: input.projectEntries.map(sourceFingerprintEntry).sort(compareFingerprintEntries),
      legacy: tasks.map((task) => ({ taskId: task.taskId, fingerprint: sourceByTask.get(task.taskId)?.fingerprint })),
    }),
  );
  const manifestFingerprint = sha256(JSON.stringify(entries));
  const blockers = [...blockerCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((left, right) => stablePathCompare(left.code, right.code));
  collisions.sort(
    (left, right) =>
      stablePathCompare(left.destinationRelativePath, right.destinationRelativePath) ||
      stablePathCompare(left.incoming.sourceId, right.incoming.sourceId),
  );
  const renames = entries
    .filter(
      (entry) =>
        entry.entryKind === "file" &&
        entry.sourceKind === "legacy_task" &&
        entry.destinationRelativePath !==
          (profile.legacyDestination === "task_namespace"
            ? legacyTaskDestination(entry.sourceId, entry.sourceRelativePath)
            : entry.sourceRelativePath),
    )
    .map((entry) => ({
      sourceKind: "legacy_task" as const,
      sourceId: entry.sourceId,
      sourceRelativePath: entry.sourceRelativePath,
      destinationRelativePath: entry.destinationRelativePath,
    }));
  const skipped: WorkspaceRolloutPlanSkippedSource[] = [...(input.skippedProjectEntries ?? [])]
    .map((entry) => ({
      sourceKind: "project_file" as const,
      sourceId: entry.sourceId,
      sourceRelativePath: entry.sourceRelativePath,
      reason: entry.reason,
    }))
    .sort(
      (left, right) =>
        stablePathCompare(left.sourceRelativePath, right.sourceRelativePath) ||
        stablePathCompare(left.sourceId, right.sourceId),
    );
  dedupes.sort(
    (left, right) =>
      stablePathCompare(left.sourceRelativePath, right.sourceRelativePath) ||
      stablePathCompare(left.sourceId, right.sourceId) ||
      stablePathCompare(left.retainedSourceId, right.retainedSourceId),
  );
  const defaultFingerprintInput = {
    sourceFingerprint,
    targetFingerprint: input.target.fingerprint,
    targetExisted: input.target.exists,
    manifestFingerprint,
    blockers,
    collisions,
  };
  const planFingerprint = sha256(
    JSON.stringify(
      profile.id === DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE.id
        ? defaultFingerprintInput
        : { ...defaultFingerprintInput, profileId: profile.id, dedupes },
    ),
  );
  return {
    schemaVersion: 1,
    status: blockers.length === 0 ? "ready" : "blocked",
    blockers,
    entries,
    sourceFingerprint,
    targetFingerprint: input.target.fingerprint,
    targetExisted: input.target.exists,
    manifestFingerprint,
    planFingerprint,
    review: {
      renames,
      collisions,
      skipped,
      ...(profile.deduplicateLegacyFiles ? { dedupes } : {}),
    },
    summary: {
      projectFolderCount: input.projectEntries.filter((entry) => entry.entryKind === "directory").length,
      projectFileCount: input.projectEntries.filter((entry) => entry.entryKind === "file").length,
      legacyTaskCount: tasks.length,
      plannedDirectoryCount: entries.filter((entry) => entry.entryKind === "directory").length,
      plannedFileCount: entries.filter((entry) => entry.entryKind === "file").length,
      totalBytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
      renamedRootIndexes,
      renamedLegacyEntries,
      skippedFileCount: skipped.length,
      ...(profile.deduplicateLegacyFiles ? { dedupedLegacyFileCount: dedupes.length } : {}),
    },
  };
}

interface PathOccupant {
  path: string;
  kind: "directory" | "file";
  owner: "canonical_target" | "project_files" | "legacy_task";
  explicit: boolean;
  source: RolloutPlanSourceRef;
  fingerprint: RolloutPlanEntryFingerprint;
}

interface RolloutPlanEntryFingerprint {
  sha256: string;
  sizeBytes: number;
  mode: number;
}

interface PathCreate {
  folded: string;
  occupant: PathOccupant;
}

type PathEvaluationOutcome =
  | { kind: "new" }
  | { kind: "shared" }
  | { kind: "blocked"; code: WorkspaceRolloutPlanCollision["code"]; collision: WorkspaceRolloutPlanCollision };

interface PathEvaluation {
  outcome: PathEvaluationOutcome;
  /** Component reservations a commit would apply, in walk order — includes intermediate directories reserved before a leaf failure. */
  creates: PathCreate[];
  /** Pre-existing shared-directory occupant to flip `explicit` on, if any. */
  markExplicitFolded?: string;
}

/**
 * Pure (no-mutation) path-reservation probe. Walks `destination` component by
 * component against `authority` and reports what a commit would do, without
 * touching `authority`. Lets a caller test several candidate destinations
 * (rename disambiguation) before committing exactly one.
 */
function evaluatePath(
  destination: string,
  leafKind: "directory" | "file",
  owner: PathOccupant["owner"],
  source: RolloutPlanSourceRef,
  fingerprint: RolloutPlanEntryFingerprint,
  authority: ReadonlyMap<string, PathOccupant>,
): PathEvaluation {
  const components = destination.split("/");
  const creates: PathCreate[] = [];
  const lookup = (folded: string): PathOccupant | undefined => {
    for (let index = creates.length - 1; index >= 0; index--) {
      if (creates[index]?.folded === folded) return creates[index]?.occupant;
    }
    return authority.get(folded);
  };
  let markExplicitFolded: string | undefined;
  for (let index = 0; index < components.length; index++) {
    const path = components.slice(0, index + 1).join("/");
    const folded = path.normalize("NFC").toLocaleLowerCase("en-US");
    const kind = index === components.length - 1 ? leafKind : "directory";
    const explicit = index === components.length - 1;
    const existing = lookup(folded);
    if (!existing) {
      creates.push({ folded, occupant: { path, kind, owner, explicit, source, fingerprint } });
      continue;
    }
    if (existing.path !== path) {
      return {
        creates,
        outcome: {
          kind: "blocked",
          code: "CASE_COLLISION",
          collision: {
            code: "CASE_COLLISION",
            destinationRelativePath: path,
            existing: existing.source,
            incoming: source,
          },
        },
      };
    }
    if (existing.kind !== kind) {
      return {
        creates,
        outcome: {
          kind: "blocked",
          code: "FILE_DIRECTORY_COLLISION",
          collision: {
            code: "FILE_DIRECTORY_COLLISION",
            destinationRelativePath: path,
            existing: existing.source,
            incoming: source,
          },
        },
      };
    }
    if (explicit && kind === "file") {
      if (
        existing.owner === "project_files" &&
        owner === "legacy_task" &&
        existing.fingerprint.sha256 === fingerprint.sha256 &&
        existing.fingerprint.sizeBytes === fingerprint.sizeBytes &&
        existing.fingerprint.mode === fingerprint.mode
      ) {
        return { creates, outcome: { kind: "shared" } };
      }
      const code = existing.owner === "canonical_target" ? "TARGET_OCCUPIED" : "MULTIPLE_SOURCES";
      return {
        creates,
        outcome: {
          kind: "blocked",
          code,
          collision: { code, destinationRelativePath: path, existing: existing.source, incoming: source },
        },
      };
    }
    if (explicit) markExplicitFolded = folded;
  }
  return { creates, markExplicitFolded, outcome: { kind: markExplicitFolded ? "shared" : "new" } };
}

/** Applies exactly the component reservations `evaluatePath` computed. */
function commitPath(authority: Map<string, PathOccupant>, evaluation: PathEvaluation): void {
  for (const { folded, occupant } of evaluation.creates) authority.set(folded, occupant);
  if (evaluation.markExplicitFolded) {
    const existing = authority.get(evaluation.markExplicitFolded);
    if (existing) existing.explicit = true;
  }
}

/** Evaluate-then-commit for callers that never retry with a different destination. */
function reserve(
  destination: string,
  leafKind: "directory" | "file",
  owner: PathOccupant["owner"],
  source: RolloutPlanSourceRef,
  fingerprint: RolloutPlanEntryFingerprint,
  authority: Map<string, PathOccupant>,
  block: (code: string) => void,
  collisions: WorkspaceRolloutPlanCollision[],
): "new" | "shared" | "blocked" {
  const evaluation = evaluatePath(destination, leafKind, owner, source, fingerprint, authority);
  commitPath(authority, evaluation);
  if (evaluation.outcome.kind === "blocked") {
    block(evaluation.outcome.code);
    collisions.push(evaluation.outcome.collision);
    return "blocked";
  }
  return evaluation.outcome.kind;
}

/**
 * Legacy file reservation with deterministic rename disambiguation. Only a
 * `MULTIPLE_SOURCES` collision (a colliding non-canonical occupant with no
 * identical-file dedupe) is retried under a new candidate destination;
 * `TARGET_OCCUPIED`, `CASE_COLLISION`, and `FILE_DIRECTORY_COLLISION` are
 * reported on the attempt that produced them and never retried. Every
 * attempted destination still commits its intermediate directory
 * reservations, matching the pre-rename fail-closed behavior byte for byte.
 */
function reserveLegacyFileWithRename(
  entry: Extract<WorkspaceRolloutSnapshotEntry, { entryKind: "file" }>,
  preferredDestination: string,
  task: { taskId: string; contextSlug: string | null },
  authority: Map<string, PathOccupant>,
  block: (code: string) => void,
  collisions: WorkspaceRolloutPlanCollision[],
): { destination: string; reservation: "new" | "shared" } | null {
  const source: RolloutPlanSourceRef = {
    sourceKind: "legacy_task",
    sourceId: task.taskId,
    sourceRelativePath: entry.relativePath,
  };
  const fingerprint: RolloutPlanEntryFingerprint = {
    sha256: entry.sha256,
    sizeBytes: entry.sizeBytes,
    mode: 0o600 | (entry.mode & 0o111),
  };
  let reportable: Extract<PathEvaluationOutcome, { kind: "blocked" }> | null = null;
  for (const destination of legacyRenameCandidates(preferredDestination, task)) {
    const evaluation = evaluatePath(destination, "file", "legacy_task", source, fingerprint, authority);
    commitPath(authority, evaluation);
    if (evaluation.outcome.kind !== "blocked") return { destination, reservation: evaluation.outcome.kind };
    if (!reportable) reportable = evaluation.outcome;
    if (evaluation.outcome.code !== "MULTIPLE_SOURCES") {
      reportable = evaluation.outcome;
      break;
    }
  }
  if (reportable) {
    block(reportable.code);
    collisions.push(reportable.collision);
  }
  return null;
}

/**
 * Deterministic, stable-across-reruns candidate destinations for a colliding
 * legacy file, in preference order: `preferredDestination` (the caller's
 * pre-existing rule, including the unconditional second-and-later root
 * `index.html` rename), then `<slug>-<leaf>`, `chat-<taskId>-<leaf>`, then
 * bounded numeric suffixes `chat-<taskId>-<leaf-stem>-2<ext>` ..
 * `-WORKSPACE_ROLLOUT_LEGACY_RENAME_MAX_NUMERIC_SUFFIX<ext>`.
 * Duplicates are removed so the ladder never re-probes the same destination.
 */
function legacyRenameCandidates(
  preferredDestination: string,
  task: { taskId: string; contextSlug: string | null },
): string[] {
  const lastSlash = preferredDestination.lastIndexOf("/");
  const dirPrefix = lastSlash === -1 ? "" : preferredDestination.slice(0, lastSlash + 1);
  const leaf = lastSlash === -1 ? preferredDestination : preferredDestination.slice(lastSlash + 1);
  const slug = task.contextSlug ?? `chat-${task.taskId}`;
  const chatSlug = `chat-${task.taskId}`;
  const candidates = [preferredDestination, `${dirPrefix}${slug}-${leaf}`, `${dirPrefix}${chatSlug}-${leaf}`];
  for (let suffix = 2; suffix <= WORKSPACE_ROLLOUT_LEGACY_RENAME_MAX_NUMERIC_SUFFIX; suffix++) {
    candidates.push(`${dirPrefix}${chatSlug}-${numberedLeaf(leaf, suffix)}`);
  }
  return [...new Set(candidates)];
}

function numberedLeaf(leaf: string, suffix: number): string {
  const dotIndex = leaf.lastIndexOf(".");
  if (dotIndex <= 0) return `${leaf}-${suffix}`;
  return `${leaf.slice(0, dotIndex)}-${suffix}${leaf.slice(dotIndex)}`;
}

function snapshotFingerprint(entry: WorkspaceRolloutSnapshotEntry): RolloutPlanEntryFingerprint {
  return entry.entryKind === "directory"
    ? { sha256: sha256("directory"), sizeBytes: 0, mode: 0o700 }
    : { sha256: entry.sha256, sizeBytes: entry.sizeBytes, mode: 0o600 | (entry.mode & 0o111) };
}

function legacyTaskNamespace(taskId: string): string {
  return `legacy/chat-${taskId}`;
}

function legacyTaskDestination(taskId: string, sourceRelativePath: string): string {
  return `${legacyTaskNamespace(taskId)}/${sourceRelativePath}`;
}

function legacyPolicyDestination(
  profile: WorkspaceProjectRolloutProfile,
  taskId: string,
  sourceRelativePath: string,
): string {
  return profile.legacyDestination === "task_namespace"
    ? legacyTaskDestination(taskId, sourceRelativePath)
    : sourceRelativePath;
}

function normalizedLegacyMode(mode: number): number {
  return 0o600 | (mode & 0o111);
}

function legacyDedupeKey(entry: Extract<WorkspaceRolloutSnapshotEntry, { entryKind: "file" }>): string {
  return JSON.stringify([entry.relativePath, entry.sha256, entry.sizeBytes, normalizedLegacyMode(entry.mode)]);
}

function legacyNamespaceDirectoryEntry(
  taskId: string,
  destinationRelativePath: string,
  sourceRelativePath: string,
): Omit<WorkspaceRolloutPlanEntry, "ordinal"> {
  return {
    entryKind: "directory",
    sourceKind: "legacy_task",
    sourceId: taskId,
    sourceRelativePath,
    destinationRelativePath,
    sha256: sha256("directory"),
    sizeBytes: 0,
    mode: 0o700,
  };
}

function legacyPlanEntry(
  taskId: string,
  entry: WorkspaceRolloutSnapshotEntry,
  destinationRelativePath: string,
): Omit<WorkspaceRolloutPlanEntry, "ordinal"> {
  return entry.entryKind === "directory"
    ? {
        entryKind: "directory",
        sourceKind: "legacy_task",
        sourceId: taskId,
        sourceRelativePath: entry.relativePath,
        destinationRelativePath,
        sha256: sha256("directory"),
        sizeBytes: 0,
        mode: 0o700,
      }
    : {
        entryKind: "file",
        sourceKind: "legacy_task",
        sourceId: taskId,
        sourceRelativePath: entry.relativePath,
        destinationRelativePath,
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
        mode: normalizedLegacyMode(entry.mode),
      };
}

function sourceFingerprintEntry(entry: WorkspaceProjectProjectionEntry) {
  return entry.entryKind === "directory"
    ? { kind: entry.entryKind, id: entry.sourceId, path: entry.destinationRelativePath, mode: entry.mode }
    : {
        kind: entry.entryKind,
        id: entry.sourceId,
        path: entry.destinationRelativePath,
        mode: entry.mode,
        size: entry.sizeBytes,
        sha256: entry.sha256,
      };
}

function compareFingerprintEntries(
  left: ReturnType<typeof sourceFingerprintEntry>,
  right: ReturnType<typeof sourceFingerprintEntry>,
): number {
  return stablePathCompare(left.path, right.path) || stablePathCompare(left.id, right.id);
}

function compareTasks(
  left: WorkspaceProjectRolloutAuthority["tasks"][number],
  right: WorkspaceProjectRolloutAuthority["tasks"][number],
): number {
  const timeOrder = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  return timeOrder || stablePathCompare(left.taskId, right.taskId);
}

function planError(code: string): Error {
  return new Error(`PROJECT_WORKSPACE_ROLLOUT_PLAN_${code}`);
}
