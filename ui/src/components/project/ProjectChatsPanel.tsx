import { LayoutList } from "lucide-react";
import type { ReactElement } from "react";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle, Skeleton } from "@/components/ui";
import type { Task } from "@/stores/task-store";
import { ProjectChatsList } from "./ProjectChatsList";

/**
 * The project's chats as a chat's side panel. It owns the states the panel can
 * be in, because the task store it reads is filled by the surrounding shell —
 * on `/agent-v2/:taskId`, which renders outside that shell, it never fills at
 * all, and a bare bordered table would be the only thing on screen.
 */
export function ProjectChatsPanel({
  tasks,
  loading,
  activeTaskId,
  onOpen,
}: {
  tasks: Task[];
  loading: boolean;
  activeTaskId: string;
  onOpen: (taskId: string) => void;
}): ReactElement {
  if (loading && tasks.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div className="flex flex-col gap-2 overflow-hidden rounded-lg border bg-background p-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <Skeleton key={`panel-chat-skeleton-${index}`} className="h-12 w-full rounded-md" />
          ))}
        </div>
      </div>
    );
  }

  if (tasks.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto px-6 py-10">
        <Empty className="p-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <LayoutList className="size-[18px]" />
            </EmptyMedia>
            <EmptyTitle className="text-base">No other chats yet</EmptyTitle>
            <EmptyDescription>This project's chats will appear here.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  return <ProjectChatsList tasks={tasks} onOpen={onOpen} activeTaskId={activeTaskId} />;
}
