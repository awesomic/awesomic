import type { AgentSessionStatus } from "../api/agent-session";

const ACTIVE_SESSION_FILE_EDIT_STATUSES = new Set<AgentSessionStatus>([
  "queued",
  "running",
  "awaiting_user",
  "compacting",
]);

/** Mirrors the workspace PUT's server-owned active-session rejection. */
export function isSessionFileEditTerminal(status: AgentSessionStatus | null): boolean {
  return status !== null && !ACTIVE_SESSION_FILE_EDIT_STATUSES.has(status);
}

interface SessionFileEditInput {
  sessionId: string | null;
  status: AgentSessionStatus | null;
  viewingHistory: boolean;
  viewingArchivedSession: boolean;
  currentUserCanEditTask: boolean;
}

/** Whether the current user may run the agent and change files in a chat. */
export type ChatEditAccess = "editor" | "viewer" | "unknown";

interface ChatEditAccessInput {
  currentUserId: string | null;
  currentUserRole: string | null;
  projectId: string | null;
  taskMetadataResolved: boolean;
  /** The project's `currentUserCanEdit`; null until the project has loaded. */
  projectCanEdit: boolean | null;
}

/**
 * Mirrors the server's task edit check (`authorizeTaskAccess` with "edit") for a
 * chat whose metadata already crossed the authenticated task API. A project chat
 * follows the user's current project role — its creator included — and a
 * projectless chat is a team-inbox chat, editable by anyone who could open it.
 */
export function resolveChatEditAccess(input: ChatEditAccessInput): ChatEditAccess {
  if (!input.currentUserId || !input.taskMetadataResolved) return "unknown";
  if (input.currentUserRole === "admin" || input.projectId === null) return "editor";
  if (input.projectCanEdit === null) return "unknown";
  return input.projectCanEdit ? "editor" : "viewer";
}

/** Keeps the edit affordance aligned with the project-aware workspace PUT. */
export function canEditSessionFile(input: SessionFileEditInput): boolean {
  return (
    input.sessionId !== null &&
    isSessionFileEditTerminal(input.status) &&
    !input.viewingHistory &&
    !input.viewingArchivedSession &&
    input.currentUserCanEditTask
  );
}
