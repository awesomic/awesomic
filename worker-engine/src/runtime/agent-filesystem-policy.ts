import { posix } from "node:path";

export const AGENT_FILESYSTEM_POLICY_VERSION = 1 as const;
export const AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY = "agent_project_and_context_v1" as const;
export const AGENT_TASK_FILESYSTEM_POLICY = "agent_task_v1" as const;
export const APP_PROJECT_ONLY_FILESYSTEM_POLICY = "app_project_only_v1" as const;
export const APP_TASK_ONLY_FILESYSTEM_POLICY = "app_task_only_v1" as const;
export const AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE = "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE" as const;
export const SOMIC_FS_CONFINEMENT_EXECUTABLE = "/usr/local/bin/somic-fs-confinement" as const;
export const SOMIC_FS_CONFINEMENT_VERSION = "somic-fs-confinement-v1" as const;
export const SOMIC_FS_CONFINEMENT_SOURCE_SHA256 =
  "955aea24b08fe431106fbeddb0d94e104dffe23b25f6865eb8181b630cae83c3" as const;

/**
 * Roots a policy may name. A runner resolves them (`/bin`, `/lib` and `/lib64` are
 * `/usr` on a merged-/usr image) before they reach the helper, which takes at most
 * `SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS`.
 */
const MAX_RUNTIME_READ_EXECUTE_ROOTS = 24;
/** `SOMIC_MAX_RUNTIME_ROOTS` in somic-fs-confinement.c, which is baked into the runner image. */
export const SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS = 16;
const MAX_AUTH_READ_ROOTS = 8;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface FilesystemPolicyBase {
  version: typeof AGENT_FILESYSTEM_POLICY_VERSION;
  projectRoot: string;
  temporaryRoot: string;
  runtimeReadExecuteRoots: readonly string[];
  authReadRoots: readonly string[];
}

export interface AgentProjectAndContextFilesystemPolicy extends FilesystemPolicyBase {
  kind: typeof AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY;
  contextRoot: string;
}

/** Legacy task workspaces are task-scoped, never project workspaces. */
export interface AgentTaskFilesystemPolicy extends Omit<FilesystemPolicyBase, "projectRoot"> {
  kind: typeof AGENT_TASK_FILESYSTEM_POLICY;
  taskId: string;
  taskRoot: string;
}

export interface AppProjectOnlyFilesystemPolicy extends FilesystemPolicyBase {
  kind: typeof APP_PROJECT_ONLY_FILESYSTEM_POLICY;
}

/** Legacy app workspaces are task-scoped and have no provider-auth roots. */
export interface AppTaskOnlyFilesystemPolicy extends Omit<FilesystemPolicyBase, "projectRoot"> {
  kind: typeof APP_TASK_ONLY_FILESYSTEM_POLICY;
  taskId: string;
  taskRoot: string;
}

export type AgentFilesystemPolicy =
  | AgentProjectAndContextFilesystemPolicy
  | AgentTaskFilesystemPolicy
  | AppProjectOnlyFilesystemPolicy
  | AppTaskOnlyFilesystemPolicy;

export class AgentFilesystemConfinementUnavailableError extends Error {
  readonly code = AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentFilesystemConfinementUnavailableError";
  }
}

/**
 * True when a child process failed to start because the confinement helper itself is
 * absent, rather than because the agent binary failed.
 *
 * The helper is a Linux/Landlock binary built into the worker image by
 * `worker-engine/Dockerfile`, so a worker running outside that image can never
 * confine a turn. Classifying the spawn's own `ENOENT` keeps this a reading of the
 * real error — it deliberately does NOT re-probe the filesystem, because
 * `runtime/filesystem-confinement-readiness.ts` owns the single attested readiness
 * answer and a second probe would be a parallel readiness format.
 */
