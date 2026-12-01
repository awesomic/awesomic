import type { Ref } from "react";
import { displayPaths } from "@/lib/display-paths";
import { TaskAssigneeChip, TaskStatusBadge } from "./home-task-presentation";
import { DRAG_PREVIEW_LIFT, type HomeCardDragState } from "./use-home-card-drag";

/**
 * The lifted card that follows the pointer while a task is dragged (#2952's preview): the title,
 * who works on it and its state. Positioned by `useHomeCardDrag` through `ref`, so a pointer move
 * never re-renders the board.
 */
export function HomeCardDragPreview({
  drag,
  previewRef,
}: {
  drag: HomeCardDragState;
  previewRef: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={previewRef}
      aria-hidden
      className="pointer-events-none fixed top-0 left-0 z-50 rounded-lg border border-border bg-card p-3 text-sm font-medium text-foreground shadow-2xl transition-transform duration-100 ease-out motion-reduce:transition-none"
      style={{
        width: drag.width,
        transform: `translate(${drag.origin.x}px, ${drag.origin.y}px) ${DRAG_PREVIEW_LIFT}`,
      }}
    >
      <span className="line-clamp-2 min-w-0">{displayPaths(drag.task.title)}</span>
      <div className="mt-1.5 flex min-w-0">
        <TaskAssigneeChip task={drag.task} />
      </div>
      <div className="mt-2.5 flex min-w-0 items-center gap-1.5">
        <TaskStatusBadge task={drag.task} />
      </div>
    </div>
  );
}
