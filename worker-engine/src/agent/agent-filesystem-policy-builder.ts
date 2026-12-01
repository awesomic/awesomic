import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
  type AgentProjectAndContextFilesystemPolicy,
  type AgentTaskFilesystemPolicy,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
  parseAgentFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import {
  parseRunnerFilesystemTemporaryRoot,
  runnerFilesystemChildRoots,
  runnerFilesystemTemporaryRoot,
} from "@/runtime/runner-filesystem-policy.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface BuildAgentTurnFilesystemPolicyInput {
  workspaceModelEnabled: boolean;
  taskId: string;
  projectId?: string;
  projectRoot?: string;
  contextRoot?: string;
  taskRoot?: string;
  sessionId: string;
  runtimeReadExecuteRoots: readonly string[];
  authReadRoots: readonly string[];
}

export interface IsolatedChildFilesystemPolicy {
  childId: string;
  policy: AgentProjectAndContextFilesystemPolicy;
}

function immutablePolicy(policy: AgentFilesystemPolicy): AgentFilesystemPolicy {
  return Object.freeze({
    ...policy,
    runtimeReadExecuteRoots: Object.freeze([...policy.runtimeReadExecuteRoots]),
    authReadRoots: Object.freeze([...policy.authReadRoots]),
  });
}

function runtimeWorkspaceRoot(projectRoot: string, projectId: string): string {
  if (!UUID_PATTERN.test(projectId)) throw new Error("agent filesystem project authority is invalid");
  const workspaceRoot = posix.dirname(posix.dirname(posix.dirname(projectRoot)));
  if (projectRoot !== posix.join(workspaceRoot, "artifacts", "projects", projectId)) {
    throw new Error("agent filesystem project root does not match its trusted project authority");
  }
  return workspaceRoot;
}

function runtimeTaskWorkspaceRoot(taskRoot: string, taskId: string): string {
  if (!UUID_PATTERN.test(taskId)) throw new Error("agent filesystem task authority is invalid");
  const workspaceRoot = posix.dirname(posix.dirname(taskRoot));
  if (taskRoot !== posix.join(workspaceRoot, "artifacts", taskId)) {
    throw new Error("agent filesystem task root does not match its trusted task authority");
  }
  return workspaceRoot;
}

export function buildAgentTurnFilesystemPolicy(
  input: BuildAgentTurnFilesystemPolicyInput,
): AgentProjectAndContextFilesystemPolicy | AgentTaskFilesystemPolicy {
  if (!input.workspaceModelEnabled) {
    if (!input.taskRoot) throw new Error("legacy task filesystem authority is incomplete");
    const workspaceRoot = runtimeTaskWorkspaceRoot(input.taskRoot, input.taskId);
    return immutablePolicy(
      parseAgentFilesystemPolicy({
        version: AGENT_FILESYSTEM_POLICY_VERSION,
        kind: AGENT_TASK_FILESYSTEM_POLICY,
        taskId: input.taskId,
        taskRoot: input.taskRoot,
        temporaryRoot: runnerFilesystemTemporaryRoot(workspaceRoot, input.sessionId),
        runtimeReadExecuteRoots: [...input.runtimeReadExecuteRoots],
        authReadRoots: [...input.authReadRoots],
      }),
    ) as AgentTaskFilesystemPolicy;
  }
  if (!input.projectId || !input.projectRoot || !input.contextRoot) {
    throw new Error("shared project agent filesystem authority is incomplete");
  }
  const workspaceRoot = runtimeWorkspaceRoot(input.projectRoot, input.projectId);
  return immutablePolicy(
    parseAgentFilesystemPolicy({
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      projectRoot: input.projectRoot,
      contextRoot: input.contextRoot,
      temporaryRoot: runnerFilesystemTemporaryRoot(workspaceRoot, input.sessionId),
      runtimeReadExecuteRoots: [...input.runtimeReadExecuteRoots],
      authReadRoots: [...input.authReadRoots],
    }),
  ) as AgentProjectAndContextFilesystemPolicy;
}

