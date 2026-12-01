import { describe, expect, test } from "bun:test";
import { createCloudRunnerLaneBoot } from "../runner-lane-boot.ts";

describe("open-source cloud runner lane boot", () => {
  test("exposes the core-read lane surface with the cloud runner configured off", async () => {
    const { lane } = createCloudRunnerLaneBoot({
      config: { runnerHubUrl: null, runnerHubInternalPort: null },
      pool: {} as never,
      tokenStore: {} as never,
    });

    expect(lane.isConfigured()).toBe(false);
    expect(lane.wakeProjectRuntime("project-1")).toBeUndefined();
    expect(typeof lane.retireServer).toBe("function");
    await expect(lane.retireProjectRunners("project-1")).resolves.toBe(false);
  });
});
