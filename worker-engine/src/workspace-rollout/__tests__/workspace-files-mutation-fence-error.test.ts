import { describe, expect, test } from "bun:test";
import {
  PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_CODE,
  PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_MESSAGE,
  projectWorkspaceFilesMutationFenceError,
} from "../workspace-project-rollout-state.ts";

describe("projectWorkspaceFilesMutationFenceError", () => {
  test("translates the raw rollout fence into a typed refusal", () => {
    // The trigger raises with the fence name as its whole message, so an agent
    // file mutation on a shared-workspace project surfaced that bare string.
    const translated = projectWorkspaceFilesMutationFenceError(
      new Error("PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED"),
    );
    expect(translated?.code).toBe(PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_CODE);
    expect(translated?.message).toBe(PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_MESSAGE);
    expect(translated?.statusCode).toBe(409);
  });

  test("translates a driver-wrapped fence error", () => {
    expect(
      projectWorkspaceFilesMutationFenceError(new Error("error: PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED")),
    ).not.toBeNull();
    expect(projectWorkspaceFilesMutationFenceError("PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED")).not.toBeNull();
  });

  test("leaves every other failure untouched", () => {
    expect(projectWorkspaceFilesMutationFenceError(new Error("connection terminated"))).toBeNull();
    expect(projectWorkspaceFilesMutationFenceError(new Error("PROJECT_FILE_PROJECT_TRANSFER_FORBIDDEN"))).toBeNull();
    expect(projectWorkspaceFilesMutationFenceError(null)).toBeNull();
  });
});
