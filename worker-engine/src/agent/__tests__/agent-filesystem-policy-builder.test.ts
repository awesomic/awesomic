import { describe, expect, test } from "bun:test";
import { RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS } from "../../runtime/runner-filesystem-policy.ts";
import {
  buildAgentTurnFilesystemPolicy,
  buildIsolatedChildFilesystemPolicy,
} from "../agent-filesystem-policy-builder.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CHILD_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const TASK_ID = "44444444-4444-4444-8444-444444444444";
const PROJECT_ROOT = `/workspace/artifacts/projects/${PROJECT_ID}`;
const CONTEXT_ROOT = `/workspace/artifacts/.somic-chat-contexts/${PROJECT_ID}/chat-a`;
const TASK_ROOT = `/workspace/artifacts/${TASK_ID}`;
const CHILD_ROOT = `/workspace/artifacts/.somic-agent-children/${PROJECT_ID}/${SESSION_ID}/${CHILD_ID}`;

describe("agent filesystem policy builder", () => {
  test("builds a task-scoped legacy policy from the durable task workspace", () => {
    expect(
      buildAgentTurnFilesystemPolicy({
        workspaceModelEnabled: false,
        taskId: TASK_ID,
        taskRoot: TASK_ROOT,
        sessionId: SESSION_ID,
        runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
        authReadRoots: [],
      }),
    ).toEqual({
      version: 1,
      kind: "agent_task_v1",
      taskId: TASK_ID,
      taskRoot: TASK_ROOT,
      temporaryRoot: `/workspace/artifacts/.somic-agent-turns/${SESSION_ID}`,
      runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
      authReadRoots: [],
    });
  });

  test("builds the canonical trusted root policy without accepting path fragments from providers", () => {
    expect(
      buildAgentTurnFilesystemPolicy({
        workspaceModelEnabled: true,
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        projectRoot: PROJECT_ROOT,
        contextRoot: CONTEXT_ROOT,
        sessionId: SESSION_ID,
        runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
        authReadRoots: ["/run/somic-provider-auth/readonly"],
      }),
    ).toEqual({
      version: 1,
      kind: "agent_project_and_context_v1",
      projectRoot: PROJECT_ROOT,
      contextRoot: CONTEXT_ROOT,
      temporaryRoot: `/workspace/artifacts/.somic-agent-turns/${SESSION_ID}`,
      runtimeReadExecuteRoots: [
        "/bin",
        "/usr",
        "/lib",
        "/lib64",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/nsswitch.conf",
        "/etc/ssl/certs",
        "/opt/awesomic",
      ],
      authReadRoots: ["/run/somic-provider-auth/readonly"],
    });
  });

  test("rejects a legacy caller root that is not exactly artifacts/taskId", () => {
    expect(() =>
      buildAgentTurnFilesystemPolicy({
        workspaceModelEnabled: false,
        taskId: TASK_ID,
        taskRoot: `/workspace/artifacts/${PROJECT_ID}`,
        sessionId: SESSION_ID,
        runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
        authReadRoots: [],
      }),
    ).toThrow("task root");
  });

  test("derives unique auth-free child project, context, and temp roots from a server UUID", () => {
    const parent = buildAgentTurnFilesystemPolicy({
      workspaceModelEnabled: true,
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      projectRoot: PROJECT_ROOT,
      contextRoot: CONTEXT_ROOT,
      sessionId: SESSION_ID,
      runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
      authReadRoots: ["/run/somic-provider-auth/readonly"],
    });
    if (!parent) throw new Error("expected root policy");

    const child = buildIsolatedChildFilesystemPolicy(parent, () => CHILD_ID);

    expect(child).toEqual({
      childId: CHILD_ID,
      policy: {
        version: 1,
        kind: "agent_project_and_context_v1",
        projectRoot: `${CHILD_ROOT}/project`,
        contextRoot: `${CHILD_ROOT}/context`,
        temporaryRoot: `${CHILD_ROOT}/temporary`,
        runtimeReadExecuteRoots: [
          "/bin",
          "/usr",
          "/lib",
          "/lib64",
          "/etc/resolv.conf",
          "/etc/hosts",
          "/etc/nsswitch.conf",
          "/etc/ssl/certs",
          "/opt/awesomic",
        ],
        authReadRoots: [],
      },
    });
  });

  test("derives a task-keyed auth-free child for a legacy Fusion turn", () => {
    const parent = buildAgentTurnFilesystemPolicy({
      workspaceModelEnabled: false,
      taskId: TASK_ID,
      taskRoot: TASK_ROOT,
      sessionId: SESSION_ID,
      runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
      authReadRoots: ["/runtime/auth/root"],
    });

    expect(buildIsolatedChildFilesystemPolicy(parent, () => CHILD_ID)).toEqual({
      childId: CHILD_ID,
      policy: {
        version: 1,
        kind: "agent_project_and_context_v1",
        projectRoot: `/workspace/artifacts/.somic-agent-children/${TASK_ID}/${SESSION_ID}/${CHILD_ID}/project`,
        contextRoot: `/workspace/artifacts/.somic-agent-children/${TASK_ID}/${SESSION_ID}/${CHILD_ID}/context`,
        temporaryRoot: `/workspace/artifacts/.somic-agent-children/${TASK_ID}/${SESSION_ID}/${CHILD_ID}/temporary`,
        runtimeReadExecuteRoots: RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
        authReadRoots: [],
      },
    });
  });
});