export function buildIsolatedChildFilesystemPolicy(
  parentInput: AgentFilesystemPolicy,
  createChildId: () => string = randomUUID,
): IsolatedChildFilesystemPolicy {
  const parent = parseAgentFilesystemPolicy(parentInput);
  if (parent.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY || parent.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) {
    throw new Error("isolated Fusion children require agent filesystem authority");
  }
  const authorityId = parent.kind === AGENT_TASK_FILESYSTEM_POLICY ? parent.taskId : posix.basename(parent.projectRoot);
  const workspaceRoot =
    parent.kind === AGENT_TASK_FILESYSTEM_POLICY
      ? runtimeTaskWorkspaceRoot(parent.taskRoot, parent.taskId)
      : runtimeWorkspaceRoot(parent.projectRoot, authorityId);
  const sessionId = parseRunnerFilesystemTemporaryRoot(parent.temporaryRoot, workspaceRoot);
  const childId = createChildId();
  if (!UUID_PATTERN.test(childId)) {
    throw new Error("isolated Fusion child identity must be a UUID");
  }
  const roots = runnerFilesystemChildRoots(workspaceRoot, authorityId, sessionId, childId);
  const policy = immutablePolicy(
    parseAgentFilesystemPolicy({
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      ...roots,
      runtimeReadExecuteRoots: [...parent.runtimeReadExecuteRoots],
      authReadRoots: [],
    }),
  ) as AgentProjectAndContextFilesystemPolicy;
  return { childId, policy };
}

export function withAgentFilesystemAuthReadRoots(
  policyInput: AgentFilesystemPolicy,
  authReadRoots: readonly string[],
): AgentFilesystemPolicy {
  const policy = parseAgentFilesystemPolicy(policyInput);
  if (policy.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) {
    throw new Error("provider auth requires agent filesystem authority");
  }
  return immutablePolicy(
    parseAgentFilesystemPolicy({
      ...policy,
      authReadRoots: [...authReadRoots],
    }),
  );
}

/**
 * A `run_agent` sub-agent that works in its parent's canonical project tree.
 * It keeps the parent's project root, but gets its OWN UUID-scoped context and
 * temporary roots (the Fusion child layout) and no provider-auth roots, so the
 * parent's chat context (provider state, MCP config, Studio tool credentials)
 * and the parent's turn temp stay outside its authority. A legacy task-mode
 * parent has no separable context, so it is refused (fail closed).
 */
export function buildSharedTreeChildFilesystemPolicy(
  parentInput: AgentFilesystemPolicy,
  createChildId: () => string = randomUUID,
): IsolatedChildFilesystemPolicy {
  const parent = parseAgentFilesystemPolicy(parentInput);
  if (parent.kind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY) {
    throw new Error("a sub-agent in the shared project tree requires project-and-context authority");
  }
  const projectId = posix.basename(parent.projectRoot);
  const workspaceRoot = runtimeWorkspaceRoot(parent.projectRoot, projectId);
  const sessionId = parseRunnerFilesystemTemporaryRoot(parent.temporaryRoot, workspaceRoot);
  const childId = createChildId();
  if (!UUID_PATTERN.test(childId)) throw new Error("shared-tree child identity must be a UUID");
  const roots = runnerFilesystemChildRoots(workspaceRoot, projectId, sessionId, childId);
  const policy = immutablePolicy(
    parseAgentFilesystemPolicy({
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      projectRoot: parent.projectRoot,
      contextRoot: roots.contextRoot,
      temporaryRoot: roots.temporaryRoot,
      runtimeReadExecuteRoots: [...parent.runtimeReadExecuteRoots],
      authReadRoots: [],
    }),
  ) as AgentProjectAndContextFilesystemPolicy;
  return { childId, policy };
}
