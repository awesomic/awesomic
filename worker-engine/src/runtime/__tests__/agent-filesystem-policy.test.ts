import { describe, expect, test } from "bun:test";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
  buildFilesystemConfinementArgv,
  parseAgentFilesystemPolicy,
  SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS,
  SOMIC_FS_CONFINEMENT_SOURCE_SHA256,
  SOMIC_FS_CONFINEMENT_VERSION,
} from "../agent-filesystem-policy.ts";

const nativeSourcePath = new URL("../../../native/fs-confinement/somic-fs-confinement.c", import.meta.url);

const agentPolicy = {
  version: AGENT_FILESYSTEM_POLICY_VERSION,
  kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  projectRoot: "/srv/somic/projects/project-a",
  contextRoot: "/srv/somic/.somic-chat-contexts/project-a/chat-a",
  temporaryRoot: "/srv/somic/.somic-turn-tmp/turn-a",
  runtimeReadExecuteRoots: ["/usr", "/opt/somic/runtime"],
  authReadRoots: ["/run/somic-auth/task-a"],
} as const;

describe("parseAgentFilesystemPolicy", () => {
  test("parses both exact named policy shapes", () => {
    expect(parseAgentFilesystemPolicy(agentPolicy)).toEqual(agentPolicy);

    const appPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
      projectRoot: "/srv/somic/projects/project-a",
      temporaryRoot: "/srv/somic/.somic-app-tmp/app-a",
      runtimeReadExecuteRoots: ["/usr", "/opt/somic/runtime"],
      authReadRoots: [],
    } as const;
    expect(parseAgentFilesystemPolicy(appPolicy)).toEqual(appPolicy);
    expect(() => parseAgentFilesystemPolicy({ ...appPolicy, authReadRoots: ["/run/somic-auth/task-a"] })).toThrow(
      "app policies forbid provider auth roots",
    );
  });

  test("parses only the exact task-scoped legacy shape", () => {
    const taskPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_TASK_FILESYSTEM_POLICY,
      taskId: "11111111-1111-4111-8111-111111111111",
      taskRoot: "/srv/somic/artifacts/11111111-1111-4111-8111-111111111111",
      temporaryRoot: "/srv/somic/artifacts/.somic-agent-turns/33333333-3333-4333-8333-333333333333",
      runtimeReadExecuteRoots: ["/usr", "/opt/somic/runtime"],
      authReadRoots: ["/run/somic-auth/task-a"],
    } as const;
    expect(parseAgentFilesystemPolicy(taskPolicy)).toEqual(taskPolicy);
    expect(() => parseAgentFilesystemPolicy({ ...taskPolicy, projectRoot: taskPolicy.taskRoot })).toThrow(
      "filesystem policy fields",
    );
    expect(() => parseAgentFilesystemPolicy({ ...taskPolicy, taskId: "not-a-uuid" })).toThrow("taskId");
    expect(() => parseAgentFilesystemPolicy({ ...taskPolicy, taskRoot: `${taskPolicy.taskRoot}/` })).toThrow(
      "taskRoot",
    );
    expect(() => parseAgentFilesystemPolicy({ ...taskPolicy, taskId: "22222222-2222-4222-8222-222222222222" })).toThrow(
      "artifacts/taskId",
    );

    const appTaskPolicy = {
      ...taskPolicy,
      kind: APP_TASK_ONLY_FILESYSTEM_POLICY,
      temporaryRoot: "/srv/somic/artifacts/.somic-app-runtimes/33333333-3333-4333-8333-333333333333",
      authReadRoots: [],
    } as const;
    expect(parseAgentFilesystemPolicy(appTaskPolicy)).toEqual(appTaskPolicy);
  });

  test("rejects unknown, incomplete, and extra fields", () => {
    expect(() => parseAgentFilesystemPolicy({ ...agentPolicy, kind: "agent_unconfined_v1" })).toThrow(
      "filesystem policy kind",
    );
    expect(() => {
      const { contextRoot: _, ...missingContext } = agentPolicy;
      parseAgentFilesystemPolicy(missingContext);
    }).toThrow("contextRoot");
    expect(() => parseAgentFilesystemPolicy({ ...agentPolicy, fallbackToUnconfined: true })).toThrow(
      "filesystem policy fields",
    );
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
      }),
    ).toThrow("filesystem policy fields");
  });

  test("requires canonical absolute non-root paths", () => {
    for (const projectRoot of ["relative/project", "/", "/srv/somic/../escape", "/srv/somic/project/"]) {
      expect(() => parseAgentFilesystemPolicy({ ...agentPolicy, projectRoot })).toThrow("projectRoot");
    }
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        runtimeReadExecuteRoots: ["/usr", "/usr/"],
      }),
    ).toThrow("runtimeReadExecuteRoots");
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        authReadRoots: ["/run/somic-auth/task-a\u0000/escape"],
      }),
    ).toThrow("authReadRoots");
  });

  test("rejects overlapping mutable roots and read roots that expose them", () => {
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        contextRoot: `${agentPolicy.projectRoot}/.context/chat-a`,
      }),
    ).toThrow("mutable roots");
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        runtimeReadExecuteRoots: ["/srv/somic"],
      }),
    ).toThrow("read roots");
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        authReadRoots: [`${agentPolicy.contextRoot}/auth`],
      }),
    ).toThrow("read roots");
  });

  test("bounds and deduplicates caller-supplied root lists by rejecting them", () => {
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        runtimeReadExecuteRoots: ["/usr", "/usr"],
      }),
    ).toThrow("duplicate");
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        runtimeReadExecuteRoots: Array.from({ length: 25 }, (_, index) => `/opt/runtime-${index}`),
      }),
    ).toThrow("at most 24");
    expect(() =>
      parseAgentFilesystemPolicy({
        ...agentPolicy,
        authReadRoots: Array.from({ length: 9 }, (_, index) => `/run/auth-${index}`),
      }),
    ).toThrow("at most 8");
  });
});

