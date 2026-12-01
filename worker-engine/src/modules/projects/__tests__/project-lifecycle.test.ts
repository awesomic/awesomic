import { expect, spyOn, test } from "bun:test";
import { CLOUD_RUNNER_NAME } from "@/runtime/runtime-wire.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createProjectLifecycle } from "../application/project-lifecycle.ts";

test(`an ${CLOUD_RUNNER_NAME} archive-retirement rejection is contained and logged with the project id`, async () => {
  const projectId = "10000000-0000-4000-8000-000000000001";
  const lines: string[] = [];
  // The CI lanes run with LOG_LEVEL=error; this case asserts the warn line.
  const restoreLevel = overrideLogLevelForTest("warn");
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    const lifecycle = createProjectLifecycle({
      pool: {} as never,
      freeSubdomains: {} as never,
      retireCloudRunnerProjectRunners: async () => {
        throw new Error(`${CLOUD_RUNNER_NAME} delete refused`);
      },
    });

    await expect(lifecycle.retireProjectVm(projectId)).resolves.toBeUndefined();

    const entry = lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line.project_id);
    expect(entry).toMatchObject({
      level: "warn",
      component: "project-lifecycle",
      msg: `archived project ${CLOUD_RUNNER_NAME} retirement failed; the lifecycle sweep retries`,
      project_id: projectId,
    });
    expect(entry?.error).toContain(`${CLOUD_RUNNER_NAME} delete refused`);
  } finally {
    stderr.mockRestore();
    restoreLevel();
  }
});
