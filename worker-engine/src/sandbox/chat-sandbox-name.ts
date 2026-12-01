import { isValidUUID } from "@/shared/validation.ts";

/**
 * Naming contract for a chat's persistent sandbox. Deployed environments keep
 * `chat-<taskId>` until they opt into a workspace namespace. Namespaced local
 * workers use `ws-<opaque-scope>-chat-<taskId>`, which keeps project-wide
 * Vercel inventory and reaping disjoint across Conductor workspaces.
 *
 * Lifecycle, persisted task state, recovery, and exact-name deletion all share
 * this boundary so destructive operations cannot drift to a sibling sandbox.
 */
export const CHAT_SANDBOX_NAME_PREFIX = "chat-";
export const CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV = "VERCEL_SANDBOX_WORKSPACE_NAMESPACE";

const WORKSPACE_NAMESPACE_PATTERN = /^[a-f0-9]{16}$/;

function workspaceNamespace(env: Record<string, string | undefined> = process.env): string | null {
  const namespace = env[CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV];
  if (namespace === undefined || namespace === "") return null;
  if (!WORKSPACE_NAMESPACE_PATTERN.test(namespace)) {
    throw new Error(
      `Invalid Vercel sandbox workspace namespace in ${CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV}; expected 16 lowercase hex characters`,
    );
  }
  return namespace;
}

/**
 * Deployed workers run with `NODE_ENV=production` (docker-compose.prod.yml);
 * any other worker is a developer's. A local worker without a namespace names,
 * lists and reaps sandboxes exactly like the deployed environment that uses the
 * same Vercel project, and on 06.10 one slept production's running project VMs
 * seconds after it booted. So it refuses the Vercel sandbox outright.
 */
export function assertLocalSandboxWorkspaceNamespace(env: Record<string, string | undefined> = process.env): void {
  if (env.NODE_ENV === "production" || workspaceNamespace(env) !== null) return;
  throw new Error(
    `USE_VERCEL_SANDBOX=true on a local worker requires ${CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV}: without it this ` +
      "worker lists, sleeps and deletes the deployed environment's sandboxes. Run ./scripts/setup-worktree.sh " +
      "to write it to worker-engine/.env, then restart the worker.",
  );
}

/** `""` for deployed workers, `ws-<namespace>-` for a namespaced local worker. */
export function sandboxWorkspaceNamePrefix(): string {
  const namespace = workspaceNamespace();
  return namespace === null ? "" : `ws-${namespace}-`;
}

/** Exact Vercel `namePrefix` owned by this worker. */
export function chatSandboxNamePrefix(): string {
  return `${sandboxWorkspaceNamePrefix()}${CHAT_SANDBOX_NAME_PREFIX}`;
}

export function chatSandboxName(taskId: string): string {
  return `${chatSandboxNamePrefix()}${taskId}`;
}

/**
 * Fail closed when durable task state points at a sandbox outside the current
 * worker namespace. Null is valid before the task's first sandbox acquire.
 */
export function assertStoredChatSandboxIdentity(taskId: string, storedSandboxName: string | null): void {
  if (storedSandboxName === null) return;
  if (storedSandboxName !== chatSandboxName(taskId)) {
    throw new Error("Stored Vercel chat sandbox identity does not match the current workspace namespace");
  }
}

/** Parse a sandbox name back to its task id, or null if it is not a chat sandbox. */
export function taskIdFromChatSandboxName(name: string): string | null {
  const prefix = chatSandboxNamePrefix();
  if (!name.startsWith(prefix)) return null;
  const taskId = name.slice(prefix.length);
  return isValidUUID(taskId) ? taskId : null;
}
