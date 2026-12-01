import type { ChatDetail } from "../../api/chat-v1-types";
import { setChatProject } from "../../api/chats";
import { ApiError } from "../../api/client";
import { ProjectPalette } from "./ProjectPalette";

/** Why the dialog opened: calling an agent in a group without a project, or the header chip. */
export type ConnectProjectReason = "agent" | "manage";

/**
 * Pick (or create) the project a group's agents work in. The server re-checks edit access and
 * that the project is in the group's team.
 */
export function ConnectProjectDialog({
  chat,
  open,
  reason,
  onOpenChange,
  onConnected,
}: {
  chat: ChatDetail;
  open: boolean;
  reason: ConnectProjectReason;
  onOpenChange: (open: boolean) => void;
  onConnected: (chat: ChatDetail) => void;
}) {
  const connect = async (projectId: string | null) => {
    try {
      onConnected((await setChatProject(chat.id, projectId)).chat);
    } catch (caught) {
      throw new Error(
        caught instanceof ApiError && caught.status < 500 && caught.message
          ? caught.message
          : "Could not update the project. Try again.",
      );
    }
  };
  return (
    <ProjectPalette
      open={open}
      onOpenChange={onOpenChange}
      chatId={chat.id}
      teamId={chat.teamId}
      title={chat.project ? "Change project" : "Connect a project"}
      heading={reason === "agent" ? "Pick a project for the agent" : "Connect your project"}
      excludeProjectId={chat.project?.id ?? null}
      disconnect={chat.project && chat.canModerate ? { name: chat.project.name, run: () => connect(null) } : null}
      onPick={(project) => connect(project.id)}
    />
  );
}
