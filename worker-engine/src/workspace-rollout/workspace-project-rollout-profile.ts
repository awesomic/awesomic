/**
 * Versioned rollout behavior selected from the operation's durable cohort key.
 *
 * The default profile is deliberately the historical behavior: an operation
 * that started before these profiles shipped must reconstruct the same plan
 * and fingerprints after a deploy. Versioned behavior is therefore opt-in
 * and keyed only by the cohort already persisted on rollout state.
 */
export const WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1 = "final13-ordinary-v1";
export const WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1 = "final14-large-v1";
export const WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1 = "final14-default-v1";

export type WorkspaceProjectRolloutProfileId =
  | "default-v1"
  | "final13-ordinary-v1"
  | "final14-large-v1"
  | "final14-default-v1";

export interface WorkspaceProjectRolloutProfile {
  id: WorkspaceProjectRolloutProfileId;
  /** Apply the same hidden/dependency/cache exclusions as a live workspace. */
  canonicalLegacyIgnore: boolean;
  /** Keep historical merge-at-root behavior or isolate every legacy chat. */
  legacyDestination: "merge_root" | "task_namespace";
  /** Suppress only content-exact repeats at the same source-relative path. */
  deduplicateLegacyFiles: boolean;
  /** Opt-in operational ceilings. Undefined preserves every historical default. */
  limits?: WorkspaceProjectRolloutProfileLimits;
}

export interface WorkspaceProjectRolloutProfileLimits {
  perRootMaxEntries: number;
  perRootMaxTotalBytes: number;
  perRootMaxSteps: number;
  perRootMaxMs: number;
  projectionMaxEntries: number;
  projectionMaxTotalBytes: number;
  projectionMaxSteps: number;
  projectionMaxMs: number;
  operationMaxEntries: number;
  operationMaxTotalBytes: number;
  operationMaxSteps: number;
  operationMaxMs: number;
  minFreeBytes: number;
  publishBatchEntries: number;
}

const GiB = 1024 * 1024 * 1024;

/** Historical scan ceilings plus apply-internal disk safety; no merge behavior changes. */
const FINAL13_ORDINARY_LIMITS: WorkspaceProjectRolloutProfileLimits = Object.freeze({
  perRootMaxEntries: 20_000,
  perRootMaxTotalBytes: 2 * GiB,
  perRootMaxSteps: 200_000,
  perRootMaxMs: 30_000,
  projectionMaxEntries: 20_000,
  projectionMaxTotalBytes: 2 * GiB,
  projectionMaxSteps: 200_000,
  projectionMaxMs: 30_000,
  operationMaxEntries: 20_000,
  operationMaxTotalBytes: 2 * GiB,
  operationMaxSteps: 200_000,
  operationMaxMs: 30_000,
  minFreeBytes: 20 * GiB,
  publishBatchEntries: 256,
});

const FINAL14_LARGE_LIMITS: WorkspaceProjectRolloutProfileLimits = Object.freeze({
  perRootMaxEntries: 50_000,
  perRootMaxTotalBytes: 8 * GiB,
  perRootMaxSteps: 500_000,
  perRootMaxMs: 5 * 60_000,
  projectionMaxEntries: 50_000,
  projectionMaxTotalBytes: 4 * GiB,
  projectionMaxSteps: 500_000,
  projectionMaxMs: 5 * 60_000,
  // Aggregate reconstruction includes sources plus the already-published
  // target on resume/final verification, so it needs headroom above one root.
  operationMaxEntries: 200_000,
  operationMaxTotalBytes: 10 * GiB,
  operationMaxSteps: 500_000,
  operationMaxMs: 5 * 60_000,
  minFreeBytes: 20 * GiB,
  publishBatchEntries: 256,
});

const FINAL14_DEFAULT_LIMITS: WorkspaceProjectRolloutProfileLimits = Object.freeze({
  perRootMaxEntries: 50_000,
  perRootMaxTotalBytes: 20 * GiB,
  perRootMaxSteps: 500_000,
  perRootMaxMs: 5 * 60_000,
  projectionMaxEntries: 50_000,
  projectionMaxTotalBytes: 8 * GiB,
  projectionMaxSteps: 500_000,
  projectionMaxMs: 5 * 60_000,
  operationMaxEntries: 200_000,
  // Reconstruction counts raw project + legacy sources and the growing
  // canonical target before deduplication. Default's measured 10.2 GiB plan
  // therefore needs headroom above 2x the published plan during resume/final
  // verification; the independent 20 GiB free-disk floor remains unchanged.
  operationMaxTotalBytes: 40 * GiB,
  operationMaxSteps: 2_000_000,
  operationMaxMs: 15 * 60_000,
  minFreeBytes: 20 * GiB,
  publishBatchEntries: 256,
});

export const DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE: WorkspaceProjectRolloutProfile = Object.freeze({
  id: "default-v1",
  canonicalLegacyIgnore: false,
  legacyDestination: "merge_root",
  deduplicateLegacyFiles: false,
});

export const FINAL13_ORDINARY_WORKSPACE_PROJECT_ROLLOUT_PROFILE: WorkspaceProjectRolloutProfile = Object.freeze({
  id: "final13-ordinary-v1",
  canonicalLegacyIgnore: false,
  legacyDestination: "merge_root",
  deduplicateLegacyFiles: false,
  limits: FINAL13_ORDINARY_LIMITS,
});

export const FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE: WorkspaceProjectRolloutProfile = Object.freeze({
  id: "final14-large-v1",
  canonicalLegacyIgnore: true,
  legacyDestination: "merge_root",
  deduplicateLegacyFiles: true,
  limits: FINAL14_LARGE_LIMITS,
});

export const FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE: WorkspaceProjectRolloutProfile = Object.freeze({
  id: "final14-default-v1",
  canonicalLegacyIgnore: true,
  legacyDestination: "task_namespace",
  deduplicateLegacyFiles: true,
  limits: FINAL14_DEFAULT_LIMITS,
});

/** Unknown/manual cohorts retain the byte-compatible historical behavior. */
export function resolveWorkspaceProjectRolloutProfile(
  cohortKey: string | null | undefined,
): WorkspaceProjectRolloutProfile {
  if (cohortKey === WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1) {
    return FINAL13_ORDINARY_WORKSPACE_PROJECT_ROLLOUT_PROFILE;
  }
  if (cohortKey === WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1) {
    return FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE;
  }
  if (cohortKey === WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1) {
    return FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE;
  }
  return DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE;
}
