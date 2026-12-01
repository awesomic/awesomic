import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import type { WorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { ProviderProcessGeneration, ProviderProcessGenerationReceipt } from "@/sandbox/backend.ts";
import { createTurnProviderProcessScope } from "../turn-provider-process-scope.ts";

function fakeGeneration(drain: () => Promise<ProviderProcessGenerationReceipt>) {
  let drains = 0;
  const generation = {
    runCommandDetached: async () => {
      throw new Error("unused");
    },
    drain: () => {
      drains += 1;
      return drain();
    },
    accepts: () => true,
  } as unknown as ProviderProcessGeneration;
  return { generation, drains: () => drains };
}

describe("turn provider process scope", () => {
  it("has nothing to drain and no launch options before a generation is adopted", async () => {
    const scope = createTurnProviderProcessScope();
    expect(scope.drainPending).toBe(false);
    expect(scope.launchOptions()).toEqual({});
    expect(await scope.drain()).toBeNull();
  });

  it("drains an adopted generation once and keeps its receipt", async () => {
    const receipt = Object.freeze({ state: "empty" as const });
    const { generation, drains } = fakeGeneration(async () => receipt);
    const scope = createTurnProviderProcessScope();
    scope.adopt(generation);
    expect(scope.launchOptions()).toEqual({ providerProcessGeneration: generation });
    expect(scope.drainPending).toBe(true);
    expect(await scope.drain()).toBe(receipt);
    expect(await scope.drain()).toBe(receipt);
    expect(drains()).toBe(1);
    expect(scope.drainPending).toBe(false);
    expect(scope.receipt).toBe(receipt);
  });

  it("treats a failed drain as unattested and never retries it", async () => {
    const { generation, drains } = fakeGeneration(async () => {
      throw new Error("indeterminate");
    });
    const scope = createTurnProviderProcessScope();
    scope.adopt(generation);
    expect(await scope.drain()).toBeNull();
    expect(await scope.drain()).toBeNull();
    expect(drains()).toBe(1);
    expect(scope.drainPending).toBe(true);
  });

  it("kills the chat's leftover processes once per turn, and a failure never fails the turn", async () => {
    const ended: unknown[] = [];
    const errors: unknown[] = [];
    const policy = { kind: "turn-policy" } as unknown as AgentFilesystemPolicy;
    const ignore: WorkspaceIgnoreRules = [{ kind: "name", pattern: "node_modules", directoryOnly: true }];
    let failing = true;
    const sandbox = {
      endChatTurn: async (
        sessionId: string,
        filesystemPolicy?: AgentFilesystemPolicy,
        rules?: WorkspaceIgnoreRules,
      ) => {
        ended.push([sessionId, filesystemPolicy, rules]);
        if (failing) throw new Error("kill timed out");
      },
    };
    const scope = createTurnProviderProcessScope();
    await scope.endChatProcesses(sandbox, "session-a", policy, ignore, (error) => errors.push(error));
    expect(errors).toHaveLength(1);
    // A failed kill is not kept: the cleanup path tries again, and a success is kept.
    failing = false;
    await scope.endChatProcesses(sandbox, "session-a", policy, ignore, (error) => errors.push(error));
    await scope.endChatProcesses(sandbox, "session-a", policy, ignore, (error) => errors.push(error));
    // The turn's policy and ignore rules travel along, so the turn end shares the
    // chat's project files and skips what Files never mirrors.
    expect(ended).toEqual([
      ["session-a", policy, ignore],
      ["session-a", policy, ignore],
    ]);
    expect(errors).toHaveLength(1);
    // A backend without per-chat process groups, or no sandbox at all, is a no-op.
    await createTurnProviderProcessScope().endChatProcesses({}, "session-a", undefined, [], () => undefined);
    await createTurnProviderProcessScope().endChatProcesses(null, "session-a", undefined, [], () => undefined);
  });
});

describe("agent worker turn end", () => {
  const source = readFileSync(new URL("../agent-worker.ts", import.meta.url), "utf8");
  const kill = "await endChatTurnProcesses();";

  it("kills the chat's background processes before the workspace pull on a settled turn", () => {
    const first = source.indexOf(kill);
    expect(first).toBeGreaterThan(source.indexOf("if (providerProcessScope.drainPending) {"));
    expect(first).toBeLessThan(source.indexOf("const pull = await pullTurnWorkspace({"));
  });

  it("hands the turn's chat policy to the turn end once the policy is built", () => {
    expect(source).toMatch(
      /endChatProcesses\(\s*acq\?\.sandbox,\s*sessionId,\s*chatTurnFilesystemPolicy,\s*chatTurnIgnore,/,
    );
    expect(source.indexOf("chatTurnFilesystemPolicy = initialFilesystemPolicy;")).toBeGreaterThan(
      source.indexOf("const initialFilesystemPolicy = preTurnErr"),
    );
  });

  it("hands a project VM's ignore rules to the turn end once its Drive turn starts", () => {
    expect(source.indexOf("chatTurnIgnore = projectDriveTurn.ignore;")).toBeGreaterThan(
      source.indexOf("projectDriveTurn = await startProjectDriveTurn({"),
    );
  });

  it("a failed kill prohibits the workspace pull and quarantines the lease", () => {
    const handler = source.slice(
      source.indexOf("const endChatTurnProcesses = () =>"),
      source.indexOf("let warmLeaseLifecyclePhase"),
    );
    expect(handler).toContain("workspacePullProhibited = true;");
    expect(handler).toContain("if (warmLeaseCheckout) workspaceBridgeLeaseQuarantineRequired = true;");
  });

  it("kills them again from the cleanup path a failed or paused turn takes, before the lease is parked", () => {
    const second = source.indexOf(kill, source.indexOf(kill) + kill.length);
    expect(second).toBeGreaterThan(0);
    expect(second).toBeLessThan(source.indexOf("await finishWarmLeaseTimeoutHandoff({"));
    expect(second).toBeLessThan(source.indexOf("const quarantineResult = await turnLeaseManager"));
    // Inside the turn's `finally`, which every ending (done, failed, Stop) runs.
    expect(second).toBeGreaterThan(source.indexOf("await cursorTurnLifecycle?.close()"));
  });
});
