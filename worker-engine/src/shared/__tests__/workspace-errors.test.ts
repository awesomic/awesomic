import { describe, expect, test } from "bun:test";
import { WORKSPACE_ROLLOUT_MAX_ENTRIES } from "@/workspace-rollout/workspace-project-files-projection.ts";
import { ProjectWorkspaceFolderLimitExceededError, WorkerError } from "../errors.ts";

describe("workspace errors", () => {
  test("the project folder cap has a typed code and an actionable user message", () => {
    const error = new ProjectWorkspaceFolderLimitExceededError(WORKSPACE_ROLLOUT_MAX_ENTRIES);

    expect(error).toBeInstanceOf(WorkerError);
    expect(error.code).toBe("PROJECT_WORKSPACE_FOLDER_LIMIT_EXCEEDED");
    expect(error.message).toBe(
      `This project has more than ${WORKSPACE_ROLLOUT_MAX_ENTRIES.toLocaleString("en-US")} folders. Add the folders you don't need to \`ignore\` in \`somic.runtime.json\`.`,
    );
  });
});
