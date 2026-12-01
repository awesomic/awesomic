import { posix } from "node:path";
import {
  AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
  parseAgentFilesystemPolicy,
} from "./agent-filesystem-policy.ts";
import { RUNTIME_PROVIDER_AUTH_ROOT } from "./runtime-wire.ts";

export const RUNNER_FILESYSTEM_TURNS_DIRECTORY = ".somic-agent-turns" as const;
/**
 * Inside a session's turns root: where its provider CLI output lives (`agent/providers/provider-output.ts`).
 * A personal login's release removes it with `PROVIDER_STATE_DIRECTORY`: the CLI may print the login.
 */
export const PROVIDER_OUTPUT_DIRECTORY = "provider-output" as const;
/**
 * Inside a session's turns root: provider-owned working state — a personal
 * login's turn home (`provider-credential-materializer.ts`), whose release
 * reads it after the Vercel turn end, and OpenCode's cache.
 */
export const PROVIDER_STATE_DIRECTORY = "provider-state" as const;
/**
 * Inside a session's turns root: thin Claude's sessions in the chat's HOME,
 * kept across turn ends (`vercel-chat-launcher.ts`'s end-turn command).
 */
export const THIN_CLAUDE_HOME_ENTRIES = [".claude", ".claude.json"] as const;
/** Inside a session's turns root: a Cursor turn's private HOME (`cursor/adapter.ts`), named per turn. */
export const CURSOR_PRIVATE_HOME_PREFIX = "cursor-home-" as const;
/** Inside a Cursor private HOME: Cursor's config, which holds the Studio MCP documents and their broker tokens. */
export const CURSOR_PRIVATE_CONFIG_DIRECTORY = ".cursor" as const;
/**
 * Inside a session's turns root: the prompt and MCP config files Studio writes
 * for a CLI turn when the chat has no context root (`claude/thin-core.ts`
 * `THIN_PROMPT_FILE_PREFIX`/`THIN_MCP_FILE_PREFIX`, `codex/thin-core.ts`
 * `THIN_CODEX_PROMPT_FILE_PREFIX`).
 */
export const STUDIO_RUNTIME_FILE_PREFIX = ".somic-" as const;
/** Inside a session's turns root: the workspace-apps file of a policy with no capability root (`filesystem-confinement.ts`). */
export const TEMPORARY_ROOT_WORKSPACE_APPS_FILE = "workspace-apps.json" as const;

/**
 * Short link in a turn's temp root to its private Cursor HOME's `.cursor`, used
 * as CURSOR_DATA_DIR: cursor-agent needs that path within 84 characters.
 */
export const CURSOR_DATA_DIR_LINK = ".cd" as const;
const STUDIO_OWNED_TEMPORARY_ENTRIES: ReadonlySet<string> = new Set([
  CURSOR_DATA_DIR_LINK,
  PROVIDER_OUTPUT_DIRECTORY,
  PROVIDER_STATE_DIRECTORY,
  ...THIN_CLAUDE_HOME_ENTRIES,
  TEMPORARY_ROOT_WORKSPACE_APPS_FILE,
]);

/**
 * Whether a path inside a session's turns root (`relativePath`, relative to
 * that root, "/"-separated) is something Studio keeps there for itself rather
 * than the agent's own scratch: provider output and state, thin Claude's
 * sessions, Studio's prompt and MCP files, a Cursor HOME's config, the
 * workspace-apps file. A reject list on purpose: the folder is the agent's own
 * `$TMPDIR` and `HOME`, so every entry Studio does not name here was written by
 * the agent or a tool it ran. A Cursor HOME's `tmp/` is the Cursor agent's own
 * `$TMPDIR` and stays the agent's.
 *
 * This list only stops a tool from sending Studio's files by accident; it is
 * not a security boundary. The boundary is runtime confinement, and it gives
 * the agent the whole turns root: `somic-fs-confinement.c` grants it full
 * mutable access (`build_roots`, `--temporary-root`), and the provider CLI
 * whose shell the agent drives runs as the same user in the same domain and
 * must read and refresh its own login there (`provider-state/codex/auth.json`
 * is `CODEX_HOME`, `provider-credential-materializer.ts`). Anything under this
 * root the agent can already read, and send as a `data:` URI. Callers pass
 * one "/"-separated path; a `\` is not a separator here.
 */