export function isMissingFilesystemConfinementHelperError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; path?: unknown };
  return candidate.code === "ENOENT" && candidate.path === SOMIC_FS_CONFINEMENT_EXECUTABLE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertExactFields(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((field, index) => field !== wanted[index])) {
    throw new Error(`Invalid filesystem policy fields: expected ${wanted.join(", ")}`);
  }
}

function parseCanonicalRoot(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    value.includes("\0") ||
    !posix.isAbsolute(value) ||
    posix.normalize(value) !== value ||
    value.endsWith("/") ||
    value === "/"
  ) {
    throw new Error(`Invalid filesystem policy ${field}: expected a canonical absolute non-root path`);
  }
  return value;
}

function parseRootList(value: unknown, field: string, limit: number): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid filesystem policy ${field}: expected an array`);
  if (value.length > limit) throw new Error(`Invalid filesystem policy ${field}: expected at most ${limit} roots`);

  const roots = value.map((root) => parseCanonicalRoot(root, field));
  if (new Set(roots).size !== roots.length) {
    throw new Error(`Invalid filesystem policy ${field}: duplicate roots are forbidden`);
  }
  return roots;
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function assertNonOverlappingRoots(mutableRoots: readonly string[], readRoots: readonly string[]): void {
  for (const [index, mutableRoot] of mutableRoots.entries()) {
    for (const otherMutableRoot of mutableRoots.slice(index + 1)) {
      if (pathsOverlap(mutableRoot, otherMutableRoot)) {
        throw new Error("Invalid filesystem policy mutable roots: roots must be pairwise disjoint");
      }
    }
  }

  for (const readRoot of readRoots) {
    if (mutableRoots.some((mutableRoot) => pathsOverlap(readRoot, mutableRoot))) {
      throw new Error("Invalid filesystem policy read roots: a read root must not expose or overlap a mutable root");
    }
  }

  for (const [index, readRoot] of readRoots.entries()) {
    for (const otherReadRoot of readRoots.slice(index + 1)) {
      if (pathsOverlap(readRoot, otherReadRoot)) {
        throw new Error("Invalid filesystem policy read roots: roots must be pairwise disjoint");
      }
    }
  }
}

export function parseAgentFilesystemPolicy(value: unknown): AgentFilesystemPolicy {
  if (!isRecord(value)) throw new Error("Invalid filesystem policy: expected an object");
  if (value.version !== AGENT_FILESYSTEM_POLICY_VERSION) {
    throw new Error(`Invalid filesystem policy version: expected ${AGENT_FILESYSTEM_POLICY_VERSION}`);
  }

  if (
    value.kind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY &&
    value.kind !== AGENT_TASK_FILESYSTEM_POLICY &&
    value.kind !== APP_PROJECT_ONLY_FILESYSTEM_POLICY &&
    value.kind !== APP_TASK_ONLY_FILESYSTEM_POLICY
  ) {
    throw new Error("Invalid filesystem policy kind");
  }

  const commonFields = [
    "version",
    "kind",
    "projectRoot",
    "temporaryRoot",
    "runtimeReadExecuteRoots",
    "authReadRoots",
  ] as const;
  const isProjectAgent = value.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY;
  const isTaskAgent = value.kind === AGENT_TASK_FILESYSTEM_POLICY;
  const isTaskApp = value.kind === APP_TASK_ONLY_FILESYSTEM_POLICY;
  assertExactFields(
    value,
    isProjectAgent
      ? [...commonFields, "contextRoot"]
      : isTaskAgent || isTaskApp
        ? ["version", "kind", "taskId", "taskRoot", "temporaryRoot", "runtimeReadExecuteRoots", "authReadRoots"]
        : commonFields,
  );

  const mutableRoot = parseCanonicalRoot(
    isTaskAgent || isTaskApp ? value.taskRoot : value.projectRoot,
    isTaskAgent || isTaskApp ? "taskRoot" : "projectRoot",
  );
  const temporaryRoot = parseCanonicalRoot(value.temporaryRoot, "temporaryRoot");
  const runtimeReadExecuteRoots = parseRootList(
    value.runtimeReadExecuteRoots,
    "runtimeReadExecuteRoots",
    MAX_RUNTIME_READ_EXECUTE_ROOTS,
  );
  const authReadRoots = parseRootList(value.authReadRoots, "authReadRoots", MAX_AUTH_READ_ROOTS);
  if (
    (value.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY || value.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) &&
    authReadRoots.length > 0
  ) {
    throw new Error("Invalid filesystem policy authReadRoots: app policies forbid provider auth roots");
  }

  if (isProjectAgent) {
    const contextRoot = parseCanonicalRoot(value.contextRoot, "contextRoot");
    assertNonOverlappingRoots(
      [mutableRoot, contextRoot, temporaryRoot],
      [...runtimeReadExecuteRoots, ...authReadRoots],
    );
    return {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      projectRoot: mutableRoot,
      contextRoot,
      temporaryRoot,
      runtimeReadExecuteRoots,
      authReadRoots,
    };
  }

  if (isTaskAgent || isTaskApp) {
    if (typeof value.taskId !== "string" || !UUID_PATTERN.test(value.taskId)) {
      throw new Error("Invalid filesystem policy taskId");
    }
    if (posix.basename(mutableRoot) !== value.taskId || posix.basename(posix.dirname(mutableRoot)) !== "artifacts") {
      throw new Error("Invalid filesystem policy taskRoot: expected artifacts/taskId");
    }
    assertNonOverlappingRoots([mutableRoot, temporaryRoot], [...runtimeReadExecuteRoots, ...authReadRoots]);
    return {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: isTaskAgent ? AGENT_TASK_FILESYSTEM_POLICY : APP_TASK_ONLY_FILESYSTEM_POLICY,
      taskId: value.taskId,
      taskRoot: mutableRoot,
      temporaryRoot,
      runtimeReadExecuteRoots,
      authReadRoots,
    };
  }

  assertNonOverlappingRoots([mutableRoot, temporaryRoot], [...runtimeReadExecuteRoots, ...authReadRoots]);
  return {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
    projectRoot: mutableRoot,
    temporaryRoot,
    runtimeReadExecuteRoots,
    authReadRoots,
  };
}

export function agentFilesystemPolicyWorkingRoot(policy: AgentFilesystemPolicy): string {
  return policy.kind === AGENT_TASK_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY
    ? policy.taskRoot
    : policy.projectRoot;
}

export function buildFilesystemConfinementArgv(
  policyInput: AgentFilesystemPolicy,
  command: string,
  args: readonly string[],
): string[] {
  const policy = parseAgentFilesystemPolicy(policyInput);
  if (policy.runtimeReadExecuteRoots.length > SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS) {
    throw new Error(
      `Invalid filesystem confinement runtime roots: the helper takes at most ${SOMIC_FS_CONFINEMENT_MAX_RUNTIME_ROOTS}`,
    );
  }
  if (!command || command.includes("\0")) {
    throw new Error("Invalid filesystem confinement command");
  }
  if (args.some((argument) => argument.includes("\0"))) {
    throw new Error("Invalid filesystem confinement command argument");
  }

  const launcherArgs = [
    "--policy",
    policy.kind,
    ...(policy.kind === AGENT_TASK_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY
      ? ["--workspace-root", policy.taskRoot]
      : ["--project-root", policy.projectRoot]),
    ...(policy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY ? ["--context-root", policy.contextRoot] : []),
    "--temporary-root",
    policy.temporaryRoot,
  ];
  for (const root of policy.runtimeReadExecuteRoots) {
    launcherArgs.push("--runtime-read-exec-root", root);
  }
  for (const root of policy.authReadRoots) {
    launcherArgs.push("--auth-read-root", root);
  }
  launcherArgs.push("--", command, ...args);
  return launcherArgs;
}
