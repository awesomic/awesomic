import { createHash } from "node:crypto";
import { posix } from "node:path";
import { LEGACY_PROVIDER_STATE_ROOT } from "../../agent/providers/provider-state-paths.ts";
import {
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
  agentFilesystemPolicyWorkingRoot,
  parseAgentFilesystemPolicy,
} from "../../runtime/agent-filesystem-policy.ts";
import {
  parseRunnerFilesystemTemporaryRoot,
  runnerFilesystemPolicyTemporaryRootKind,
} from "../../runtime/runner-filesystem-policy.ts";
import { RUNTIME_PROVIDER_AUTH_ROOT, RUNTIME_PROVIDER_CLAUDE_STATE_ROOT } from "../../runtime/runtime-wire.ts";

/**
 * Who a chat command runs as on a Vercel VM (isolation Branch B).
 *
 * Vercel's seccomp filter blocks Landlock, so chats are walled off by Linux
 * users instead: every chat session runs as its own uid, with a private group
 * of the same number, and joins one shared project group for the project tree.
 * A Fusion child runs as its own uid too, derived from the child id, and joins
 * no project group: it reaches only its own seeded child tree, never the
 * project, its parent's private roots, or a sibling child. A `run_agent`
 * sub-agent in the shared tree also runs as its own child uid, but joins the
 * project group like a sibling chat; it still never reaches its parent's
 * private roots.
 * Users do not survive a VM restart, so every number is derived from the
 * server-side identity alone and recreated on demand; the Drive keeps numeric
 * owners, so the same chat always gets the same uid.
 */
export interface VercelChatPrincipal {
  /** `c-<hex7>` for a chat session, `a-<hex7>` for the project's app (preview) lane. */
  readonly user: string;
  /** Also the gid of the user's private group, which is named like the user. */
  readonly uid: number;
  /**
   * The server identity the user was derived from: the session id, or the app
   * lane's project/task id. Preparation records it on the Linux user, so two
   * identities that hash to one uid slot fail closed instead of sharing it.
   */
  readonly owner: string;
  /**
   * `p-<hex7>`: the one shared group of the project (or legacy task) tree. A
   * Fusion child has no shared tree, so this is its own private group.
   */
  readonly projectGroup: string;
  readonly projectGid: number;
  /**
   * Controller-less cgroup used only for `cgroup.kill` and `cpu.stat`. A Fusion
   * child's sits inside its parent chat's, so the parent's turn-end kill and
   * eviction stop the child's leftovers too.
   */
  readonly cgroup: string;
  /** The group-shared tree, or null when this principal owns no shared tree (Fusion child). */
  readonly sharedRoot: string | null;
  /** Created when missing and owned by the principal, 0700. */
  readonly privateRoots: readonly string[];
  /** Owned by the principal only when they already exist (materialized personal auth). */
  readonly privateRootsIfPresent: readonly string[];
  /**
   * Inside the shared tree, given to the principal as owner when present, while
   * staying shared with the project group: a legacy task chat's provider state.
   * Codex fchmods its own state files on start, which only their owner may do.
   */
  readonly ownedSharedRootsIfPresent: readonly string[];
  /** Default HOME when the command env does not name one. */
  readonly home: string;
}

/** Parent of every chat cgroup. It never enables a controller (Vercel refuses them). */
export const VERCEL_CHAT_CGROUP_ROOT = "/sys/fs/cgroup/awesomic-chats";

/**
 * The child of an app (`a-`) lane cgroup that holds only the app's own dev
 * command and its children, so stopping the app reaches all of them and
 * nothing else the lane runs (Drive work, services).
 */
export const VERCEL_APP_COMMAND_GROUP = "app";

/** Every chat and app uid (and private gid) is at least this; system and tenant ids sit below it. */
export const VERCEL_CHAT_ID_BASE = 100_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hashedIdentity(prefix: "c" | "a" | "p", label: string): { name: string; id: number } {
  const hex = createHash("sha256").update(label).digest("hex").slice(0, 7);
  // 100000 + up to 0xfffffff stays far above system ids and far below 2^31.
  return { name: `${prefix}-${hex}`, id: VERCEL_CHAT_ID_BASE + Number.parseInt(hex, 16) };
}

function requireUuid(value: string | undefined, what: string): string {
  if (!value || !UUID_PATTERN.test(value)) throw new Error(`Vercel chat principal ${what} is invalid`);
  return value.toLowerCase();
}

/** The chat user for one agent session; shared by the generation and the launcher. */
export function vercelChatUserForSession(sessionId: string): { user: string; uid: number; cgroup: string } {
  const { name, id } = hashedIdentity("c", `session:${requireUuid(sessionId, "session")}`);
  return { user: name, uid: id, cgroup: posix.join(VERCEL_CHAT_CGROUP_ROOT, name) };
}