export function isStudioOwnedTemporaryPath(relativePath: string): boolean {
  const [first = "", second] = relativePath.split("/");
  if (STUDIO_OWNED_TEMPORARY_ENTRIES.has(first) || first.startsWith(STUDIO_RUNTIME_FILE_PREFIX)) return true;
  return first.startsWith(CURSOR_PRIVATE_HOME_PREFIX) && second === CURSOR_PRIVATE_CONFIG_DIRECTORY;
}
export const RUNNER_APP_FILESYSTEM_DIRECTORY = ".somic-app-runtimes" as const;
export const RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS = [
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
export const RUNNER_FILESYSTEM_EXTENDED_READ_EXECUTE_ROOTS = [
  "/opt/somic-mcp",
  "/opt/somic-pw",
  "/etc/ssl/openssl.cnf",
] as const;
/**
 * The system files a shell, git or browser reads when it starts, granted one by one
 * (runner-daemon-v23 and later). Without them bash prints "/etc/bash.bashrc:
 * Permission denied" before every command, `id` and Node's `os.userInfo()` find
 * no account, every `python3` prints "Error in sitecustomize" (its
 * `sitecustomize.py` links into `/etc/python3.12`), Python's `mimetypes` (so
 * `python3 -m http.server`) raises, and Chromium finds no fonts. Git reads no
 * `/etc/gitconfig`: the daemon gives a confined command its git settings in
 * the environment (`appSpawnArgs`).
 *
 * Never `/etc` as a whole: after file modes, Landlock is the second wall for the
 * runner's own files there (`/etc/awesomic-runtime-runner.env` holds the
 * heartbeat token) and for whatever a package drops into `/etc` later.
 * `/etc/alternatives/*` and `/etc/localtime` need no entry: Landlock checks the
 * file a symlink resolves to, which is under `/usr`. `/etc/profile.d` has none
 * either: `/etc/profile` globs it, and an unreadable directory sources nothing,
 * with no error. The image's somic-fs-confinement takes at most 16 runtime roots
 * once the daemon resolves them (`resolveRunnerRuntimeReadRoots`); with this list
 * the runner image needs 16 even when every optional file exists.
 */
export const RUNNER_FILESYSTEM_SYSTEM_CONFIG_READ_ROOTS = [
  "/etc/passwd",
  "/etc/group",
  "/etc/bash.bashrc",
  "/etc/profile",
  "/etc/fonts",
  "/etc/mime.types",
  "/etc/python3.12",
] as const;
const RUNNER_FILESYSTEM_ALLOWED_READ_EXECUTE_ROOTS: ReadonlySet<string> = new Set([
  ...RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
  ...RUNNER_FILESYSTEM_EXTENDED_READ_EXECUTE_ROOTS,
  ...RUNNER_FILESYSTEM_SYSTEM_CONFIG_READ_ROOTS,
]);

/** Resolve configured roots to the real, non-symlink paths required by confinement. */
export function resolveRunnerRuntimeReadRoots(
  roots: readonly string[],
  realpathOf: (path: string) => string | null,
): string[] {
  const resolved: string[] = [];
  for (const root of roots) {
    const real = realpathOf(root);
    if (real !== null && !resolved.includes(real)) resolved.push(real);
  }
  const covered = (candidate: string) =>
    resolved.some((other) => other !== candidate && candidate.startsWith(other === "/" ? "/" : `${other}/`));
  return resolved.filter((root) => !covered(root));
}

const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTEXT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** Below the artifacts root: each Fusion child's throwaway project/context/temporary trees. */
export const FUSION_CHILD_DIRECTORY = ".somic-agent-children" as const;

function isStrictChild(parent: string, child: string): boolean {
  return child.startsWith(`${parent}/`) && child !== parent;
}

export interface RunnerFilesystemPolicyAuthority {
  projectId: string;
  taskId: string;
  workspaceModelEnabled: boolean;
  sessionId: string;
  contextSlug: string | null;
  authMaterializationGenerations: readonly string[];
}

export function runnerFilesystemTemporaryRoot(workspaceRoot: string, sessionId: string): string {
  if (!PROJECT_ID_PATTERN.test(sessionId)) {
    throw new Error("runner filesystem policy session authority is invalid");
  }
  return posix.join(posix.resolve(workspaceRoot), "artifacts", RUNNER_FILESYSTEM_TURNS_DIRECTORY, sessionId);
}

export function runnerAppFilesystemTemporaryRoot(workspaceRoot: string, sessionId: string): string {
  if (!PROJECT_ID_PATTERN.test(sessionId)) {
    throw new Error("runner app filesystem session authority is invalid");
  }
  return posix.join(posix.resolve(workspaceRoot), "artifacts", RUNNER_APP_FILESYSTEM_DIRECTORY, sessionId);
}

export function parseRunnerFilesystemTemporaryRoot(value: string, workspaceRoot: string): string {
  const prefix = `${posix.join(posix.resolve(workspaceRoot), "artifacts", RUNNER_FILESYSTEM_TURNS_DIRECTORY)}/`;
  const sessionId = value.startsWith(prefix) ? value.slice(prefix.length) : "";
  if (runnerFilesystemTemporaryRoot(workspaceRoot, sessionId) !== value) {
    throw new Error("runner filesystem policy temporary root is invalid");
  }
  return sessionId;
}

function parseRunnerAppFilesystemTemporaryRoot(value: string, workspaceRoot: string): string {
  const prefix = `${posix.join(posix.resolve(workspaceRoot), "artifacts", RUNNER_APP_FILESYSTEM_DIRECTORY)}/`;
  const sessionId = value.startsWith(prefix) ? value.slice(prefix.length) : "";
  if (runnerAppFilesystemTemporaryRoot(workspaceRoot, sessionId) !== value) {
    throw new Error("runner app filesystem temporary root is invalid");
  }
  return sessionId;
}

export function isRunnerAppFilesystemTemporaryRoot(value: string, workspaceRoot: string): boolean {
  try {
    parseRunnerAppFilesystemTemporaryRoot(value, workspaceRoot);
    return true;
  } catch {
    return false;
  }
}

/**
 * The child id of a `run_agent` sub-agent working in its parent's project tree:
 * the canonical project root of `projectId`, with the Fusion child context and
 * temporary roots and no auth roots. Null for any other policy.
 */
export function runnerFilesystemSharedTreeChild(
  policyInput: AgentFilesystemPolicy,
  workspaceRoot: string,
): { projectId: string; sessionId: string; childId: string } | null {
  const policy = parseAgentFilesystemPolicy(policyInput);
  if (policy.kind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY || policy.authReadRoots.length !== 0) return null;
  const root = posix.resolve(workspaceRoot);
  const projectSegments = posix.relative(posix.join(root, "artifacts"), policy.projectRoot).split("/");
  const projectId = projectSegments[1];
  if (projectSegments.length !== 2 || projectSegments[0] !== "projects" || !PROJECT_ID_PATTERN.test(projectId ?? "")) {
    return null;
  }
  const childSegments = posix
    .relative(posix.join(root, "artifacts", FUSION_CHILD_DIRECTORY, projectId as string), policy.temporaryRoot)
    .split("/");
  const [sessionId, childId, leaf] = childSegments;
  if (
    childSegments.length !== 3 ||
    leaf !== "temporary" ||
    !PROJECT_ID_PATTERN.test(sessionId ?? "") ||
    !PROJECT_ID_PATTERN.test(childId ?? "")
  ) {
    return null;
  }
  const expected = runnerFilesystemChildRoots(root, projectId as string, sessionId as string, childId as string);
  if (policy.temporaryRoot !== expected.temporaryRoot || policy.contextRoot !== expected.contextRoot) return null;
  return { projectId: projectId as string, sessionId: sessionId as string, childId: childId as string };
}

export function runnerFilesystemPolicyTemporaryRootKind(
  policyInput: AgentFilesystemPolicy,
  workspaceRoot: string,
): "turn" | "child" | "shared_child" {
  const policy = parseAgentFilesystemPolicy(policyInput);
  const root = posix.resolve(workspaceRoot);
  const mutableRoot =
    policy.kind === AGENT_TASK_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY
      ? policy.taskRoot
      : policy.projectRoot;
  const relativeProjectRoot = posix.relative(posix.join(root, "artifacts"), mutableRoot);
  const segments = relativeProjectRoot.split("/");
  if (
    (policy.kind === AGENT_TASK_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) &&
    segments.length === 1 &&
    PROJECT_ID_PATTERN.test(segments[0] ?? "")
  ) {
    if (policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) {
      parseRunnerAppFilesystemTemporaryRoot(policy.temporaryRoot, root);
    } else {
      parseRunnerFilesystemTemporaryRoot(policy.temporaryRoot, root);
    }
    return "turn";
  }
  if (segments.length === 2 && segments[0] === "projects" && PROJECT_ID_PATTERN.test(segments[1] ?? "")) {
    if (runnerFilesystemSharedTreeChild(policy, root)) return "shared_child";
    if (policy.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY) {
      parseRunnerAppFilesystemTemporaryRoot(policy.temporaryRoot, root);
    } else {
      parseRunnerFilesystemTemporaryRoot(policy.temporaryRoot, root);
    }
    return "turn";
  }
  if (
    policy.kind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY ||
    segments.length !== 5 ||
    segments[0] !== FUSION_CHILD_DIRECTORY ||
    !PROJECT_ID_PATTERN.test(segments[1] ?? "") ||
    !PROJECT_ID_PATTERN.test(segments[2] ?? "") ||
    !PROJECT_ID_PATTERN.test(segments[3] ?? "") ||
    segments[4] !== "project"
  ) {
    throw new Error("runner filesystem child temporary root is invalid");
  }
  const childRoot = posix.join(root, "artifacts", ...segments.slice(0, 4));
  if (
    policy.temporaryRoot !== posix.join(childRoot, "temporary") ||
    policy.contextRoot !== posix.join(childRoot, "context") ||
    policy.authReadRoots.length !== 0
  ) {
    throw new Error("runner filesystem child temporary root is invalid");
  }
  return "child";
}

export function runnerFilesystemChildRoots(
  workspaceRoot: string,
  projectId: string,
  sessionId: string,
  childId: string,
): { projectRoot: string; contextRoot: string; temporaryRoot: string } {
  if (!PROJECT_ID_PATTERN.test(projectId) || !PROJECT_ID_PATTERN.test(sessionId) || !PROJECT_ID_PATTERN.test(childId)) {
    throw new Error("runner filesystem child authority is invalid");
  }
  const childRoot = posix.join(
    posix.resolve(workspaceRoot),
    "artifacts",
    FUSION_CHILD_DIRECTORY,
    projectId,
    sessionId,
    childId,
  );
  return {
    projectRoot: posix.join(childRoot, "project"),
    contextRoot: posix.join(childRoot, "context"),
    temporaryRoot: posix.join(childRoot, "temporary"),
  };
}

function runnerFilesystemChildId(
  policy: AgentFilesystemPolicy,
  workspaceRoot: string,
  authority: RunnerFilesystemPolicyAuthority,
): { authorityId: string; childId: string } | null {
  if (policy.kind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY || policy.authReadRoots.length !== 0) return null;
  const authorityId = authority.workspaceModelEnabled ? authority.projectId : authority.taskId;
  const prefix = posix.join(
    posix.resolve(workspaceRoot),
    "artifacts",
    FUSION_CHILD_DIRECTORY,
    authorityId,
    authority.sessionId,
  );
  const relativeProjectRoot = posix.relative(prefix, policy.projectRoot);
  const segments = relativeProjectRoot.split("/");
  if (segments.length !== 2 || segments[1] !== "project" || !PROJECT_ID_PATTERN.test(segments[0] ?? "")) {
    return null;
  }
  const childId = segments[0] as string;
  const expected = runnerFilesystemChildRoots(workspaceRoot, authorityId, authority.sessionId, childId);
  return policy.projectRoot === expected.projectRoot &&
    policy.contextRoot === expected.contextRoot &&
    policy.temporaryRoot === expected.temporaryRoot
    ? { authorityId, childId }
    : null;
}

const AUTHORITY_WIRE_FIELDS = [
  "project_id",
  "task_id",
  "workspace_model_enabled",
  "session_id",
  "context_slug",
  "auth_materialization_generations",
] as const;

export function parseRunnerFilesystemPolicyAuthority(value: unknown): RunnerFilesystemPolicyAuthority {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("runner filesystem policy authority must be an object");
  }
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record).sort();
  const expectedFields = [...AUTHORITY_WIRE_FIELDS].sort();
  if (fields.length !== expectedFields.length || fields.some((field, index) => field !== expectedFields[index])) {
    throw new Error("runner filesystem policy authority fields are invalid");
  }
  if (
    typeof record.project_id !== "string" ||
    !PROJECT_ID_PATTERN.test(record.project_id) ||
    typeof record.task_id !== "string" ||
    !PROJECT_ID_PATTERN.test(record.task_id) ||
    typeof record.workspace_model_enabled !== "boolean" ||
    typeof record.session_id !== "string" ||
    !PROJECT_ID_PATTERN.test(record.session_id) ||
    (record.context_slug !== null &&
      (typeof record.context_slug !== "string" || !CONTEXT_SLUG_PATTERN.test(record.context_slug))) ||
    !Array.isArray(record.auth_materialization_generations) ||
    record.auth_materialization_generations.some(
      (generation) => typeof generation !== "string" || !PROJECT_ID_PATTERN.test(generation),
    ) ||
    new Set(record.auth_materialization_generations).size !== record.auth_materialization_generations.length
  ) {
    throw new Error("runner filesystem policy authority is invalid");
  }
  return {
    projectId: record.project_id,
    taskId: record.task_id,
    workspaceModelEnabled: record.workspace_model_enabled,
    sessionId: record.session_id,
    contextSlug: record.context_slug as string | null,
    authMaterializationGenerations: [...record.auth_materialization_generations] as string[],
  };
}

