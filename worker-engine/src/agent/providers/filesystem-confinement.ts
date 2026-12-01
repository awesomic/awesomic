import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import {
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
  agentFilesystemPolicyWorkingRoot,
} from "@/runtime/agent-filesystem-policy.ts";
import { hostChatSpawnCommand, hostChatSpawnEnv, prepareHostChat } from "@/runtime/host-chat-launch.ts";
import {
  runnerFilesystemPolicyTemporaryRootKind,
  TEMPORARY_ROOT_WORKSPACE_APPS_FILE,
} from "@/runtime/runner-filesystem-policy.ts";
import { SOMIC_AGENT_CAPABILITY_ROOT_ENV } from "../capabilities/provider-skill-paths.ts";

export const SOMIC_WORKSPACE_APPS_FILE_ENV = "SOMIC_WORKSPACE_APPS_FILE";

const HOST_SYSTEM_RUNTIME_ROOTS = [
  "/bin",
  "/usr",
  "/lib",
  "/lib64",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl/certs",
  "/opt/awesomic",
] as const;

function isPathDescendant(parent: string, candidate: string): boolean {
  const relativePath = relative(parent, candidate);
  return (
    relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)
  );
}

export function hostAgentRuntimeReadExecuteRoots(
  input: { systemRoots?: readonly string[]; dependencyRoots?: readonly string[] } = {},
): string[] {
  const candidates = [
    ...(input.systemRoots ?? HOST_SYSTEM_RUNTIME_ROOTS),
    ...(input.dependencyRoots ?? [join(process.cwd(), "node_modules"), join(process.cwd(), "..", "node_modules")]),
  ];
  const roots: string[] = [];
  for (const candidate of candidates) {
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    const metadata = lstatSync(canonical);
    if (!metadata.isDirectory() && !metadata.isFile()) {
      throw new Error("host agent runtime read-execute root is not a directory or regular file");
    }
    if (!roots.includes(canonical)) roots.push(canonical);
  }
  return roots.filter((root) => !roots.some((candidate) => isPathDescendant(candidate, root)));
}

function policyWorkspaceRoot(policy: AgentFilesystemPolicy): string {
  const marker = "/artifacts/";
  const markerIndex = agentFilesystemPolicyWorkingRoot(policy).indexOf(marker);
  if (markerIndex <= 0) throw new Error("agent filesystem workspace root is invalid");
  return agentFilesystemPolicyWorkingRoot(policy).slice(0, markerIndex);
}

function ensureOwnedDirectory(path: string, mode: number, create: boolean): void {
  if (create) {
    try {
      mkdirSync(path, { mode });
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
    }
  }
  const metadata = lstatSync(path);
  const currentUid = process.getuid?.();
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (currentUid !== undefined && metadata.uid !== currentUid)
  ) {
    throw new Error("agent filesystem temporary authority root is unsafe");
  }
  chmodSync(path, mode);
}

/**
 * Make the policy's private roots ready for a host command. With the host lane
 * (worker image, root) the chat's own Linux user owns them and the returned
 * principal is the user to run as; outside the image the worker owns them as
 * before and nothing is returned.
 */
export function prepareHostAgentFilesystem(
  policy: AgentFilesystemPolicy | undefined,
): ReturnType<typeof prepareHostChat> {
  if (!policy) return null;
  const principal = prepareHostChat(policy);
  if (principal) return principal;
  const workspaceRoot = policyWorkspaceRoot(policy);
  const kind = runnerFilesystemPolicyTemporaryRootKind(policy, workspaceRoot);
  if (kind === "turn") {
    ensureOwnedDirectory(posix.dirname(policy.temporaryRoot), 0o710, true);
  }
  ensureOwnedDirectory(policy.temporaryRoot, 0o700, kind === "turn");
  return null;
}

/** The one host chokepoint: every policy-bearing host spawn (provider adapters, dev server) builds its argv here. */
export function agentFilesystemSpawnCommand(
  filesystemPolicy: AgentFilesystemPolicy | undefined,
  command: string,
  args: readonly string[],
): string[] {
  if (!filesystemPolicy) return [command, ...args];
  return hostChatSpawnCommand(filesystemPolicy, prepareHostAgentFilesystem(filesystemPolicy), command, args);
}

/**
 * The env for a policy-bearing host spawn: every caller of
 * `agentFilesystemSpawnCommand` passes its env through here, because the
 * command starts as root before it drops to the chat user.
 */
export function agentFilesystemSpawnEnv<Env extends Record<string, string | undefined>>(
  filesystemPolicy: AgentFilesystemPolicy | undefined,
  env: Env,
): Env {
  return filesystemPolicy ? hostChatSpawnEnv(env) : env;
}

export function agentFilesystemEnvironment(
  filesystemPolicy: AgentFilesystemPolicy | undefined,
): Record<string, string> {
  if (!filesystemPolicy) return {};
  const temporaryRoot = filesystemPolicy.temporaryRoot;
  const capabilityRoot =
    filesystemPolicy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY
      ? filesystemPolicy.contextRoot
      : filesystemPolicy.kind === AGENT_TASK_FILESYSTEM_POLICY
        ? filesystemPolicy.taskRoot
        : null;
  const workspaceAppsFile = capabilityRoot
    ? join(capabilityRoot, ".somic/workspace-apps.json")
    : join(temporaryRoot, TEMPORARY_ROOT_WORKSPACE_APPS_FILE);
  return {
    HOME: temporaryRoot,
    ...(capabilityRoot ? { [SOMIC_AGENT_CAPABILITY_ROOT_ENV]: capabilityRoot } : {}),
    TMP: temporaryRoot,
    TMPDIR: temporaryRoot,
    TEMP: temporaryRoot,
    [SOMIC_WORKSPACE_APPS_FILE_ENV]: workspaceAppsFile,
  };
}
