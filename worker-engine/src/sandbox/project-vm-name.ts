import { isValidUUID } from "@/shared/index.ts";
import { chatSandboxName, sandboxWorkspaceNamePrefix } from "./chat-sandbox-name.ts";

/**
 * Naming contract for the one shared Vercel VM of a project-mode project:
 * `pvm-<projectId>`, with the same `ws-<namespace>-` prefix a namespaced local
 * worker puts on chat sandboxes. Every chat of the project runs on it.
 * Projectless and legacy task-mode chats keep their own `chat-<taskId>` VM.
 */
export const PROJECT_VM_NAME_PREFIX = "pvm-";

/** Exact Vercel `namePrefix` of the project VMs this worker owns. */
export function projectVmNamePrefix(): string {
  return `${sandboxWorkspaceNamePrefix()}${PROJECT_VM_NAME_PREFIX}`;
}

export function projectVmName(projectId: string): string {
  if (!isValidUUID(projectId)) throw new Error("Invalid Vercel project VM identity");
  return `${projectVmNamePrefix()}${projectId}`;
}

/** Parse a sandbox name back to its project id, or null if it is not this worker's project VM. */
export function projectIdFromProjectVmName(name: string): string | null {
  const prefix = projectVmNamePrefix();
  if (!name.startsWith(prefix)) return null;
  const projectId = name.slice(prefix.length);
  return isValidUUID(projectId) ? projectId : null;
}

/**
 * Who a turn's Vercel VM belongs to. `projectVmProjectId` is set only for a
 * project-mode chat; it is derived by the worker from durable task state.
 */
export interface SandboxVmOwner {
  taskId: string;
  projectVmProjectId: string | null;
}

export function sandboxVmName(owner: SandboxVmOwner): string {
  return owner.projectVmProjectId ? projectVmName(owner.projectVmProjectId) : chatSandboxName(owner.taskId);
}

/**
 * The one exact-name guard for a VM a server-derived chat may address: its own
 * `chat-<taskId>`, or its project's `pvm-<projectId>`. Both ids come from
 * durable task state, never from the request or the sandbox.
 */
export function isSandboxVmNameOwnedBy(name: string, owner: { taskId: string; projectId: string | null }): boolean {
  if (name === chatSandboxName(owner.taskId)) return true;
  return owner.projectId !== null && isValidUUID(owner.projectId) && name === projectVmName(owner.projectId);
}

export const STORED_SANDBOX_VM_NAME_ACTIONS = {
  /** A per-chat VM with nothing stored yet: record its name after the first acquire. */
  Write: "write",
  /** Leave the stored value as it is. */
  Keep: "keep",
} as const;

export type StoredSandboxVmNameAction =
  (typeof STORED_SANDBOX_VM_NAME_ACTIONS)[keyof typeof STORED_SANDBOX_VM_NAME_ACTIONS];

/**
 * `tasks.sandbox_name` records a chat's own `chat-<taskId>` VM only. It is
 * unique per row, so the shared `pvm-<projectId>` name is never stored there:
 * every reader derives it from the durable `tasks.project_id` instead.
 *
 * The stored name is ownership evidence. A changed local namespace must never
 * split one task across two VMs, so a value this chat does not own fails
 * closed. A project chat keeps whatever it owns (its old `chat-` name, kept
 * for cleanup) and never writes.
 */
export function resolveStoredSandboxVmName(owner: SandboxVmOwner, stored: string | null): StoredSandboxVmNameAction {
  if (owner.projectVmProjectId) {
    if (
      stored === null ||
      isSandboxVmNameOwnedBy(stored, { taskId: owner.taskId, projectId: owner.projectVmProjectId })
    ) {
      return STORED_SANDBOX_VM_NAME_ACTIONS.Keep;
    }
  } else {
    if (stored === null) return STORED_SANDBOX_VM_NAME_ACTIONS.Write;
    if (stored === chatSandboxName(owner.taskId)) return STORED_SANDBOX_VM_NAME_ACTIONS.Keep;
  }
  throw new Error("Stored Vercel sandbox identity does not match the current workspace namespace");
}

/**
 * The VM a chat session runs on, from durable state only: a project-mode
 * session runs on its project's shared VM; any other on the chat VM recorded
 * in `tasks.sandbox_name` (null before its first turn). The caller's exact-name
 * guard still checks ownership before any VM is touched.
 */
export function chatSessionVmName(input: {
  taskId: string;
  projectId: string | null;
  projectMode: boolean;
  storedSandboxName: string | null;
}): string | null {
  if (input.projectMode && input.projectId) return projectVmName(input.projectId);
  return input.storedSandboxName;
}

/**
 * Every VM a chat may have processes on, for eviction: its own recorded chat
 * VM and, when it may run in project mode, its project's shared VM. Eviction
 * kills only this chat's sessions, so naming a VM it never used is harmless.
 */
export function chatEvictionVmNames(input: {
  taskId: string;
  projectId: string | null;
  projectMode: boolean;
  storedSandboxName: string | null;
}): string[] {
  const names: string[] = [];
  const stored = input.storedSandboxName;
  if (stored && isSandboxVmNameOwnedBy(stored, input)) names.push(stored);
  if (input.projectMode && input.projectId && isValidUUID(input.projectId)) {
    const shared = projectVmName(input.projectId);
    if (!names.includes(shared)) names.push(shared);
  }
  return names;
}