export function serializeRunnerFilesystemPolicyAuthority(
  authority: RunnerFilesystemPolicyAuthority,
): Record<(typeof AUTHORITY_WIRE_FIELDS)[number], unknown> {
  const parsed = parseRunnerFilesystemPolicyAuthority({
    project_id: authority.projectId,
    task_id: authority.taskId,
    workspace_model_enabled: authority.workspaceModelEnabled,
    session_id: authority.sessionId,
    context_slug: authority.contextSlug,
    auth_materialization_generations: [...authority.authMaterializationGenerations],
  });
  return {
    project_id: parsed.projectId,
    task_id: parsed.taskId,
    workspace_model_enabled: parsed.workspaceModelEnabled,
    session_id: parsed.sessionId,
    context_slug: parsed.contextSlug,
    auth_materialization_generations: [...parsed.authMaterializationGenerations],
  };
}

export function parseRunnerFilesystemPolicy(
  input: unknown,
  cwd: string,
  workspaceRoot: string,
  authority: RunnerFilesystemPolicyAuthority | null,
): AgentFilesystemPolicy {
  try {
    if (
      !authority ||
      !PROJECT_ID_PATTERN.test(authority.projectId) ||
      !PROJECT_ID_PATTERN.test(authority.taskId) ||
      typeof authority.workspaceModelEnabled !== "boolean" ||
      !PROJECT_ID_PATTERN.test(authority.sessionId) ||
      (authority.contextSlug !== null && !CONTEXT_SLUG_PATTERN.test(authority.contextSlug)) ||
      authority.authMaterializationGenerations.some((generation) => !PROJECT_ID_PATTERN.test(generation)) ||
      new Set(authority.authMaterializationGenerations).size !== authority.authMaterializationGenerations.length
    ) {
      throw new Error("runner filesystem policy authority is invalid");
    }
    const policy = parseAgentFilesystemPolicy(input);
    const root = posix.resolve(workspaceRoot);
    if (policy.kind === AGENT_TASK_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) {
      if (authority.workspaceModelEnabled) {
        throw new Error("runner filesystem policy task root is inactive for command authority");
      }
      const expectedTaskRoot = posix.join(root, "artifacts", authority.taskId);
      if (
        policy.taskId !== authority.taskId ||
        policy.taskRoot !== expectedTaskRoot ||
        posix.resolve(cwd) !== expectedTaskRoot ||
        policy.temporaryRoot !==
          (policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY
            ? runnerAppFilesystemTemporaryRoot(root, authority.sessionId)
            : runnerFilesystemTemporaryRoot(root, authority.sessionId))
      ) {
        throw new Error("runner filesystem policy task root does not match command authority");
      }
      const allowedRuntimeRoots = RUNNER_FILESYSTEM_ALLOWED_READ_EXECUTE_ROOTS;
      if (policy.runtimeReadExecuteRoots.some((runtimeRoot) => !allowedRuntimeRoots.has(runtimeRoot))) {
        throw new Error("runner filesystem policy runtime root is invalid");
      }
      const expectedAuthRoots =
        policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY
          ? []
          : authority.authMaterializationGenerations
              .map((generation) => posix.join(RUNTIME_PROVIDER_AUTH_ROOT, authority.sessionId, generation))
              .sort();
      const actualAuthRoots = [...policy.authReadRoots].sort();
      if (
        actualAuthRoots.length !== expectedAuthRoots.length ||
        actualAuthRoots.some((authRoot, index) => authRoot !== expectedAuthRoots[index]) ||
        policy.authReadRoots.some((authRoot) => !isStrictChild(RUNTIME_PROVIDER_AUTH_ROOT, authRoot))
      ) {
        throw new Error("runner filesystem policy auth root is invalid");
      }
      return policy;
    }
    const expectedProjectRoot = posix.join(root, "artifacts", "projects", authority.projectId);
    const child = runnerFilesystemChildId(policy, root, authority);
    const sharedChild = runnerFilesystemSharedTreeChild(policy, root);
    if (sharedChild) {
      // A `run_agent` sub-agent in the shared tree: this session's own project, its own child roots, no auth.
      if (
        !authority.workspaceModelEnabled ||
        sharedChild.projectId !== authority.projectId ||
        sharedChild.sessionId !== authority.sessionId ||
        posix.resolve(cwd) !== expectedProjectRoot
      ) {
        throw new Error("runner filesystem shared-tree child does not match command authority");
      }
      const allowedRuntimeRoots = RUNNER_FILESYSTEM_ALLOWED_READ_EXECUTE_ROOTS;
      if (policy.runtimeReadExecuteRoots.some((runtimeRoot) => !allowedRuntimeRoots.has(runtimeRoot))) {
        throw new Error("runner filesystem policy runtime root is invalid");
      }
      return policy;
    }
    if (!authority.workspaceModelEnabled && !child) {
      throw new Error("runner filesystem policy project root is inactive for command authority");
    }
    const expectedCommandRoot = child
      ? runnerFilesystemChildRoots(root, child.authorityId, authority.sessionId, child.childId).projectRoot
      : expectedProjectRoot;
    if (posix.resolve(cwd) !== expectedCommandRoot || policy.projectRoot !== expectedCommandRoot) {
      throw new Error("runner filesystem policy project root does not match the command cwd");
    }

    if (policy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY) {
      if (child) {
        if (policy.authReadRoots.length !== 0) {
          throw new Error("runner filesystem child auth roots are forbidden");
        }
      } else if (!authority.contextSlug) {
        throw new Error("runner filesystem policy context authority is unavailable");
      } else if (
        policy.contextRoot !==
        posix.join(root, "artifacts", ".somic-chat-contexts", authority.projectId, authority.contextSlug)
      ) {
        throw new Error("runner filesystem policy context identity is invalid");
      }
    }

    const expectedTemporaryRoot =
      policy.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY
        ? runnerAppFilesystemTemporaryRoot(root, authority.sessionId)
        : runnerFilesystemTemporaryRoot(root, authority.sessionId);
    if (!child && policy.temporaryRoot !== expectedTemporaryRoot) {
      throw new Error("runner filesystem policy temporary root is invalid");
    }
    const allowedRuntimeRoots = RUNNER_FILESYSTEM_ALLOWED_READ_EXECUTE_ROOTS;
    if (policy.runtimeReadExecuteRoots.some((runtimeRoot) => !allowedRuntimeRoots.has(runtimeRoot))) {
      throw new Error("runner filesystem policy runtime root is invalid");
    }
    const expectedAuthRoots =
      policy.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY || child
        ? []
        : authority.authMaterializationGenerations
            .map((generation) => posix.join(RUNTIME_PROVIDER_AUTH_ROOT, authority.sessionId, generation))
            .sort();
    const actualAuthRoots = [...policy.authReadRoots].sort();
    if (
      actualAuthRoots.length !== expectedAuthRoots.length ||
      actualAuthRoots.some((authRoot, index) => authRoot !== expectedAuthRoots[index]) ||
      policy.authReadRoots.some((authRoot) => !isStrictChild(RUNTIME_PROVIDER_AUTH_ROOT, authRoot))
    ) {
      throw new Error("runner filesystem policy auth root is invalid");
    }
    return policy;
  } catch (cause) {
    throw new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: runner filesystem policy is invalid`,
      { cause },
    );
  }
}
