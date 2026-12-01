import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  FINAL13_ORDINARY_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  resolveWorkspaceProjectRolloutProfile,
  WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1,
  WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1,
  WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1,
} from "../workspace-project-rollout-profile.ts";

describe("workspace project rollout profiles", () => {
  test("unknown, manual, and absent cohorts retain the historical default", () => {
    for (const cohort of [undefined, null, "manual", "future-profile"]) {
      expect(resolveWorkspaceProjectRolloutProfile(cohort)).toBe(DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE);
    }
  });

  test("resolves only the two exact versioned final-14 cohort keys", () => {
    expect(resolveWorkspaceProjectRolloutProfile(WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1)).toBe(
      FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
    expect(resolveWorkspaceProjectRolloutProfile(WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1)).toBe(
      FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
    expect(resolveWorkspaceProjectRolloutProfile(`${WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1}-2`)).toBe(
      DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
  });

  test("the exact final-13 ordinary cohort adds safety limits without changing merge behavior", () => {
    expect(resolveWorkspaceProjectRolloutProfile(WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1)).toBe(
      FINAL13_ORDINARY_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
    expect(resolveWorkspaceProjectRolloutProfile(`${WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1}-2`)).toBe(
      DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
    expect(FINAL13_ORDINARY_WORKSPACE_PROJECT_ROLLOUT_PROFILE).toMatchObject({
      canonicalLegacyIgnore: false,
      legacyDestination: "merge_root",
      deduplicateLegacyFiles: false,
      limits: {
        perRootMaxEntries: 20_000,
        perRootMaxTotalBytes: 2 * 1024 ** 3,
        projectionMaxEntries: 20_000,
        projectionMaxTotalBytes: 2 * 1024 ** 3,
        operationMaxEntries: 20_000,
        operationMaxTotalBytes: 2 * 1024 ** 3,
        minFreeBytes: 20 * 1024 ** 3,
        publishBatchEntries: 256,
      },
    });
  });

  test("keeps defaults unbounded by cohort overrides and sizes only final-14 measured cohorts", () => {
    expect(DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE.limits).toBeUndefined();
    expect(FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE.limits).toMatchObject({
      perRootMaxEntries: 50_000,
      operationMaxEntries: 200_000,
      minFreeBytes: 20 * 1024 * 1024 * 1024,
    });
    expect(FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE.limits).toMatchObject({
      perRootMaxEntries: 50_000,
      projectionMaxEntries: 50_000,
      operationMaxEntries: 200_000,
      operationMaxTotalBytes: 40 * 1024 * 1024 * 1024,
      minFreeBytes: 20 * 1024 * 1024 * 1024,
    });
  });
});