describe("buildFilesystemConfinementArgv", () => {
  test("refuses more runtime roots than the image's helper takes, after a runner resolved them", () => {
    const roots = Array.from(
      { length: SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS + 1 },
      (_, index) => `/opt/runtime-${index}`,
    );
    expect(
      parseAgentFilesystemPolicy({ ...agentPolicy, runtimeReadExecuteRoots: roots }).runtimeReadExecuteRoots,
    ).toEqual(roots);
    expect(() =>
      buildFilesystemConfinementArgv({ ...agentPolicy, runtimeReadExecuteRoots: roots }, "/bin/true", []),
    ).toThrow(`at most ${SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS}`);
    expect(
      buildFilesystemConfinementArgv(
        { ...agentPolicy, runtimeReadExecuteRoots: roots.slice(0, SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS) },
        "/bin/true",
        [],
      ).filter((argument) => argument === "--runtime-read-exec-root"),
    ).toHaveLength(SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS);
  });

  test("serializes agent roots without a shell or fallback token", () => {
    const result = buildFilesystemConfinementArgv(agentPolicy, "/bin/sh", ["-c", "printf '%s' \"$HOME\""]);
    expect(result).toEqual([
      "--policy",
      AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      "--project-root",
      agentPolicy.projectRoot,
      "--context-root",
      agentPolicy.contextRoot,
      "--temporary-root",
      agentPolicy.temporaryRoot,
      "--runtime-read-exec-root",
      "/usr",
      "--runtime-read-exec-root",
      "/opt/somic/runtime",
      "--auth-read-root",
      "/run/somic-auth/task-a",
      "--",
      "/bin/sh",
      "-c",
      "printf '%s' \"$HOME\"",
    ]);
    expect(result).not.toContain("fallback");
  });

  test("serializes a legacy task root with no project-root alias", () => {
    const taskPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_TASK_FILESYSTEM_POLICY,
      taskId: "11111111-1111-4111-8111-111111111111",
      taskRoot: "/srv/somic/artifacts/11111111-1111-4111-8111-111111111111",
      temporaryRoot: "/srv/somic/artifacts/.somic-agent-turns/33333333-3333-4333-8333-333333333333",
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    } as const;
    expect(buildFilesystemConfinementArgv(taskPolicy, "/bin/true", [])).toContain("--workspace-root");
    expect(buildFilesystemConfinementArgv(taskPolicy, "/bin/true", [])).not.toContain("--project-root");

    const appTaskPolicy = {
      ...taskPolicy,
      kind: APP_TASK_ONLY_FILESYSTEM_POLICY,
      temporaryRoot: "/srv/somic/artifacts/.somic-app-runtimes/33333333-3333-4333-8333-333333333333",
    } as const;
    const appArgs = buildFilesystemConfinementArgv(appTaskPolicy, "/bin/true", []);
    expect(appArgs).toContain("--workspace-root");
    expect(appArgs).not.toContain("--project-root");
  });

  test("rejects an empty command before launcher execution", () => {
    expect(() => buildFilesystemConfinementArgv(agentPolicy, "", [])).toThrow("command");
  });
});

test("native launcher version and source digest stay pinned to the typed policy contract", async () => {
  const source = await Bun.file(nativeSourcePath).arrayBuffer();
  const digest = new Bun.CryptoHasher("sha256").update(source).digest("hex");
  expect(digest).toBe(SOMIC_FS_CONFINEMENT_SOURCE_SHA256);
  expect(new TextDecoder().decode(source)).toContain(
    `#define SOMIC_FS_CONFINEMENT_VERSION "${SOMIC_FS_CONFINEMENT_VERSION}"`,
  );
  expect(new TextDecoder().decode(source)).toContain(
    `#define SOMIC_MAX_RUNTIME_ROOTS ${SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS}\n`,
  );
});
