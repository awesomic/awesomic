import type { ReactElement } from "react";
import { MobileGenerationRow } from "@/components/project/recents-mobile/MobileGenerationRow";
import { isChatRunning } from "@/components/project/sidebar-navigation-helpers";
import { buildTaskArtifactPreview } from "@/lib/task-artifact-preview";
import { useChatPinsStore } from "@/stores/chat-pins-store";
import { isTaskUnread, useInboxReadStore } from "@/stores/inbox-read-store";
import type { Task } from "@/stores/task-store";

/**
 * A project's chats as the same rows the Recents list uses on a phone, so a chat
 * looks and behaves the same wherever you meet it, instead of a desktop table
 * squeezed into 390px.
 */
export function MobileProjectChatsList({
  tasks,
  onOpen,
  onRead,
  onRename,
  onArchive,
  onToggleRead,
}: {
  tasks: Task[];
  onOpen: (taskId: string) => void;
  onRead: (taskId: string, activityIso: string | null) => void;
  onRename: (task: { id: string; title: string }) => void;
  onArchive: (task: { id: string; title: string }) => void;
  onToggleRead: (task: { id: string; activityAt: string | null; unread: boolean }) => void;
}): ReactElement {
  const readAt = useInboxReadStore((s) => s.readAt);
  const togglePinned = useChatPinsStore((s) => s.togglePinned);
  return (
    <ul className="flex flex-col">
      {tasks.map((task) => {
        const preview = buildTaskArtifactPreview(task);
        return (
          <MobileGenerationRow
            key={task.id}
            title={preview.title}
            updatedAt={preview.updatedAt}
            subtitle={task.creatorName}
            externalOrigin={task.externalOrigin}
            provider={task.provider}
            running={isChatRunning({ sessionStatus: task.sessionStatus ?? null, status: task.status })}
            lastMessage={task.lastMessage}
            lastMessageRole={task.lastMessageRole}
            lastMessageAuthorName={task.lastMessageAuthorName}
            lastMessageAuthorAvatarUrl={task.lastMessageAuthorAvatarUrl}
            unread={isTaskUnread(
              {
                id: task.id,
                createdAt: task.createdAt,
                lastActivityAt: task.lastActivityAt ?? null,
                contentAt: task.contentAt ?? null,
              },
              readAt,
            )}
            onClick={() => {
              // Opening a chat reads it, exactly as the Recents row does —
              // otherwise this row keeps an unread dot for a chat just entered.
              onRead(task.id, task.lastActivityAt ?? task.createdAt);
              onOpen(task.id);
            }}
            swipeEnabled
            pinned={task.pinned === true}
            onTogglePinned={() => {
              void togglePinned(task.id, task.pinned !== true).catch(() => {
                /* the star already went back; the row shows the server's answer */
              });
            }}
            onRename={() => onRename({ id: task.id, title: preview.title })}
            onArchive={() => onArchive({ id: task.id, title: preview.title })}
            onToggleRead={() =>
              onToggleRead({
                id: task.id,
                activityAt: task.lastActivityAt ?? task.createdAt,
                unread: isTaskUnread(
                  {
                    id: task.id,
                    createdAt: task.createdAt,
                    lastActivityAt: task.lastActivityAt ?? null,
                    contentAt: task.contentAt ?? null,
                  },
                  readAt,
                ),
              })
            }
          />
        );
      })}
    </ul>
  );
}