/** The project's app (preview) lane user, the same one `vercelChatPrincipalForPolicy` derives for an app policy. */
export function vercelAppUserForProject(projectId: string): { user: string; uid: number; cgroup: string } {
  const { name, id } = hashedIdentity("a", `app:${requireUuid(projectId, "app authority")}`);
  return { user: name, uid: id, cgroup: posix.join(VERCEL_CHAT_CGROUP_ROOT, name) };
}

/** The user of one Fusion child, from the server-made child id; never the parent's. */
function vercelChatUserForChild(childId: string): { name: string; id: number } {
  return hashedIdentity("c", `child:${requireUuid(childId, "child")}`);
}

function projectGroup(groupKey: string): { projectGroup: string; projectGid: number } {
  const { name, id } = hashedIdentity("p", `group:${requireUuid(groupKey, "group")}`);
  return { projectGroup: name, projectGid: id };
}

function sessionAuthRoots(sessionId: string): string[] {
  return [posix.join(RUNTIME_PROVIDER_AUTH_ROOT, sessionId), posix.join(RUNTIME_PROVIDER_CLAUDE_STATE_ROOT, sessionId)];
}

const UUID_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
// Group 2 is a chat session id; group 3 is a Fusion child id.
const CHAT_TEMPORARY_ROOT_PATTERN = new RegExp(
  `^(/.+/artifacts/(?:\\.somic-agent-turns/(${UUID_SEGMENT})|\\.somic-agent-children/${UUID_SEGMENT}/${UUID_SEGMENT}/(${UUID_SEGMENT})/temporary))/.+$`,
  "i",
);
// Group 2 is a project id, group 3 a legacy task id.
const SHARED_TREE_PATTERN = new RegExp(`^(/.+/artifacts/(?:projects/(${UUID_SEGMENT})|(${UUID_SEGMENT})))/.+$`, "i");

/**
 * The group-shared project (or legacy task) tree that holds `path`, and its
 * project gid. Null for a path outside every shared tree.
 */
export function vercelSharedTreeForPath(path: string): { root: string; gid: number } | null {
  const match = posix.normalize(path) === path ? SHARED_TREE_PATTERN.exec(path) : null;
  const root = match?.[1];
  const groupKey = match?.[2] ?? match?.[3];
  return root && groupKey ? { root, gid: projectGroup(groupKey).projectGid } : null;
}
const CHAT_AUTH_ROOT_PATTERN = new RegExp(`^(${RUNTIME_PROVIDER_AUTH_ROOT}/(${UUID_SEGMENT}))/.+$`, "i");

/**
 * The chat temporary root that must contain a root-lane private write. A write
 * anywhere else (the project tree, another root) is refused.
 */
export function vercelChatPrivateTransportRoot(target: string): string {
  const normalized = posix.normalize(target);
  const root = normalized === target ? CHAT_TEMPORARY_ROOT_PATTERN.exec(normalized)?.[1] : undefined;
  if (!root) throw new Error("Vercel private file target is outside a chat temporary root");
  return root;
}

/**
 * The chat that owns a private write target: its temporary root or its session
 * auth directory (`anchor`), and its uid. Such a write runs as that chat, never
 * as root, because the chat can swap anything below the anchor for a symlink.
 * Null for a target no chat owns.
 */
export function vercelChatPrivateWriteOwner(target: string): { anchor: string; uid: number } | null {
  if (posix.normalize(target) !== target) return null;
  const match = CHAT_TEMPORARY_ROOT_PATTERN.exec(target) ?? CHAT_AUTH_ROOT_PATTERN.exec(target);
  const anchor = match?.[1];
  if (!match || !anchor) return null;
  if (match[2]) return { anchor, uid: vercelChatUserForSession(match[2]).uid };
  if (match[3]) return { anchor, uid: vercelChatUserForChild(match[3]).id };
  return null;
}

/**
 * The chat that owns a directory: one below its anchor, or the anchor itself.
 * Null for a directory no chat owns.
 */
export function vercelChatPrivateDirectoryOwner(dir: string): { anchor: string; uid: number } | null {
  if (posix.normalize(dir) !== dir) return null;
  return vercelChatPrivateWriteOwner(posix.join(dir, "entry"));
}

/**
 * Derive the principal from the server-built filesystem policy. Nothing here is
 * read from a prompt or a provider: the policy roots are validated by
 * `parseAgentFilesystemPolicy` and the runner temporary-root rules.
 */
