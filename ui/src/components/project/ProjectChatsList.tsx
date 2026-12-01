import { type MutableRefObject, type ReactElement, useRef } from "react";
import { Table, TableBody } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename } from "@/hooks/use-inline-rename";
import { displayPaths } from "@/lib/display-paths";
import { buildTaskArtifactPreview } from "@/lib/task-artifact-preview";
import { renameTaskTitle } from "@/lib/task-rename";
import { useChatPinsStore } from "@/stores/chat-pins-store";
import { type Task, useTaskStore } from "@/stores/task-store";
import { ChatStarButton } from "./ChatStarButton";
import { GenerationRow } from "./GenerationRow";
import { ProjectChatRowMenu } from "./ProjectChatRowMenu";

export function ProjectChatsList({
  tasks,
  onOpen,
  className,
  activeTaskId,
}: {
  tasks: Task[];
  onOpen: (taskId: string) => void;
  className?: string;
  activeTaskId?: string | null;
}): ReactElement {
  // List-wide guard: Radix modal={false} lets the trailing click after a menu
  // selection fall through to whatever row sits under the cursor — which is a
  // row *below* the one whose menu opened. A per-row ref can't catch that, so
  // suppress row navigation across the whole list for a short window.
  const suppressUntil = useRef(0);
  const suppressRowClicks = () => {
    suppressUntil.current = Date.now() + 300;
  };

  return (
    <div className={cn("min-h-0 flex-1 overflow-auto p-4", className)}>
      <div className="overflow-hidden rounded-lg border bg-background">
        <Table className="table-fixed">
          <TableBody>
            {tasks.map((task) => (
              <ProjectChatRow
                key={task.id}
                task={task}
                onOpen={onOpen}
                active={task.id === activeTaskId}
                suppressUntil={suppressUntil}
                suppressRowClicks={suppressRowClicks}
              />
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function ProjectChatRow({
  task,
  onOpen,
  active,
  suppressUntil,
  suppressRowClicks,
}: {
  task: Task;
  onOpen: (taskId: string) => void;
  active: boolean;
  suppressUntil: MutableRefObject<number>;
  suppressRowClicks: () => void;
}): ReactElement {
  const preview = buildTaskArtifactPreview(task);
  const deleteTask = useTaskStore((s) => s.deleteTask);
  const duplicateTask = useTaskStore((s) => s.duplicateTask);
  const togglePinned = useChatPinsStore((s) => s.togglePinned);
  const pinned = task.pinned === true;
  const toggleStar = () => {
    void togglePinned(task.id, !pinned).catch(() => {
      /* the star already went back; the row shows the server's answer */
    });
  };

  const { editing, start, inputProps } = useInlineRename({
    value: preview.title,
    onSubmit: (next) => {
      void renameTaskTitle(task.id, next).catch(() => {});
    },
  });

  const menu = (
    <ProjectChatRowMenu
      title={preview.title}
      href={`/tasks/${task.id}`}
      pinned={pinned}
      onTogglePinned={() => {
        suppressRowClicks();
        toggleStar();
      }}
      onRename={() => {
        suppressRowClicks();
        start();
      }}
      onDuplicate={async () => {
        suppressRowClicks();
        await duplicateTask(task.id);
      }}
      onDelete={() => {
        suppressRowClicks();
        void deleteTask(task.id);
      }}
      onOpenChange={(open) => {
        if (!open) suppressRowClicks();
      }}
    />
  );

  return (
    <GenerationRow
      id={task.id}
      highlighted={active}
      title={preview.title}
      updatedAt={preview.updatedAt}
      previewVersion={preview.previewVersion}
      previewUrl={preview.url}
      agentSessionId={preview.agentSessionId}
      thumbnailUrl={preview.thumbnailUrl}
      lastGoodThumbnailUrl={preview.lastGoodThumbnailUrl}
      previewContentKinds={preview.previewContentKinds}
      shouldUseLivePreview={preview.shouldUseLivePreview}
      subtitle={task.creatorName}
      externalOrigin={task.externalOrigin}
      {...(editing
        ? {}
        : {
            onClick: () => {
              if (Date.now() < suppressUntil.current) return;
              onOpen(task.id);
            },
          })}
      titleSlot={
        editing ? (
          <input
            {...inputProps}
            aria-label={`Rename ${displayPaths(preview.title)}`}
            className={cn(INLINE_RENAME_INPUT_CLASS, "min-w-0 flex-1 truncate font-medium text-foreground")}
          />
        ) : undefined
      }
      actions={menu}
      className="group/chat-row"
      dateAdornment={<ChatStarButton title={preview.title} pinned={pinned} onToggle={toggleStar} />}
    />
  );
}
