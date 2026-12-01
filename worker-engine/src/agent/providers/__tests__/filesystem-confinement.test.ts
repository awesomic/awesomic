import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentFilesystemEnvironment,
  agentFilesystemSpawnCommand,
  hostAgentRuntimeReadExecuteRoots,
} from "../filesystem-confinement.ts";

describe("provider filesystem confinement helpers", () => {
  test("keeps flag-off argv and environment byte-compatible", () => {
    expect(agentFilesystemSpawnCommand(undefined, "codex", ["exec", "--json"])).toEqual(["codex", "exec", "--json"]);
    expect(agentFilesystemEnvironment(undefined)).toEqual({});
  });

  test("derives every generic writable process directory from the policy temp root", () => {
    const temporaryRoot = "/workspace/artifacts/.somic-agent-turns/33333333-3333-4333-8333-333333333333";
    const contextRoot = "/workspace/artifacts/.somic-chat-contexts/11111111-1111-4111-8111-111111111111/chat-a";
    expect(
      agentFilesystemEnvironment({
        version: 1,
        kind: "agent_project_and_context_v1",
        projectRoot: "/workspace/artifacts/projects/11111111-1111-4111-8111-111111111111",
        contextRoot,
        temporaryRoot,
        runtimeReadExecuteRoots: ["/usr"],
        authReadRoots: [],
      }),
    ).toEqual({
      HOME: temporaryRoot,
      SOMIC_WORKSPACE_APPS_FILE: `${contextRoot}/.somic/workspace-apps.json`,
      SOMIC_AGENT_CAPABILITY_ROOT: contextRoot,
      TMP: temporaryRoot,
      TMPDIR: temporaryRoot,
      TEMP: temporaryRoot,
    });
  });

  test("derives host process directories from a legacy task policy without project aliases", () => {
    const temporaryRoot = "/workspace/artifacts/.somic-agent-turns/33333333-3333-4333-8333-333333333333";
    const taskRoot = "/workspace/artifacts/11111111-1111-4111-8111-111111111111";
    expect(
      agentFilesystemEnvironment({
        version: 1,
        kind: "agent_task_v1",
        taskId: "11111111-1111-4111-8111-111111111111",
        taskRoot,
        temporaryRoot,
        runtimeReadExecuteRoots: ["/usr"],
        authReadRoots: [],
      }),
    ).toEqual({
      HOME: temporaryRoot,
      SOMIC_WORKSPACE_APPS_FILE: `${taskRoot}/.somic/workspace-apps.json`,
      SOMIC_AGENT_CAPABILITY_ROOT: taskRoot,
      TMP: temporaryRoot,
      TMPDIR: temporaryRoot,
      TEMP: temporaryRoot,
    });
  });

  test("does not advertise an agent capability root for app-only filesystem policy", () => {
    const env = agentFilesystemEnvironment({
      version: 1,
      kind: "app_project_only_v1",
      projectRoot: "/workspace/artifacts/projects/11111111-1111-4111-8111-111111111111",
      temporaryRoot: "/workspace/artifacts/.somic-app-turns/33333333-3333-4333-8333-333333333333",
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    });

    expect(env).not.toHaveProperty("SOMIC_AGENT_CAPABILITY_ROOT");
  });

  test("keeps host runtime roots canonical while omitting image-specific paths that do not exist", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-agent-runtime-roots-"));
    const systemRoot = join(root, "system");
    const systemFile = join(root, "resolver.conf");
    const dependencyStore = join(root, "dependency-store");
    const dependencyLink = join(root, "node_modules");
    await mkdir(systemRoot);
    await Bun.write(systemFile, "nameserver 127.0.0.1");
    await mkdir(dependencyStore);
    await symlink(dependencyStore, dependencyLink);

    try {
      expect(
        hostAgentRuntimeReadExecuteRoots({
          systemRoots: [systemRoot, systemFile, join(root, "missing")],
          dependencyRoots: [dependencyLink],
        }),
      ).toEqual([await realpath(systemRoot), await realpath(systemFile), await realpath(dependencyStore)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("collapses canonical usr-merged descendants into the broader host runtime root", async () => {
    const root = await mkdtemp(join(tmpdir(), "host-agent-runtime-usr-merged-"));
    const usrRoot = join(root, "usr");
    const usrBin = join(usrRoot, "bin");
    const binLink = join(root, "bin");
    await mkdir(usrBin, { recursive: true });
    await symlink(usrBin, binLink);

    try {
      expect(
        hostAgentRuntimeReadExecuteRoots({
          systemRoots: [binLink, usrRoot],
          dependencyRoots: [],
        }),
      ).toEqual([await realpath(usrRoot)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
