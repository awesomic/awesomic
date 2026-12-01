import type { ContextCompactionEditPermission } from "@/lib/context-compaction-state";
import { type ChatEditAccess, resolveChatEditAccess } from "@/lib/session-file-edit";
import { useAuthStore } from "@/stores/auth-store";

interface ChatEditPermissionsInput {
  currentUserId: string | null;
  currentUserRole: string | null;
  projectId: string | null;
  taskMetadataResolved: boolean;
  /** The project's `currentUserCanEdit`; null until the project has loaded. */
  projectCanEdit: boolean | null;
}

export interface ChatEditPermissions {
  chatEditAccess: ChatEditAccess;
  /** May run the agent: the composer, Send to chat on comments, and session file edits. */
  canEditChat: boolean;
  /**
   * Compacting needs a project editor, so a projectless chat reads as view only —
   * but only once the task metadata says it really has no project; before that
   * the page has not learned the project yet and the answer is still unknown.
   */
  compactionEditPermission: ContextCompactionEditPermission;
}

export function chatEditPermissions(input: ChatEditPermissionsInput): ChatEditPermissions {
  const chatEditAccess = resolveChatEditAccess(input);
  const compactionEditPermission: ContextCompactionEditPermission = !input.taskMetadataResolved
    ? "unknown"
    : input.projectId === null
      ? "viewer"
      : chatEditAccess;
  return { chatEditAccess, canEditChat: chatEditAccess === "editor", compactionEditPermission };
}

/** The signed-in user's edit permissions in one chat, mirrored from the server's task edit check. */
export function useChatEditAccess(input: Omit<ChatEditPermissionsInput, "currentUserId" | "currentUserRole">) {
  const user = useAuthStore((state) => state.user);
  return chatEditPermissions({ ...input, currentUserId: user?.id ?? null, currentUserRole: user?.role ?? null });
}
