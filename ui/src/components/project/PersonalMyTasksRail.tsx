import { ChevronRight, LayoutDashboard } from "lucide-react";
import type { MouseEvent } from "react";
import { HOME_COLUMNS, type HomeColumn, type HomeTask } from "../../api/home";
import { displayPaths } from "../../lib/display-paths";
import { middleClickProps } from "../../lib/tab-targets";
import { HOME_COLUMN_PRESENTATION } from "../home/home-column-presentation";
import { HOME_TASK_SOURCE_SWITCH } from "../home/home-task-source";
import {
  Collapsible,
  CollapsibleContent,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "../ui";
import { cn } from "../ui/cn";
import { ChatUnreadDot, chatTitleVariants } from "./chat-status-marker";
import { MyTasksSourceTabs } from "./MyTasksSourceTabs";
import { RailMessage } from "./personal-sidebar-view";
import { RailSectionHeader } from "./rail-section-header";
import { useMyTasksRail } from "./use-my-tasks-rail";

const ROW_CLASS = "phone:h-11 phone:text-sm not-phone:pointer-coarse:h-10 not-phone:pointer-coarse:text-sm";

/** A plain left click opens the task in place; a modified click is the browser's own (new tab, new window). */
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function TaskRow({
  task,
  active,
  onSelect,
  onOpenInTab,
}: {
  task: HomeTask;
  active: boolean;
  onSelect: (id: string) => void;
  onOpenInTab: (task: { id: string; title: string }) => void;
}) {
  const title = task.title.trim() || "Untitled task";
  return (
    <SidebarMenuSubItem>
      <SidebarMenuSubButton asChild isActive={active} className={cn("pl-9.5 pr-2", ROW_CLASS)}>
        <a
          href={`/tasks/${encodeURIComponent(task.id)}`}
          aria-current={active ? "page" : undefined}
          onClick={(event) => {
            if (!isPlainClick(event)) return;
            event.preventDefault();
            onSelect(task.id);
          }}
          {...middleClickProps(() => onOpenInTab({ id: task.id, title }))}
        >
          <span className={cn("min-w-0 flex-1 truncate", chatTitleVariants({ unread: task.unread }))}>
            {displayPaths(title)}
          </span>
          {task.unread && <ChatUnreadDot />}
        </a>
      </SidebarMenuSubButton>
    </SidebarMenuSubItem>
  );
}

function ColumnSection({
  column,
  open,
  onToggle,
  items,
  hasMore,
  loadingMore,
  moreFailed,
  onLoadMore,
  activeTaskId,
  onSelectTask,
  onOpenTaskInTab,
}: {
  column: HomeColumn;
  open: boolean;
  onToggle: () => void;
  items: readonly HomeTask[];
  hasMore: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
  onLoadMore: () => void;
  activeTaskId: string | null;
  onSelectTask: (id: string) => void;
  onOpenTaskInTab: (task: { id: string; title: string }) => void;
}) {
  const { label, empty, icon: Icon } = HOME_COLUMN_PRESENTATION[column];
  return (
    <Collapsible asChild open={open}>
      <SidebarMenuSubItem>
        <SidebarMenuSubButton asChild className={cn("pl-4 pr-2", ROW_CLASS)}>
          <button type="button" aria-expanded={open} onClick={onToggle}>
            <Icon />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
          </button>
        </SidebarMenuSubButton>
        <CollapsibleContent>
          <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0">
            {items.length === 0 ? (
              <RailMessage className="pl-9.5">{empty}</RailMessage>
            ) : (
              items.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  active={task.id === activeTaskId}
                  onSelect={onSelectTask}
                  onOpenInTab={onOpenTaskInTab}
                />
              ))
            )}
            {hasMore && (
              <SidebarMenuSubItem>
                <SidebarMenuSubButton asChild className={cn("pl-9.5 pr-2 text-muted-foreground", ROW_CLASS)}>
                  <button type="button" disabled={loadingMore} onClick={onLoadMore}>
                    {loadingMore ? "Loading…" : moreFailed ? "Couldn't load more. Try again" : "Show more"}
                  </button>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            )}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuSubItem>
    </Collapsible>
  );
}

/**
 * My tasks in the Tasks panel. The name still opens the board; the chevron opens the section, with an
 * All | Agent | Human tab and the board's three columns under it, each one folding to its tasks.
 */
export function PersonalMyTasksRail({
  active,
  onOpenHome,
  activeTaskId,
  onSelectTask,
  onOpenTaskInTab,
}: {
  /** The My tasks board is the open page. */
  active: boolean;
  onOpenHome: () => void;
  activeTaskId: string | null;
  onSelectTask: (id: string) => void;
  /** Middle-click opens the task in a background in-app tab. */
  onOpenTaskInTab: (task: { id: string; title: string }) => void;
}) {
  const rail = useMyTasksRail();
  return (
    <Collapsible asChild open={rail.open}>
      <SidebarMenuItem>
        <RailSectionHeader
          icon={<LayoutDashboard />}
          label="My tasks"
          tooltip="My tasks"
          open={rail.open}
          onToggle={rail.setOpen}
          active={active}
          onOpen={onOpenHome}
        />
        <CollapsibleContent>
          <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
            {HOME_TASK_SOURCE_SWITCH ? (
              <SidebarMenuSubItem>
                <MyTasksSourceTabs value={rail.source} onChange={rail.setSource} />
              </SidebarMenuSubItem>
            ) : null}
            {rail.failed && rail.columns === null ? (
              <SidebarMenuSubItem>
                <SidebarMenuSubButton asChild className={cn("text-muted-foreground", ROW_CLASS)}>
                  <button type="button" onClick={rail.retry}>
                    Couldn't load tasks. Try again
                  </button>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ) : rail.columns === null ? (
              <RailMessage>Loading tasks…</RailMessage>
            ) : (
              HOME_COLUMNS.map((column) => (
                <ColumnSection
                  key={column}
                  column={column}
                  open={rail.openColumns.includes(column)}
                  onToggle={() => rail.toggleColumn(column)}
                  items={rail.columns?.[column].items ?? []}
                  hasMore={rail.columns?.[column].nextCursor != null}
                  loadingMore={rail.loadingMore[column] === true}
                  moreFailed={rail.moreFailed[column] === true}
                  onLoadMore={() => void rail.loadMore(column)}
                  activeTaskId={activeTaskId}
                  onSelectTask={onSelectTask}
                  onOpenTaskInTab={onOpenTaskInTab}
                />
              ))
            )}
            {rail.failed && rail.columns !== null && (
              <SidebarMenuSubItem>
                <SidebarMenuSubButton asChild className={cn("text-muted-foreground", ROW_CLASS)}>
                  <button type="button" onClick={rail.retry}>
                    Couldn't refresh tasks. Try again
                  </button>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            )}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}