export function vercelChatPrincipalForPolicy(policyInput: AgentFilesystemPolicy): VercelChatPrincipal {
  const policy = parseAgentFilesystemPolicy(policyInput);
  const workingRoot = agentFilesystemPolicyWorkingRoot(policy);
  const marker = workingRoot.indexOf("/artifacts/");
  if (marker <= 0) throw new Error("Vercel chat principal workspace root is invalid");
  const workspaceRoot = workingRoot.slice(0, marker);
  const kind = runnerFilesystemPolicyTemporaryRootKind(policy, workspaceRoot);

  if (policy.kind === APP_PROJECT_ONLY_FILESYSTEM_POLICY || policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY) {
    const groupKey = requireUuid(
      policy.kind === APP_TASK_ONLY_FILESYSTEM_POLICY ? policy.taskId : posix.basename(policy.projectRoot),
      "app authority",
    );
    const app = hashedIdentity("a", `app:${groupKey}`);
    return Object.freeze({
      user: app.name,
      uid: app.id,
      owner: groupKey,
      ...projectGroup(groupKey),
      cgroup: posix.join(VERCEL_CHAT_CGROUP_ROOT, app.name),
      sharedRoot: workingRoot,
      privateRoots: Object.freeze([policy.temporaryRoot]),
      privateRootsIfPresent: Object.freeze([]),
      ownedSharedRootsIfPresent: Object.freeze([]),
      home: policy.temporaryRoot,
    });
  }

  if (kind === "shared_child" && policy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY) {
    // A `run_agent` sub-agent in its parent's project tree: its own uid (from the
    // child id, never the parent's), the project group for the shared tree, and
    // only its own child context/temp as private roots. The parent chat's private
    // roots (context with its tool credentials, turn temp, auth) are another
    // user's 0700 directories it cannot enter.
    const segments = posix.relative(posix.join(workspaceRoot, "artifacts"), policy.temporaryRoot).split("/");
    const parent = vercelChatUserForSession(requireUuid(segments[2], "child session"));
    const childId = requireUuid(segments[3], "child");
    const child = vercelChatUserForChild(childId);
    return Object.freeze({
      user: child.name,
      uid: child.id,
      owner: childId,
      ...projectGroup(posix.basename(workingRoot)),
      cgroup: posix.join(parent.cgroup, child.name),
      sharedRoot: workingRoot,
      privateRoots: Object.freeze([policy.contextRoot, policy.temporaryRoot]),
      privateRootsIfPresent: Object.freeze([]),
      ownedSharedRootsIfPresent: Object.freeze([]),
      home: policy.temporaryRoot,
    });
  }

  if (kind === "child") {
    // `.somic-agent-children/<authority>/<session>/<child>/project`: a throwaway
    // tree only this child may touch. The parent synthesizer alone writes the project.
    const segments = posix.relative(posix.join(workspaceRoot, "artifacts"), workingRoot).split("/");
    requireUuid(segments[1], "child authority");
    const parent = vercelChatUserForSession(requireUuid(segments[2], "child session"));
    const childId = requireUuid(segments[3], "child");
    const child = vercelChatUserForChild(childId);
    const contextRoot = policy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY ? policy.contextRoot : null;
    if (!contextRoot) throw new Error("Vercel chat principal child policy is invalid");
    return Object.freeze({
      user: child.name,
      uid: child.id,
      owner: childId,
      projectGroup: child.name,
      projectGid: child.id,
      cgroup: posix.join(parent.cgroup, child.name),
      sharedRoot: null,
      privateRoots: Object.freeze([workingRoot, contextRoot, policy.temporaryRoot]),
      privateRootsIfPresent: Object.freeze([]),
      ownedSharedRootsIfPresent: Object.freeze([]),
      home: policy.temporaryRoot,
    });
  }

  // A chat principal admits exactly the two chat kinds; any other kind fails closed.
  let groupKey: string;
  let privateRoots: string[];
  let ownedSharedRoots: string[];
  if (policy.kind === AGENT_TASK_FILESYSTEM_POLICY) {
    groupKey = policy.taskId;
    privateRoots = [policy.temporaryRoot];
    // A task chat's provider state sits in the shared task tree (a project chat's
    // is in its private context root), so every session takes it over at start.
    ownedSharedRoots = [posix.join(workingRoot, LEGACY_PROVIDER_STATE_ROOT)];
  } else if (policy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY) {
    groupKey = posix.basename(workingRoot);
    privateRoots = [policy.temporaryRoot, policy.contextRoot];
    ownedSharedRoots = [];
  } else {
    throw new Error("Vercel chat principal policy kind is invalid");
  }
  const sessionId = requireUuid(parseRunnerFilesystemTemporaryRoot(policy.temporaryRoot, workspaceRoot), "session");
  const chat = vercelChatUserForSession(sessionId);
  return Object.freeze({
    user: chat.user,
    uid: chat.uid,
    owner: sessionId,
    ...projectGroup(groupKey),
    cgroup: chat.cgroup,
    sharedRoot: workingRoot,
    privateRoots: Object.freeze(privateRoots),
    privateRootsIfPresent: Object.freeze(sessionAuthRoots(sessionId)),
    ownedSharedRootsIfPresent: Object.freeze(ownedSharedRoots),
    home: policy.temporaryRoot,
  });
}
