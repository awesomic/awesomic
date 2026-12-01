/**
 * A `run_agent` sub-agent in its parent's project tree: it writes the project,
 * but its filesystem authority never reaches the parent's chat context (provider
 * state, MCP config, Studio tool credentials), the parent's turn temp, or any
 * provider-auth root — on every runtime that enforces the policy (Landlock on the
 * host and DigitalOcean, per-chat Linux users on Vercel).
 */

import { describe, expect, test } from "bun:test";
import { buildSharedTreeChildFilesystemPolicy } from "@/agent/agent-filesystem-policy-builder.ts";
import { AGENT_FILESYSTEM_POLICY_VERSION, type AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import {
  parseRunnerFilesystemPolicy,
  runnerFilesystemPolicyTemporaryRootKind,
  runnerFilesystemTemporaryRoot,
} from "@/runtime/runner-filesystem-policy.ts";
import { vercelChatPrincipalForPolicy, vercelChatUserForSession } from "@/sandbox/backends/vercel-chat-principal.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sessionId = "33333333-3333-4333-8333-333333333333";
const childId = "22222222-2222-4222-8222-222222222222";
const generation = "44444444-4444-4444-8444-444444444444";
const workspaceRoot = "/workspace";
const projectRoot = `${workspaceRoot}/artifacts/projects/${projectId}`;
const parentContextRoot = `${workspaceRoot}/artifacts/.somic-chat-contexts/${projectId}/chat-a`;
const parentTemporaryRoot = runnerFilesystemTemporaryRoot(workspaceRoot, sessionId);
const parentAuthRoot = `/tmp/awesomic-provider-auth/${sessionId}/${generation}`;
const childRoot = `${workspaceRoot}/artifacts/.somic-agent-children/${projectId}/${sessionId}/${childId}`;

const parent = {
  version: AGENT_FILESYSTEM_POLICY_VERSION,
  kind: "agent_project_and_context_v1" as const,
  projectRoot,
  contextRoot: parentContextRoot,
  temporaryRoot: parentTemporaryRoot,
  runtimeReadExecuteRoots: ["/bin", "/usr", "/lib", "/opt/awesomic"],
  // A personal-subscription root's materialized credential.
  authReadRoots: [parentAuthRoot],
};
const authority = {
  projectId,
  taskId: "77777777-7777-4777-8777-777777777777",
  workspaceModelEnabled: true,
  sessionId,
  contextSlug: "chat-a",
  authMaterializationGenerations: [generation],
};

function child(): AgentFilesystemPolicy {
  return buildSharedTreeChildFilesystemPolicy(parent, () => childId).policy;
}

function allRoots(policy: AgentFilesystemPolicy): string[] {
  return Object.values(policy).flatMap((value) =>
    typeof value === "string" ? [value] : Array.isArray(value) ? value : [],
  );
}

describe("shared-tree sub-agent filesystem authority", () => {
  test("keeps the project, gets its own context and temp, and no auth root even on a personal-subscription turn", () => {
    expect(child()).toEqual({
      ...parent,
      contextRoot: `${childRoot}/context`,
      temporaryRoot: `${childRoot}/temporary`,
      authReadRoots: [],
    });
    for (const parentPrivate of [parentContextRoot, parentTemporaryRoot, parentAuthRoot]) {
      expect(allRoots(child()).some((root) => root === parentPrivate || root.startsWith(`${parentPrivate}/`))).toBe(
        false,
      );
    }
  });

  test("a legacy task-mode parent has no separable context, so a shared-tree child is refused", () => {
    expect(() =>
      buildSharedTreeChildFilesystemPolicy({
        version: AGENT_FILESYSTEM_POLICY_VERSION,
        kind: "agent_task_v1",
        taskId: authority.taskId,
        taskRoot: `${workspaceRoot}/artifacts/${authority.taskId}`,
        temporaryRoot: parentTemporaryRoot,
        runtimeReadExecuteRoots: ["/bin"],
        authReadRoots: [],
      }),
    ).toThrow("requires project-and-context authority");
  });

  test("runners classify it and admit it only for its own session, in the project root", () => {
    expect(runnerFilesystemPolicyTemporaryRootKind(child(), workspaceRoot)).toBe("shared_child");
    expect(runnerFilesystemPolicyTemporaryRootKind(parent, workspaceRoot)).toBe("turn");
    expect(parseRunnerFilesystemPolicy(child(), projectRoot, workspaceRoot, authority)).toEqual(child());
    expect(() =>
      parseRunnerFilesystemPolicy(child(), projectRoot, workspaceRoot, {
        ...authority,
        sessionId: "55555555-5555-4555-8555-555555555555",
      }),
    ).toThrow("AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE");
    expect(() => parseRunnerFilesystemPolicy(child(), `${childRoot}/context`, workspaceRoot, authority)).toThrow(
      "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE",
    );
    // Smuggling an auth root back in is not a shared-tree child and fails the turn checks.
    expect(() =>
      parseRunnerFilesystemPolicy(
        { ...child(), authReadRoots: [parentAuthRoot] },
        projectRoot,
        workspaceRoot,
        authority,
      ),
    ).toThrow("AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE");
  });

  test("on Vercel it runs as its own user in the project group, never as the parent chat", () => {
    const principal = vercelChatPrincipalForPolicy(child());
    const parentPrincipal = vercelChatPrincipalForPolicy(parent);
    expect(principal.uid).not.toBe(parentPrincipal.uid);
    expect(principal.uid).not.toBe(vercelChatUserForSession(sessionId).uid);
    expect(principal.projectGid).toBe(parentPrincipal.projectGid);
    expect(principal.sharedRoot).toBe(projectRoot);
    expect(principal.privateRoots).toEqual([`${childRoot}/context`, `${childRoot}/temporary`]);
    expect(principal.privateRootsIfPresent).toEqual([]);
    expect(principal.cgroup.startsWith(`${parentPrincipal.cgroup}/`)).toBe(true);
  });
});
